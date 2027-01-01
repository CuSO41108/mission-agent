import assert from "node:assert/strict";
import test from "node:test";
import { closeDatabase, initDatabase } from "../src/core/db/client";
import { migrateDatabase } from "../src/core/db/migrate";
import { createFolder, createTodo } from "../src/core/services/mutationService";
import { ApprovalRepository } from "../src/core/repositories/approvalRepository";
import { AgentRunRepository } from "../src/core/repositories/agentRunRepository";
import { AgentRunStepRepository } from "../src/core/repositories/agentRunStepRepository";
import { McpServerRepository } from "../src/core/repositories/mcpServerRepository";
import { McpClientManager } from "../src/core/mcp/McpClientManager";
import { createDefaultToolRegistry } from "../src/core/tools/ToolRegistry";
import {
  FencingLeaseLostError,
  WorkflowCheckpointRepository,
  WorkflowRepository,
  WorkflowRunRepository,
  WorkflowStepRunRepository,
} from "../src/core/repositories/workflowRepository";
import {
  computeNodeConfigHash,
  computeUpstreamSubgraph,
  validateLinearWorkflowGraph,
  validateWorkflowGraph,
  validateWorkflowGraphV2,
} from "../src/core/workflow/graph";
import {
  forkWorkflowRun,
  recoverInterruptedWorkflowRuns,
  registerWorkflowRuntime,
  resolveWorkflowApproval,
  resumeWorkflowRun,
  resumeCompletedAgentParents,
  runWorkflow,
} from "../src/core/workflow/WorkflowEngine";
import { extractForkCheckpoint, forkAgentRun } from "../src/core/agent/agentFork";
import { createTestWebhook, deliveryCases } from "./feishuFixture";
import { sendFeishuText } from "../src/core/integrations/feishuConnector";
import type { WorkflowGraph, WorkflowRule } from "../src/shared/types";

function insertWorkflowWithGraph(id: string, name: string, graph: WorkflowGraph, folderId: string | null = null): WorkflowRule {
  const wf: WorkflowRule = {
    id,
    name,
    enabled: true,
    trigger: { type: "manual", label: "手动触发", folderId },
    conditions: [],
    actions: [],
    layout: [],
    graph,
    version: 1,
    runs: 0,
    lastRun: null,
    lastStatus: null,
    lastError: null,
  };
  WorkflowRepository.insert(wf);
  return wf;
}

test("Graph v1 线性兼容 + Graph v2 Kahn 环路检测 + 配置哈希与上游子图", () => {
  const linearGraph: WorkflowGraph = {
    schemaVersion: 1,
    nodes: [
      { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
      { id: "a", type: "notify", label: "通知", x: 200, y: 0, config: { message: "hi" } },
      { id: "b", type: "notify", label: "通知2", x: 400, y: 0, config: { message: "bye" } },
    ],
    edges: [
      { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "a", targetPort: "input" },
      { id: "e2", sourceNodeId: "a", sourcePort: "output", targetNodeId: "b", targetPort: "input" },
    ],
  };

  const linear = validateLinearWorkflowGraph(linearGraph);
  assert.deepEqual(linear.orderedNodes.map((n) => n.id), ["trigger", "a", "b"]);
  const unifiedLinear = validateWorkflowGraph(linearGraph);
  assert.equal(unifiedLinear.schemaVersion, 1);
  assert.deepEqual(unifiedLinear.orderedNodes.map((n) => n.id), ["trigger", "a", "b"]);

  // v2 循环图应被 Kahn 拓扑排序明确拒绝
  const cyclicGraph: WorkflowGraph = {
    schemaVersion: 2,
    nodes: [
      { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
      { id: "n1", type: "router", label: "路由", x: 180, y: 0, config: { router: { mode: "expression", rules: [], defaultPort: "out" } } },
      { id: "n2", type: "notify", label: "节点2", x: 360, y: 0, config: { message: "x" } },
    ],
    edges: [
      { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "n1", targetPort: "input" },
      { id: "e2", sourceNodeId: "n1", sourcePort: "out", targetNodeId: "n2", targetPort: "input" },
      { id: "e3", sourceNodeId: "n2", sourcePort: "output", targetNodeId: "n1", targetPort: "loop" },
    ],
  };
  assert.throws(() => validateWorkflowGraphV2(cyclicGraph), /循环|环路/);
  assert.throws(() => validateWorkflowGraph(cyclicGraph), /循环|环路/);

  // 孤立节点应被可达性校验拒绝
  const unreachableGraph: WorkflowGraph = {
    schemaVersion: 2,
    nodes: [
      { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
      { id: "n1", type: "notify", label: "节点1", x: 180, y: 0, config: { message: "a" } },
      { id: "orphan", type: "notify", label: "孤立节点", x: 360, y: 120, config: { message: "b" } },
    ],
    edges: [
      { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "n1", targetPort: "input" },
    ],
  };
  assert.throws(() => validateWorkflowGraphV2(unreachableGraph), /无法到达|未连接/);

  // join 节点入度不足 2 应被拒绝
  const badJoinGraph: WorkflowGraph = {
    schemaVersion: 2,
    nodes: [
      { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
      { id: "j1", type: "join", label: "汇合", x: 200, y: 0, config: { join: { mode: "all", onBranchError: "fail_fast" } } },
    ],
    edges: [
      { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "j1", targetPort: "in1" },
    ],
  };
  assert.throws(() => validateWorkflowGraphV2(badJoinGraph), /至少需要 2 条输入连线/);

  // computeNodeConfigHash 仅依赖 type + 归一化 config，忽略 x/y/label 和键顺序
  const h1 = computeNodeConfigHash({
    type: "agent",
    config: { folderId: null, agent: { modelProfileId: "p1", role: "r", prompt: "p", inputSource: "previous", outputFormat: "json" } },
  });
  const h2 = computeNodeConfigHash({
    type: "agent",
    config: { agent: { outputFormat: "json", inputSource: "previous", prompt: "p", role: "r", modelProfileId: "p1" }, folderId: null },
  });
  const h3 = computeNodeConfigHash({
    type: "agent",
    config: { folderId: null, agent: { modelProfileId: "p2", role: "r", prompt: "p", inputSource: "previous", outputFormat: "json" } },
  });
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);

  // computeUpstreamSubgraph 返回严格上游祖先集合（不含目标节点自身）
  const diamondGraph: WorkflowGraph = {
    schemaVersion: 2,
    nodes: [
      { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
      { id: "a", type: "notify", label: "A", x: 150, y: 0, config: { message: "a" } },
      { id: "b1", type: "notify", label: "B1", x: 300, y: -60, config: { message: "b1" } },
      { id: "b2", type: "notify", label: "B2", x: 300, y: 60, config: { message: "b2" } },
      { id: "j", type: "join", label: "Join", x: 450, y: 0, config: { join: { mode: "all", onBranchError: "fail_fast" } } },
    ],
    edges: [
      { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "a", targetPort: "input" },
      { id: "e2", sourceNodeId: "a", sourcePort: "output", targetNodeId: "b1", targetPort: "input" },
      { id: "e3", sourceNodeId: "a", sourcePort: "output", targetNodeId: "b2", targetPort: "input" },
      { id: "e4", sourceNodeId: "b1", sourcePort: "output", targetNodeId: "j", targetPort: "in1" },
      { id: "e5", sourceNodeId: "b2", sourcePort: "output", targetNodeId: "j", targetPort: "in2" },
    ],
  };
  const upstreamB1 = computeUpstreamSubgraph(diamondGraph, "b1");
  assert.deepEqual(upstreamB1.orderedNodeIds, ["trigger", "a"]);
  assert.equal(upstreamB1.nodeIds.has("b1"), false);
  assert.equal(upstreamB1.nodeIds.has("b2"), false);
});

test("DAG v2 Router 条件路由 + 死分支跳过自动穿透 Join（绝不死锁）", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const executed: string[] = [];
  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    runAgentNode: async ({ node, input }) => {
      executed.push(node.id);
      if (node.id === "classify") {
        return { ok: true, output: { version: 1, data: { score: 92, category: "urgent" } } };
      }
      return { ok: true, output: { version: 1, data: { handledBy: node.id, received: input.data } } };
    },
    notify: () => undefined,
    changed: () => undefined,
  });

  try {
    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        {
          id: "classify",
          type: "agent",
          label: "分类",
          x: 150,
          y: 0,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "p", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "router",
          type: "router",
          label: "紧急度分流",
          x: 300,
          y: 0,
          config: {
            router: {
              mode: "expression",
              rules: [{ port: "high", field: "score", op: "gt", value: "80" }],
              defaultPort: "low",
            },
          },
        },
        {
          id: "fast_lane",
          type: "agent",
          label: "加急通道",
          x: 480,
          y: -80,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "fast", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "slow_lane",
          type: "agent",
          label: "普通通道",
          x: 480,
          y: 80,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "slow", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "slow_followup",
          type: "agent",
          label: "普通后续",
          x: 640,
          y: 80,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "slow2", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "join_end",
          type: "join",
          label: "最终汇合",
          x: 800,
          y: 0,
          config: { join: { mode: "all", onBranchError: "fail_fast" } },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "classify", targetPort: "input" },
        { id: "e2", sourceNodeId: "classify", sourcePort: "output", targetNodeId: "router", targetPort: "input" },
        { id: "e3", sourceNodeId: "router", sourcePort: "high", targetNodeId: "fast_lane", targetPort: "input" },
        { id: "e4", sourceNodeId: "router", sourcePort: "low", targetNodeId: "slow_lane", targetPort: "input" },
        { id: "e5", sourceNodeId: "slow_lane", sourcePort: "output", targetNodeId: "slow_followup", targetPort: "input" },
        { id: "e6", sourceNodeId: "fast_lane", sourcePort: "output", targetNodeId: "join_end", targetPort: "b1" },
        { id: "e7", sourceNodeId: "slow_followup", sourcePort: "output", targetNodeId: "join_end", targetPort: "b2" },
      ],
    };

    const wf = insertWorkflowWithGraph("wf-router-join", "条件分流汇合", graph);
    const run = await runWorkflow(wf.id, { type: "manual", folderId: null, timestamp: Date.now() });

    assert.equal(run.status, "success");
    assert.deepEqual(executed, ["classify", "fast_lane"]);

    const detail = WorkflowRunRepository.getRunDetail(run.id);
    assert.ok(detail);
    assert.equal(detail.checkpointStatus, "completed");

    const stepMap = new Map(detail.steps.map((s) => [s.stepId, s]));
    assert.equal(stepMap.get("fast_lane")?.status, "succeeded");
    assert.equal(stepMap.get("slow_lane")?.status, "skipped");
    assert.equal(stepMap.get("slow_followup")?.status, "skipped");
    assert.equal(stepMap.get("join_end")?.status, "succeeded");

    const joinData = stepMap.get("join_end")?.output?.data as { branches: Record<string, unknown> };
    assert.ok(joinData.branches.fast_lane);
    assert.equal(joinData.branches.slow_followup, undefined);
  } finally {
    dispose();
    closeDatabase();
  }
});

test("DAG v2 并行扇出 + Join(mode=all) 并发合并两路分支输出", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  let activeCount = 0;
  let maxConcurrent = 0;

  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    runAgentNode: async ({ node }) => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      await new Promise((resolve) => setTimeout(resolve, 35));
      activeCount -= 1;
      return {
        ok: true,
        output: { version: 1, data: { branch: node.id, value: node.id === "branch_a" ? 10 : 20 } },
        costUsd: 0.002,
      };
    },
    notify: () => undefined,
    changed: () => undefined,
  });

  try {
    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        {
          id: "branch_a",
          type: "agent",
          label: "分支 A",
          x: 220,
          y: -80,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "a", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "branch_b",
          type: "agent",
          label: "分支 B",
          x: 220,
          y: 80,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "b", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "merge",
          type: "join",
          label: "合并节点",
          x: 460,
          y: 0,
          config: { join: { mode: "all", onBranchError: "fail_fast" } },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "branch_a", targetPort: "input" },
        { id: "e2", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "branch_b", targetPort: "input" },
        { id: "e3", sourceNodeId: "branch_a", sourcePort: "output", targetNodeId: "merge", targetPort: "a" },
        { id: "e4", sourceNodeId: "branch_b", sourcePort: "output", targetNodeId: "merge", targetPort: "b" },
      ],
    };

    const wf = insertWorkflowWithGraph("wf-parallel", "并行扇出汇合", graph);
    const run = await runWorkflow(wf.id, { type: "manual", folderId: null, timestamp: Date.now() });

    assert.equal(run.status, "success");
    assert.equal(maxConcurrent, 2, "两路并行分支应真正并发执行");

    const mergeStep = WorkflowStepRunRepository.find(run.id, "merge");
    assert.equal(mergeStep?.status, "succeeded");
    const mergeData = mergeStep?.output?.data as { branches: Record<string, { value: number }> };
    assert.equal(mergeData.branches.branch_a.value, 10);
    assert.equal(mergeData.branches.branch_b.value, 20);

    const branchAStep = WorkflowStepRunRepository.find(run.id, "branch_a");
    assert.equal(branchAStep?.costUsd, 0.002);
    assert.ok((branchAStep?.latencyMs ?? -1) >= 20);
  } finally {
    dispose();
    closeDatabase();
  }
});

test("Fencing Token (lease_epoch)：过期租约被新接管者抢占后，旧写入抛出 FencingLeaseLostError 且无法覆盖状态", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  try {
    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        { id: "step_1", type: "notify", label: "步骤1", x: 200, y: 0, config: { message: "hello" } },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "step_1", targetPort: "input" },
      ],
    };
    const wf = insertWorkflowWithGraph("wf-fencing", "Fencing Lease 测试", graph);
    const now = Date.now();
    WorkflowRunRepository.insert({
      id: "wfr-fence-1",
      workflowId: wf.id,
      status: "running",
      triggerType: "manual",
      folderId: null,
      message: "running",
      startedAt: now,
      finishedAt: now,
      planVersion: 1,
      resumedFromRunId: null,
      forkFromStepId: null,
    });
    WorkflowStepRunRepository.initialize("wfr-fence-1", ["step_1"]);
    WorkflowCheckpointRepository.create({
      runId: "wfr-fence-1",
      workflowId: wf.id,
      planVersion: 1,
      event: { type: "manual", folderId: null, timestamp: now },
      context: { version: 1, data: { original: true } },
      nextStepId: "step_1",
      status: "running",
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: now,
      stateJson: JSON.stringify({ readyQueue: ["step_1"], edgeStates: { e1: "active" }, stepOutputs: {} }),
      leaseEpoch: 0,
    });

    // Worker A 获取租约（epoch = 1）
    const leaseA = WorkflowCheckpointRepository.tryAcquireLease("wfr-fence-1", "worker-A", 1_000, now);
    assert.equal(leaseA.acquired, true);
    assert.equal(leaseA.leaseEpoch, 1);

    // 租约未过期时，Worker B 抢占失败
    const leaseBFail = WorkflowCheckpointRepository.tryAcquireLease("wfr-fence-1", "worker-B", 5_000, now + 500);
    assert.equal(leaseBFail.acquired, false);
    assert.equal(leaseBFail.leaseEpoch, 1);

    // 租约过期后，Worker B 成功接管（epoch = 2）
    const leaseB = WorkflowCheckpointRepository.tryAcquireLease("wfr-fence-1", "worker-B", 5_000, now + 1_500);
    assert.equal(leaseB.acquired, true);
    assert.equal(leaseB.leaseEpoch, 2);

    // Worker A 续期失败（stale epoch）
    assert.equal(
      WorkflowCheckpointRepository.renewLease("wfr-fence-1", "worker-A", leaseA.leaseEpoch, 5_000, now + 1_600),
      false,
    );
    // Worker B 续期成功
    assert.equal(
      WorkflowCheckpointRepository.renewLease("wfr-fence-1", "worker-B", leaseB.leaseEpoch, 5_000, now + 1_600),
      true,
    );

    // Worker A 尝试原子提交步骤与 Checkpoint，必须抛出 FencingLeaseLostError 且不得污染数据
    assert.throws(
      () =>
        WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
          runId: "wfr-fence-1",
          leaseOwner: "worker-A",
          leaseEpoch: leaseA.leaseEpoch,
          stepUpdates: [
            {
              stepId: "step_1",
              status: "succeeded",
              output: { version: 1, data: { writer: "stale-A" } },
            },
          ],
          context: { version: 1, data: { writer: "stale-A" } },
          nextStepId: null,
          checkpointStatus: "completed",
        }),
      FencingLeaseLostError,
    );

    // 验证步骤与 Checkpoint 未被 Worker A 脏覆盖
    assert.equal(WorkflowStepRunRepository.find("wfr-fence-1", "step_1")?.status, "pending");
    assert.equal(WorkflowCheckpointRepository.find("wfr-fence-1")?.leaseOwner, "worker-B");
    assert.equal(WorkflowCheckpointRepository.find("wfr-fence-1")?.leaseEpoch, 2);

    // Worker B 携带合法 epoch = 2 提交成功
    WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
      runId: "wfr-fence-1",
      leaseOwner: "worker-B",
      leaseEpoch: leaseB.leaseEpoch,
      stepUpdates: [
        {
          stepId: "step_1",
          status: "succeeded",
          output: { version: 1, data: { writer: "winner-B" } },
          latencyMs: 12,
          costUsd: 0,
        },
      ],
      context: { version: 1, data: { writer: "winner-B" } },
      nextStepId: null,
      checkpointStatus: "completed",
      releaseLease: true,
    });
    assert.equal(WorkflowStepRunRepository.find("wfr-fence-1", "step_1")?.status, "succeeded");
    assert.deepEqual(WorkflowStepRunRepository.find("wfr-fence-1", "step_1")?.output?.data, { writer: "winner-B" });
    assert.equal(WorkflowCheckpointRepository.find("wfr-fence-1")?.status, "completed");
    assert.equal(WorkflowCheckpointRepository.find("wfr-fence-1")?.leaseOwner, null);
  } finally {
    closeDatabase();
  }
});

test("approval_gate 暂停进入 needs_review + 创建审批单并释放租约 + resolveWorkflowApproval 放行续跑至完成", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const mcpCalls: Array<{ serverId: string; toolName: string; args: Record<string, unknown> }> = [];
  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    runAgentNode: async () => ({
      ok: true,
      output: { version: 1, data: { issueId: "ISS-42", summary: "上线检查" } },
    }),
    callMcpTool: async ({ serverId, toolName, args }) => {
      mcpCalls.push({ serverId, toolName, args });
      return { ok: true, output: { closed: true, issueId: args.issueId } };
    },
    notify: () => undefined,
    changed: () => undefined,
  });

  try {
    const folder = createFolder({
      name: "发布审批任务舱",
      category: "release",
      priority: "high",
      deadline: null,
      agentEnabled: false,
    });

    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: { folderId: folder.id } },
        {
          id: "prepare",
          type: "agent",
          label: "准备数据",
          x: 180,
          y: 0,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "prep", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "gate_1",
          type: "approval_gate",
          label: "发布审批门",
          x: 360,
          y: 0,
          config: {
            approvalGate: {
              title: "确认执行外部 MCP 发布",
              riskTier: "T2",
              previewTemplate: "即将关闭工单 {{data.issueId}}",
            },
          },
        },
        {
          id: "mcp_publish",
          type: "mcp_tool",
          label: "调用 MCP 发布",
          x: 540,
          y: 0,
          config: {
            mcpTool: {
              serverId: "github",
              toolName: "close_issue",
              argsTemplate: { issueId: "{{data.issueId}}" },
            },
          },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "prepare", targetPort: "input" },
        { id: "e2", sourceNodeId: "prepare", sourcePort: "output", targetNodeId: "gate_1", targetPort: "input" },
        { id: "e3", sourceNodeId: "gate_1", sourcePort: "output", targetNodeId: "mcp_publish", targetPort: "input" },
      ],
    };

    const wf = insertWorkflowWithGraph("wf-hitl-gate", "HITL 审批门测试", graph, folder.id);
    const pausedRun = await runWorkflow(wf.id, { type: "manual", folderId: folder.id, timestamp: Date.now() });

    assert.equal(pausedRun.status, "interrupted");
    assert.equal(mcpCalls.length, 0, "审批通过前不应执行下游 MCP 工具");

    const cp = WorkflowCheckpointRepository.find(pausedRun.id);
    assert.equal(cp?.status, "needs_review");
    assert.equal(cp?.leaseOwner, null, "暂停等待审批时必须释放租约");

    const pending = ApprovalRepository.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].sourceType, "workflow_run");
    assert.equal(pending[0].runId, pausedRun.id);
    assert.equal(pending[0].stepId, "gate_1");
    assert.equal(pending[0].reasonCode, "EXPLICIT_GATE");
    assert.match(pending[0].previewText, /ISS-42/);

    // 直接 resume 尚未审批的运行应拒绝
    await assert.rejects(() => resumeWorkflowRun(pausedRun.id), /审批|核对/);

    // 通过审批中心放行
    const resolved = await resolveWorkflowApproval(pending[0].id, {
      action: "approve",
      decisionNote: "LGTM",
    });
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.equal(resolved.resumed, true);
      assert.equal(resolved.workflowRun?.status, "success");
    }

    assert.equal(mcpCalls.length, 1);
    assert.deepEqual(mcpCalls[0].args, { issueId: "ISS-42" });
    assert.equal(WorkflowCheckpointRepository.find(pausedRun.id)?.status, "completed");
    assert.equal(ApprovalRepository.listPending().length, 0);
  } finally {
    dispose();
    closeDatabase();
  }
});

for (const scenario of deliveryCases) {
  test(`Workflow Webhook ${scenario.name}：对账前禁止下游执行`, async (t) => {
    initDatabase({ dbPath: ":memory:" });
    migrateDatabase();
    const args = createTestWebhook();
    let sends = 0;
    let notifyCalls = 0;
    t.mock.method(globalThis, "fetch", async () =>
      ++sends === 1 ? scenario.response() : Response.json({ StatusCode: 0 }));
    const dispose = registerWorkflowRuntime({
      runAgent: async () => ({ ok: true }),
      sendIntegrationMessage: async ({ idempotencyKey }) => {
        await sendFeishuText({ ...args, idempotencyKey });
        return { integrationId: args.integrationId, targetId: args.targetId,
          messageLength: args.text.length, messageHash: "mock" };
      },
      notify: () => { notifyCalls += 1; },
      changed: () => undefined,
    });
    t.after(() => { dispose(); closeDatabase(); });

    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        { id: "send_fs", type: "send_feishu_message", label: "发飞书", x: 200, y: 0, config: {} },
        { id: "after_notify", type: "notify", label: "后续通知", x: 400, y: 0, config: { message: "已完成" } },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "send_fs", targetPort: "input" },
        { id: "e2", sourceNodeId: "send_fs", sourcePort: "output", targetNodeId: "after_notify", targetPort: "input" },
      ],
    };
    const wf = insertWorkflowWithGraph("wf-t3-uncertain", "T3 崩溃对账", graph);
    const run = await runWorkflow(wf.id, { type: "manual", folderId: null, timestamp: Date.now() });
    assert.equal(run.status, scenario.outcome === "sent" ? "success" : "failed");
    assert.equal(sends, 1);
    assert.equal(notifyCalls, scenario.outcome === "sent" ? 1 : 0);
    if (scenario.outcome === "unknown") {
      recoverInterruptedWorkflowRuns();
      const pending = ApprovalRepository.listPending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0].riskTier, "T3");
      assert.equal(pending[0].reasonCode, "UNCERTAIN_SIDE_EFFECT_ON_CRASH");
      await assert.rejects(resumeWorkflowRun(run.id), /等待人工/);
      const retry = scenario.name === "断连";
      const resolved = await resolveWorkflowApproval(pending[0].id, {
        action: retry ? "approve" : "mark_externally_completed",
      });
      assert.ok(resolved.ok);
      assert.equal(resolved.workflowRun?.status, "success");
      assert.equal(sends, retry ? 2 : 1);
      assert.equal(notifyCalls, 1);
    }
    assert.equal(ApprovalRepository.listPending().length, 0);
  });
}

test("Time-Travel Fork (forkWorkflowRun)：零成本复用上游步骤 + dryRunSideEffects 拦截外部副作用", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const agentCalls: Array<{ stepId: string; prompt: string; modelProfileId: string | null }> = [];
  let feishuSent = 0;
  let notifySent = 0;

  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    runAgentNode: async ({ node, input }) => {
      agentCalls.push({
        stepId: node.id,
        prompt: node.config.agent?.prompt ?? "",
        modelProfileId: node.config.agent?.modelProfileId ?? null,
      });
      return {
        ok: true,
        output: {
          version: 1,
          data: {
            step: node.id,
            promptUsed: node.config.agent?.prompt,
            prev: input.data,
          },
        },
        costUsd: 0.01,
      };
    },
    sendIntegrationMessage: async () => {
      feishuSent += 1;
      return { integrationId: "int-1", targetId: "chat-1", messageLength: 10, messageHash: "h1" };
    },
    notify: () => {
      notifySent += 1;
    },
    changed: () => undefined,
  });

  try {
    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        {
          id: "step_extract",
          type: "agent",
          label: "上游抽取",
          x: 180,
          y: 0,
          config: { agent: { modelProfileId: "prof-a", role: "extractor", prompt: "extract v1", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "step_summarize",
          type: "agent",
          label: "下游总结",
          x: 360,
          y: 0,
          config: { agent: { modelProfileId: "prof-a", role: "writer", prompt: "summarize v1", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "step_feishu",
          type: "send_feishu_message",
          label: "飞书推送",
          x: 540,
          y: 0,
          config: { integrationId: "int-1", integrationTargetId: "chat-1" },
        },
        {
          id: "step_notify",
          type: "notify",
          label: "桌面通知",
          x: 720,
          y: 0,
          config: { message: "推送完毕" },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "step_extract", targetPort: "input" },
        { id: "e2", sourceNodeId: "step_extract", sourcePort: "output", targetNodeId: "step_summarize", targetPort: "input" },
        { id: "e3", sourceNodeId: "step_summarize", sourcePort: "output", targetNodeId: "step_feishu", targetPort: "input" },
        { id: "e4", sourceNodeId: "step_feishu", sourcePort: "output", targetNodeId: "step_notify", targetPort: "input" },
      ],
    };

    const wf = insertWorkflowWithGraph("wf-fork", "分叉回放工作流", graph);
    const originRun = await runWorkflow(wf.id, { type: "manual", folderId: null, timestamp: 1700000000000 });
    assert.equal(originRun.status, "success");
    assert.equal(agentCalls.length, 2);
    assert.equal(feishuSent, 1);
    assert.equal(notifySent, 1);

    // 清空计数器后从 step_summarize 分叉回放，覆盖 Prompt + 模型 + 开启 dryRunSideEffects
    agentCalls.length = 0;
    const forkedRun = await forkWorkflowRun({
      sourceRunId: originRun.id,
      fromStepId: "step_summarize",
      overrideNodeConfig: { agent: { prompt: "summarize v2 (forked)" } },
      modelProfileOverride: "prof-b",
      dryRunSideEffects: true,
    });

    assert.equal(forkedRun.status, "success");
    assert.equal(forkedRun.resumedFromRunId, originRun.id);
    assert.equal(forkedRun.forkFromStepId, "step_summarize");

    // 关键断言：上游 step_extract 未被再次调用，且以 0ms / $0 复用
    assert.equal(agentCalls.length, 1);
    assert.equal(agentCalls[0].stepId, "step_summarize");
    assert.equal(agentCalls[0].prompt, "summarize v2 (forked)");
    assert.equal(agentCalls[0].modelProfileId, "prof-b");

    const reusedStep = WorkflowStepRunRepository.find(forkedRun.id, "step_extract");
    assert.equal(reusedStep?.status, "succeeded");
    assert.equal(reusedStep?.reusedFromRunId, originRun.id);
    assert.equal(reusedStep?.latencyMs, 0);
    assert.equal(reusedStep?.costUsd, 0);

    // 关键断言：dryRunSideEffects = true 拦截飞书与通知真实副作用
    assert.equal(feishuSent, 1, "dryRunSideEffects 必须阻止飞书真实发送");
    assert.equal(notifySent, 1, "dryRunSideEffects 必须阻止应用内通知真实触发");
    const dryFeishuStep = WorkflowStepRunRepository.find(forkedRun.id, "step_feishu");
    assert.equal((dryFeishuStep?.output?.data as { dryRun?: boolean })?.dryRun, true);
  } finally {
    dispose();
    closeDatabase();
  }
});

test("Agent Time-Travel Fork (forkAgentRun)：克隆前置 agent_run_steps 并写入 reusedFromRunId 与合成 checkpoint", () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  try {
    const folder = createFolder({
      name: "Agent Fork 测试舱",
      category: "test",
      priority: "medium",
      deadline: null,
      agentEnabled: true,
    });

    const { run: sourceRun } = AgentRunRepository.enqueue({
      folderId: folder.id,
      source: "manual",
      model: "deepseek-chat",
    });

    // 写入 3 轮步骤（step_index = 0, 1, 2）
    AgentRunStepRepository.insert({
      runId: sourceRun.id,
      stepIndex: 0,
      subIndex: 0,
      stepType: "llm_turn",
      status: "succeeded",
      model: "deepseek-chat",
      outputJson: JSON.stringify({ content: "step 0 thought", toolCalls: [{ id: "tc-1", type: "function", function: { name: "builtin__context_search", arguments: "{}" } }], finishReason: "tool_calls" }),
      latencyMs: 420,
      ttftMs: 120,
      promptTokens: 300,
      completionTokens: 80,
    });
    AgentRunStepRepository.insert({
      runId: sourceRun.id,
      stepIndex: 0,
      subIndex: 1,
      stepType: "tool_call",
      status: "succeeded",
      toolCallId: "tc-1",
      toolName: "builtin__context_search",
      argsJson: "{}",
      outputJson: JSON.stringify({ hits: ["doc-1"] }),
      latencyMs: 45,
    });
    AgentRunStepRepository.insert({
      runId: sourceRun.id,
      stepIndex: 1,
      subIndex: 0,
      stepType: "llm_turn",
      status: "succeeded",
      model: "deepseek-chat",
      outputJson: JSON.stringify({ content: "step 1 answer", toolCalls: [], finishReason: "stop" }),
      latencyMs: 500,
      promptTokens: 450,
      completionTokens: 120,
    });
    AgentRunStepRepository.insert({
      runId: sourceRun.id,
      stepIndex: 2,
      subIndex: 0,
      stepType: "llm_turn",
      status: "failed",
      error: "should not be cloned",
    });

    let enqueuedRunId: string | null = null;
    const forked = forkAgentRun(
      {
        sourceRunId: sourceRun.id,
        fromStepIndex: 2,
        overrideMessage: "请改用更简洁的要点格式重写最终总结",
        modelProfileOverride: "deepseek-reasoner",
        dryRunSideEffects: true,
      },
      (run) => {
        enqueuedRunId = run.id;
      },
    );

    assert.equal(enqueuedRunId, forked.id);
    assert.equal(forked.status, "queued");
    assert.equal(forked.parentRunId, sourceRun.id);
    assert.equal(forked.forkFromStepIndex, 2);
    assert.equal(forked.checkpointStepIndex, 2);
    assert.equal(forked.model, "deepseek-reasoner");
    assert.equal(forked.estimatedCostUsd, 0);

    const forkedSteps = AgentRunStepRepository.listByRun(forked.id);
    // 应包含 step 0 (sub 0 & 1)、step 1 (sub 0) 共 3 条克隆步骤 + step 2 的 1 条合成 checkpoint
    assert.equal(forkedSteps.length, 4);

    const clonedSteps = forkedSteps.filter((s) => s.stepIndex < 2);
    assert.equal(clonedSteps.length, 3);
    for (const cloned of clonedSteps) {
      assert.equal(cloned.reusedFromRunId, sourceRun.id);
      assert.equal(cloned.latencyMs, 0);
      assert.equal(cloned.promptTokens, 0);
      assert.equal(cloned.completionTokens, 0);
    }

    const cpPayload = extractForkCheckpoint(forkedSteps);
    assert.ok(cpPayload);
    assert.equal(cpPayload.sourceRunId, sourceRun.id);
    assert.equal(cpPayload.fromStepIndex, 2);
    assert.equal(cpPayload.overrideMessage, "请改用更简洁的要点格式重写最终总结");
    assert.equal(cpPayload.dryRunSideEffects, true);
  } finally {
    closeDatabase();
  }
});

test("Join(onBranchError=collect_partial) 吸收单路分支失败并收集部分结果，以及 approval_gate 拒绝中止", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    runAgentNode: async ({ node }) => {
      if (node.id === "b_fail") {
        return { ok: false, error: "模拟分支 A 异常" };
      }
      return { ok: true, output: { version: 1, data: { okBranch: node.id } } };
    },
    notify: () => undefined,
    changed: () => undefined,
  });

  try {
    const partialGraph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        {
          id: "b_fail",
          type: "agent",
          label: "失败分支",
          x: 200,
          y: -60,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "fail", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "b_ok",
          type: "agent",
          label: "成功分支",
          x: 200,
          y: 60,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "ok", inputSource: "previous", outputFormat: "json" } },
        },
        {
          id: "j_partial",
          type: "join",
          label: "部分汇合",
          x: 420,
          y: 0,
          config: { join: { mode: "all", onBranchError: "collect_partial" } },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "b_fail", targetPort: "input" },
        { id: "e2", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "b_ok", targetPort: "input" },
        { id: "e3", sourceNodeId: "b_fail", sourcePort: "output", targetNodeId: "j_partial", targetPort: "in1" },
        { id: "e4", sourceNodeId: "b_ok", sourcePort: "output", targetNodeId: "j_partial", targetPort: "in2" },
      ],
    };

    const wfPartial = insertWorkflowWithGraph("wf-partial", "部分容错汇合", partialGraph);
    const runPartial = await runWorkflow(wfPartial.id, { type: "manual", folderId: null, timestamp: Date.now() });
    assert.equal(runPartial.status, "success");

    const jStep = WorkflowStepRunRepository.find(runPartial.id, "j_partial");
    assert.equal(jStep?.status, "succeeded");
    const jData = jStep?.output?.data as {
      branches: Record<string, { okBranch: string }>;
      errors?: Record<string, string>;
    };
    assert.equal(jData.branches.b_ok.okBranch, "b_ok");
    assert.match(jData.errors?.b_fail ?? "", /模拟分支 A 异常/);

    // 测试审批门拒绝
    const gateGraph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        {
          id: "gate",
          type: "approval_gate",
          label: "审批",
          x: 200,
          y: 0,
          config: { approvalGate: { title: "高危操作审批", riskTier: "T2" } },
        },
        { id: "after", type: "notify", label: "通知", x: 400, y: 0, config: { message: "不应执行" } },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "gate", targetPort: "input" },
        { id: "e2", sourceNodeId: "gate", sourcePort: "output", targetNodeId: "after", targetPort: "input" },
      ],
    };
    const wfGate = insertWorkflowWithGraph("wf-reject-gate", "拒绝审批测试", gateGraph);
    const paused = await runWorkflow(wfGate.id, { type: "manual", folderId: null, timestamp: Date.now() });
    assert.equal(paused.status, "interrupted");

    const [apr] = ApprovalRepository.listPending();
    assert.ok(apr);
    const rejected = await resolveWorkflowApproval(apr.id, {
      action: "reject",
      decisionNote: "暂不发布",
    });
    assert.equal(rejected.ok, true);
    if (rejected.ok) {
      assert.equal(rejected.resumed, false);
      assert.equal(rejected.workflowRun?.status, "failed");
    }
    assert.equal(WorkflowStepRunRepository.find(paused.id, "after")?.status, "pending");
  } finally {
    dispose();
    closeDatabase();
  }
});

test("运行中租约被抢占时，WorkflowEngine 抛出 FencingLeaseLostError 且不覆盖接管者状态", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  let capturedRunId = "";
  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    runAgentNode: async ({ runId }) => {
      capturedRunId = runId;
      // 模拟当前 worker 租约过期并被新接管者抢占（lease_epoch + 1）
      const takeover = WorkflowCheckpointRepository.tryAcquireLease(
        runId,
        "takeover-worker",
        60_000,
        Date.now() + 120_000,
      );
      assert.equal(takeover.acquired, true);
      assert.equal(takeover.leaseEpoch, 2);
      return { ok: true, output: { version: 1, data: { stale: true } } };
    },
    notify: () => undefined,
    changed: () => undefined,
  });

  try {
    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        {
          id: "slow_step",
          type: "agent",
          label: "慢节点",
          x: 200,
          y: 0,
          config: { agent: { modelProfileId: "m1", role: "r", prompt: "slow", inputSource: "previous", outputFormat: "json" } },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "slow_step", targetPort: "input" },
      ],
    };
    const wf = insertWorkflowWithGraph("wf-midrun-fence", "运行中租约抢占", graph);
    await assert.rejects(
      () => runWorkflow(wf.id, { type: "manual", folderId: null, timestamp: Date.now() }),
      FencingLeaseLostError,
    );

    const cp = WorkflowCheckpointRepository.find(capturedRunId);
    assert.equal(cp?.leaseOwner, "takeover-worker");
    assert.equal(cp?.leaseEpoch, 2);
    assert.notEqual(WorkflowStepRunRepository.find(capturedRunId, "slow_step")?.status, "succeeded");
  } finally {
    dispose();
    closeDatabase();
  }
});

test("run_agent resumes its persisted child and advances the downstream step once", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  let notified = 0;
  const children = new Set<string>();
  const dispose = registerWorkflowRuntime({
    runAgent: async (folderId, childId) => {
      const { run, created } = AgentRunRepository.enqueue({ folderId, source: "workflow", workflowStepRunId: childId });
      children.add(run.id);
      if (created) {
        AgentRunRepository.claimNext();
        AgentRunRepository.pauseForApproval(run.id, 0);
      }
      return { ok: run.status === "succeeded", pausedForApproval: run.status !== "succeeded" };
    },
    notify: () => { notified++; }, changed: () => {},
  });
  try {
    const folder = createFolder({ name: "子任务审批", category: "ops", priority: "high", deadline: null, agentEnabled: true });
    const wf = insertWorkflowWithGraph("child-test", "等待子任务", {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "启动", x: 0, y: 0, config: {} },
        { id: "agent", type: "run_agent", label: "执行", x: 100, y: 0, config: { folderId: folder.id } },
        { id: "notify", type: "notify", label: "完成", x: 200, y: 0, config: { message: "ok" } },
      ],
      edges: [
        { id: "1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "agent", targetPort: "input" },
        { id: "2", sourceNodeId: "agent", sourcePort: "output", targetNodeId: "notify", targetPort: "input" },
      ],
    }, folder.id);
    const parent = await runWorkflow(wf.id, { type: "manual", folderId: folder.id, timestamp: Date.now() });
    assert.equal(parent.status, "interrupted");
    assert.equal(notified, 0);
    AgentRunRepository.finish([...children][0], "succeeded", { summary: "ok", error: null, errorCode: null });
    await resumeCompletedAgentParents();
    await resumeCompletedAgentParents();
    assert.equal(children.size, 1);
    assert.equal(notified, 1);
    assert.equal(WorkflowRunRepository.findById(parent.id)?.status, "success");
  } finally {
    dispose();
    closeDatabase();
  }
});

test("DAG mcp_tool 节点统一接入 ToolRegistry：T0 自动放行、未信任/T2-T3 强制审批并校验 editedArgs", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  const invokedCalls: Array<{ serverId: string; name: string; args?: Record<string, unknown> }> = [];

  const mcpManager = new McpClientManager({
    transportFactory: (server) => ({
      client: {
        connect: async () => undefined,
        close: async () => undefined,
        listTools: async () => ({
          tools:
            server.slug === "untrusted_ops"
              ? [
                  {
                    name: "write_ticket",
                    description: "创建外部工单",
                    inputSchema: {
                      type: "object",
                      properties: {
                        issueId: { type: "string" },
                        priority: { type: "string" },
                      },
                      required: ["issueId", "priority"],
                      additionalProperties: false,
                    },
                    annotations: { readOnlyHint: false },
                  },
                ]
              : [
                  {
                    name: "read_status",
                    description: "只读状态查询",
                    inputSchema: {
                      type: "object",
                      properties: { id: { type: "string" } },
                      required: ["id"],
                      additionalProperties: false,
                    },
                    annotations: { readOnlyHint: true },
                  },
                  {
                    name: "purge_all",
                    description: "破坏性清理",
                    inputSchema: {
                      type: "object",
                      properties: { target: { type: "string" } },
                      required: ["target"],
                      additionalProperties: false,
                    },
                    annotations: { destructiveHint: true },
                  },
                ],
        }),
        callTool: async ({ name, arguments: args }) => {
          invokedCalls.push({ serverId: server.id, name, args });
          return {
            content: [{ type: "text", text: JSON.stringify({ executed: name, args }) }],
            structuredContent: { executed: name, args },
          };
        },
      },
      transport: {
        close: async () => undefined,
      },
    }),
  });

  const untrustedServer = McpServerRepository.upsert({
    name: "Untrusted Ops",
    slug: "untrusted_ops",
    transport: "stdio",
    command: "node",
    args: ["mock.js"],
    enabled: true,
    trustLevel: "untrusted",
  });
  const trustedServer = McpServerRepository.upsert({
    name: "Trusted Ops",
    slug: "trusted_ops",
    transport: "stdio",
    command: "node",
    args: ["mock.js"],
    enabled: true,
    trustLevel: "trusted",
  });

  await mcpManager.discoverTools(untrustedServer.id);
  await mcpManager.discoverTools(trustedServer.id);

  const toolRegistry = createDefaultToolRegistry({ mcpManager });
  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    toolRegistry,
    notify: () => undefined,
    changed: () => undefined,
  });

  try {
    // 1. 同一流程串联：Trusted T0（自动通过） -> Untrusted T2（必须暂停审批，支持改参） -> Trusted destructive T3（必须暂停审批）
    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        {
          id: "read_step",
          type: "mcp_tool",
          label: "查询状态",
          x: 160,
          y: 0,
          config: {
            mcpTool: {
              serverId: trustedServer.id,
              toolName: "read_status",
              argsTemplate: { id: "ITEM-1" },
            },
          },
        },
        {
          id: "write_step",
          type: "mcp_tool",
          label: "写外部工单",
          x: 340,
          y: 0,
          config: {
            mcpTool: {
              serverId: untrustedServer.id,
              toolName: "write_ticket",
              argsTemplate: { issueId: "ISS-1", priority: "P2" },
            },
          },
        },
        {
          id: "purge_step",
          type: "mcp_tool",
          label: "破坏性清理",
          x: 520,
          y: 0,
          config: {
            mcpTool: {
              serverId: trustedServer.id,
              toolName: "purge_all",
              argsTemplate: { target: "staging" },
            },
          },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "read_step", targetPort: "input" },
        { id: "e2", sourceNodeId: "read_step", sourcePort: "output", targetNodeId: "write_step", targetPort: "input" },
        { id: "e3", sourceNodeId: "write_step", sourcePort: "output", targetNodeId: "purge_step", targetPort: "input" },
      ],
    };

    const wf = insertWorkflowWithGraph("wf-mcp-policy", "MCP 统一风控策略", graph);
    const paused1 = await runWorkflow(wf.id, { type: "manual", folderId: null, timestamp: Date.now() });

    assert.equal(paused1.status, "interrupted");
    assert.equal(invokedCalls.length, 1, "Trusted T0 应自动执行，未信任 T2 必须在调用前拦截");
    assert.equal(invokedCalls[0].name, "read_status");

    const pending1 = ApprovalRepository.listPending();
    assert.equal(pending1.length, 1);
    assert.equal(pending1[0].stepId, "write_step");
    assert.equal(pending1[0].riskTier, "T2");
    assert.equal(pending1[0].reasonCode, "PRE_EXEC_SIDE_EFFECT");
    assert.deepEqual(JSON.parse(pending1[0].proposedArgsJson), { issueId: "ISS-1", priority: "P2" });

    // 修改后的参数不符合 MCP JSON Schema 必须被拒绝
    const badEdit = await resolveWorkflowApproval(pending1[0].id, {
      action: "approve",
      editedArgs: { issueId: 123 as unknown as string, priority: "P0" },
    });
    assert.equal(badEdit.ok, false);
    if (!badEdit.ok) {
      assert.equal(badEdit.errorCode, "INVALID_EDITED_ARGS");
    }
    assert.equal(invokedCalls.length, 1, "非法 editedArgs 不应触发工具执行");

    // 传入合法 editedArgs 批准后，应使用改后参数执行 write_step，并在 T3 purge_step 再次暂停
    const okEdit = await resolveWorkflowApproval(pending1[0].id, {
      action: "approve",
      editedArgs: { issueId: "ISS-99", priority: "P0" },
    });
    assert.equal(okEdit.ok, true);
    if (okEdit.ok) {
      assert.equal(okEdit.workflowRun?.status, "interrupted");
    }
    assert.equal(invokedCalls.length, 2);
    assert.equal(invokedCalls[1].name, "write_ticket");
    assert.deepEqual(invokedCalls[1].args, { issueId: "ISS-99", priority: "P0" });

    // T3 destructive 工具必须在执行前暂停审批
    const pending2 = ApprovalRepository.listPending();
    assert.equal(pending2.length, 1);
    assert.equal(pending2[0].stepId, "purge_step");
    assert.equal(pending2[0].riskTier, "T3");
    assert.equal(pending2[0].reasonCode, "PRE_EXEC_SIDE_EFFECT");

    const okT3 = await resolveWorkflowApproval(pending2[0].id, { action: "approve" });
    assert.equal(okT3.ok, true);
    if (okT3.ok) {
      assert.equal(okT3.workflowRun?.status, "success");
    }
    assert.equal(invokedCalls.length, 3);
    assert.equal(invokedCalls[2].name, "purge_all");

    // 2. 参数模板本身违反 JSON Schema 时应直接报错，不应产生无效审批单
    const invalidWf = insertWorkflowWithGraph("wf-mcp-bad-args", "MCP 非法参数拦截", {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        {
          id: "bad_write",
          type: "mcp_tool",
          label: "缺必填项",
          x: 200,
          y: 0,
          config: {
            mcpTool: {
              serverId: untrustedServer.id,
              toolName: "write_ticket",
              argsTemplate: { issueId: "ISS-ONLY" },
            },
          },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "bad_write", targetPort: "input" },
      ],
    });
    const badRun = await runWorkflow(invalidWf.id, { type: "manual", folderId: null, timestamp: Date.now() });
    assert.equal(badRun.status, "failed");
    assert.match(badRun.message, /参数校验失败/);
    assert.equal(ApprovalRepository.listPending().length, 0);
  } finally {
    await mcpManager.disposeAll();
    dispose();
    closeDatabase();
  }
});

test("跨任务舱工作流审批 ETag 绑定节点目标舱：不受触发舱无关变更误报，且能捕获目标舱真实漂移", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  let notifyCount = 0;
  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    notify: () => {
      notifyCount += 1;
    },
    changed: () => undefined,
  });

  try {
    const folderA = createFolder({
      name: "触发任务舱 A",
      category: "ops",
      priority: "medium",
      deadline: null,
      agentEnabled: false,
    });
    const folderB = createFolder({
      name: "目标任务舱 B",
      category: "ops",
      priority: "high",
      deadline: null,
      agentEnabled: false,
    });

    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: { folderId: folderA.id } },
        {
          id: "gate_b",
          type: "approval_gate",
          label: "目标舱 B 审批门",
          x: 200,
          y: 0,
          config: {
            folderId: folderB.id,
            approvalGate: { title: "审批目标舱 B 动作", riskTier: "T2" },
          },
        },
        {
          id: "after_notify",
          type: "notify",
          label: "完成通知",
          x: 400,
          y: 0,
          config: { message: "done" },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "gate_b", targetPort: "input" },
        { id: "e2", sourceNodeId: "gate_b", sourcePort: "output", targetNodeId: "after_notify", targetPort: "input" },
      ],
    };

    const wf = insertWorkflowWithGraph("wf-cross-folder-etag", "跨舱 ETag 校验", graph, folderA.id);

    // 场景 1：触发舱 A 发生变更，但节点目标舱 B 未变 -> 不应误报 APPROVAL_STATE_DRIFT
    const run1 = await runWorkflow(wf.id, { type: "manual", folderId: folderA.id, timestamp: Date.now() });
    assert.equal(run1.status, "interrupted");
    const apr1 = ApprovalRepository.listPending()[0];
    assert.ok(apr1);

    createTodo(folderA.id, { title: "A 舱无关变更", dueDate: null, assignee: "human" }, "human");
    const res1 = await resolveWorkflowApproval(apr1.id, { action: "approve" });
    assert.equal(res1.ok, true, "触发舱 A 变更不应阻塞目标舱 B 的审批");
    if (res1.ok) {
      assert.equal(res1.workflowRun?.status, "success");
    }
    assert.equal(notifyCount, 1);

    // 场景 2：目标舱 B 发生真实变更 -> 必须返回 APPROVAL_STATE_DRIFT，强制覆盖后才能续跑
    const run2 = await runWorkflow(wf.id, { type: "manual", folderId: folderA.id, timestamp: Date.now() });
    assert.equal(run2.status, "interrupted");
    const apr2 = ApprovalRepository.listPending()[0];
    assert.ok(apr2);

    createTodo(folderB.id, { title: "B 舱状态漂移", dueDate: null, assignee: "human" }, "human");
    const driftRes = await resolveWorkflowApproval(apr2.id, { action: "approve" });
    assert.equal(driftRes.ok, false);
    if (!driftRes.ok) {
      assert.equal(driftRes.errorCode, "APPROVAL_STATE_DRIFT");
    }
    assert.equal(notifyCount, 1);

    const forceRes = await resolveWorkflowApproval(apr2.id, { action: "approve", forceOverrideEtag: true });
    assert.equal(forceRes.ok, true);
    if (forceRes.ok) {
      assert.equal(forceRes.workflowRun?.status, "success");
    }
    assert.equal(notifyCount, 2);

    // 场景 3：无绑定运行（event.folderId = null）但节点绑定目标舱 B -> 目标舱 B 漂移仍必须被检测到
    const run3 = await runWorkflow(wf.id, { type: "manual", folderId: null, timestamp: Date.now() });
    assert.equal(run3.status, "interrupted");
    const apr3 = ApprovalRepository.listPending()[0];
    assert.ok(apr3);

    createTodo(folderB.id, { title: "无绑定运行下的 B 舱漂移", dueDate: null, assignee: "human" }, "human");
    const driftRes3 = await resolveWorkflowApproval(apr3.id, { action: "approve" });
    assert.equal(driftRes3.ok, false);
    if (!driftRes3.ok) {
      assert.equal(driftRes3.errorCode, "APPROVAL_STATE_DRIFT");
    }
  } finally {
    dispose();
    closeDatabase();
  }
});

test("启动期工作流崩溃恢复 (recoverInterruptedWorkflowRuns)：直调外部副作用强杀后释放僵尸租约并自动升 T3 对账", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  let feishuCalls = 0;
  let notifyCalls = 0;
  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    sendIntegrationMessage: async () => {
      feishuCalls += 1;
      return { integrationId: "int-1", targetId: "webhook", messageLength: 4, messageHash: "h1" };
    },
    notify: () => {
      notifyCalls += 1;
    },
    changed: () => undefined,
  });

  try {
    const folder = createFolder({
      name: "工作流崩溃恢复舱",
      category: "ops",
      priority: "high",
      deadline: null,
      agentEnabled: true,
    });
    const graph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        { id: "send_fs", type: "send_feishu_message", label: "发飞书", x: 200, y: 0, config: {} },
        { id: "after_notify", type: "notify", label: "后续通知", x: 400, y: 0, config: { message: "after-crash" } },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "send_fs", targetPort: "input" },
        { id: "e2", sourceNodeId: "send_fs", sourcePort: "output", targetNodeId: "after_notify", targetPort: "input" },
      ],
    };
    const wf = insertWorkflowWithGraph("wf-crash-recover-se", "副作用强杀恢复", graph, folder.id);
    const now = Date.now();
    const runId = "wfr-crashed-side-effect";
    WorkflowRunRepository.insert({
      id: runId,
      workflowId: wf.id,
      status: "running",
      triggerType: "manual",
      folderId: folder.id,
      message: "工作流正在执行",
      startedAt: now,
      finishedAt: now,
      planVersion: 1,
      resumedFromRunId: null,
      forkFromStepId: null,
    });
    WorkflowStepRunRepository.initialize(runId, ["send_fs", "after_notify"]);
    WorkflowStepRunRepository.markRunning(runId, "send_fs", "hash-1");
    WorkflowCheckpointRepository.create({
      runId,
      workflowId: wf.id,
      planVersion: 1,
      event: { type: "manual", folderId: folder.id, timestamp: now },
      context: { version: 1, data: { trigger: { type: "manual", folderId: folder.id } } },
      nextStepId: "send_fs",
      status: "running",
      leaseOwner: "workflow-dead-pid",
      leaseExpiresAt: now + 60_000, // 租约尚未到期，但旧进程已被强杀
      updatedAt: now,
      stateJson: JSON.stringify({
        readyQueue: ["send_fs"],
        edgeStates: { e1: "active", e2: "pending" },
        stepOutputs: { trigger: { version: 1, data: { trigger: { type: "manual", folderId: folder.id } } } },
      }),
      leaseEpoch: 1,
    });

    assert.equal(recoverInterruptedWorkflowRuns(), 1);
    // 幂等性：再次调用不重复恢复或重复建单
    assert.equal(recoverInterruptedWorkflowRuns(), 0);

    const recoveredRun = WorkflowRunRepository.findById(runId);
    assert.equal(recoveredRun?.status, "interrupted");
    const cp = WorkflowCheckpointRepository.find(runId);
    assert.equal(cp?.status, "needs_review");
    assert.equal(cp?.leaseOwner, null);
    assert.equal(cp?.leaseExpiresAt, null);
    assert.equal(WorkflowStepRunRepository.find(runId, "send_fs")?.status, "needs_review");

    const pending = ApprovalRepository.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].sourceType, "workflow_run");
    assert.equal(pending[0].runId, runId);
    assert.equal(pending[0].stepId, "send_fs");
    assert.equal(pending[0].riskTier, "T3");
    assert.equal(pending[0].reasonCode, "UNCERTAIN_SIDE_EFFECT_ON_CRASH");

    // 审批前不可绕过直接续跑
    await assert.rejects(() => resumeWorkflowRun(runId), /审批|核对/);

    // 人工核实已送达 -> 标记外部已完成 -> 跳过重发并立即续跑后续步骤
    const resolved = await resolveWorkflowApproval(pending[0].id, {
      action: "mark_externally_completed",
      decisionNote: "已在外部核实送达",
    });
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.equal(resolved.resumed, true);
      assert.equal(resolved.workflowRun?.status, "success");
    }
    assert.equal(feishuCalls, 0, "标记外部完成后不得重复调用飞书发送");
    assert.equal(notifyCalls, 1, "下游通知节点应续跑执行一次");
    assert.equal(WorkflowCheckpointRepository.find(runId)?.status, "completed");
  } finally {
    dispose();
    closeDatabase();
  }
});

test("启动期工作流崩溃恢复：非副作用步骤释放僵尸租约并可立即断点续跑，并行副作用崩溃全部对账后才续跑", async () => {
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  let feishuCalls = 0;
  let notifyCalls = 0;
  const dispose = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true }),
    sendIntegrationMessage: async () => {
      feishuCalls += 1;
      return { integrationId: "int-1", targetId: "webhook", messageLength: 4, messageHash: "h2" };
    },
    notify: () => {
      notifyCalls += 1;
    },
    changed: () => undefined,
  });

  try {
    const folder = createFolder({
      name: "非副作用与并行崩溃舱",
      category: "ops",
      priority: "medium",
      deadline: null,
      agentEnabled: true,
    });

    // 场景 1：非副作用步骤 write_timeline 崩溃 -> 释放租约、重置 pending、可立即 resumeWorkflowRun
    const simpleGraph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        { id: "log_step", type: "write_timeline", label: "写时间线", x: 200, y: 0, config: { folderId: folder.id, message: "recovered-log" } },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "log_step", targetPort: "input" },
      ],
    };
    const wf1 = insertWorkflowWithGraph("wf-crash-non-se", "非副作用崩溃", simpleGraph, folder.id);
    const now = Date.now();
    const runId1 = "wfr-crashed-non-se";
    WorkflowRunRepository.insert({
      id: runId1,
      workflowId: wf1.id,
      status: "running",
      triggerType: "manual",
      folderId: folder.id,
      message: "工作流正在执行",
      startedAt: now,
      finishedAt: now,
      planVersion: 1,
      resumedFromRunId: null,
      forkFromStepId: null,
    });
    WorkflowStepRunRepository.initialize(runId1, ["log_step"]);
    WorkflowStepRunRepository.markRunning(runId1, "log_step", "hash-log");
    WorkflowCheckpointRepository.create({
      runId: runId1,
      workflowId: wf1.id,
      planVersion: 1,
      event: { type: "manual", folderId: folder.id, timestamp: now },
      context: { version: 1, data: { trigger: { type: "manual", folderId: folder.id } } },
      nextStepId: "log_step",
      status: "running",
      leaseOwner: "workflow-dead-pid-1",
      leaseExpiresAt: now + 60_000,
      updatedAt: now,
      stateJson: JSON.stringify({
        readyQueue: ["log_step"],
        edgeStates: { e1: "active" },
        stepOutputs: { trigger: { version: 1, data: { trigger: { type: "manual", folderId: folder.id } } } },
      }),
      leaseEpoch: 1,
    });

    // 场景 2：并行两个外部副作用步骤同时 running 时崩溃 -> 建两张 T3 单，全部分辨后才续跑下游
    const parallelGraph: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "触发", x: 0, y: 0, config: {} },
        { id: "branch_fs", type: "send_feishu_message", label: "分支飞书", x: 200, y: -60, config: {} },
        { id: "branch_nt", type: "notify", label: "分支通知", x: 200, y: 60, config: { message: "b2" } },
        { id: "join_1", type: "join", label: "汇合", x: 400, y: 0, config: { join: { mode: "all", onBranchError: "fail_fast" } } },
        { id: "final_nt", type: "notify", label: "终态通知", x: 600, y: 0, config: { message: "final" } },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "branch_fs", targetPort: "input" },
        { id: "e2", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "branch_nt", targetPort: "input" },
        { id: "e3", sourceNodeId: "branch_fs", sourcePort: "output", targetNodeId: "join_1", targetPort: "input" },
        { id: "e4", sourceNodeId: "branch_nt", sourcePort: "output", targetNodeId: "join_1", targetPort: "input" },
        { id: "e5", sourceNodeId: "join_1", sourcePort: "output", targetNodeId: "final_nt", targetPort: "input" },
      ],
    };
    const wf2 = insertWorkflowWithGraph("wf-crash-parallel-se", "并行副作用崩溃", parallelGraph, folder.id);
    const runId2 = "wfr-crashed-parallel-se";
    WorkflowRunRepository.insert({
      id: runId2,
      workflowId: wf2.id,
      status: "running",
      triggerType: "manual",
      folderId: folder.id,
      message: "工作流正在执行",
      startedAt: now,
      finishedAt: now,
      planVersion: 1,
      resumedFromRunId: null,
      forkFromStepId: null,
    });
    WorkflowStepRunRepository.initialize(runId2, ["branch_fs", "branch_nt", "join_1", "final_nt"]);
    WorkflowStepRunRepository.markRunning(runId2, "branch_fs", "h-fs");
    WorkflowStepRunRepository.markRunning(runId2, "branch_nt", "h-nt");
    WorkflowCheckpointRepository.create({
      runId: runId2,
      workflowId: wf2.id,
      planVersion: 1,
      event: { type: "manual", folderId: folder.id, timestamp: now },
      context: { version: 1, data: { trigger: { type: "manual", folderId: folder.id } } },
      nextStepId: "branch_fs",
      status: "running",
      leaseOwner: "workflow-dead-pid-2",
      leaseExpiresAt: now + 60_000,
      updatedAt: now,
      stateJson: JSON.stringify({
        readyQueue: ["branch_fs", "branch_nt"],
        edgeStates: { e1: "active", e2: "active", e3: "pending", e4: "pending", e5: "pending" },
        stepOutputs: { trigger: { version: 1, data: { trigger: { type: "manual", folderId: folder.id } } } },
      }),
      leaseEpoch: 1,
    });

    assert.equal(recoverInterruptedWorkflowRuns(), 2);

    // 验证场景 1 立即续跑成功
    assert.equal(WorkflowRunRepository.findById(runId1)?.status, "interrupted");
    assert.equal(WorkflowStepRunRepository.find(runId1, "log_step")?.status, "pending");
    const resumed1 = await resumeWorkflowRun(runId1);
    assert.equal(resumed1.status, "success");

    // 验证场景 2 建了两张 T3 审批单，且第一张处理后不提前完成
    const pending2 = ApprovalRepository.listPending().filter((a) => a.runId === runId2);
    assert.equal(pending2.length, 2);

    const first = await resolveWorkflowApproval(pending2[0].id, { action: "mark_externally_completed" });
    assert.equal(first.ok, true);
    if (first.ok) {
      assert.equal(first.resumed, false, "仍有另一张待核对审批单时不得提前续跑");
    }
    assert.equal(WorkflowCheckpointRepository.find(runId2)?.status, "needs_review");
    assert.equal(notifyCalls, 0);

    const second = await resolveWorkflowApproval(pending2[1].id, { action: "mark_externally_completed" });
    assert.equal(second.ok, true);
    if (second.ok) {
      assert.equal(second.resumed, true);
      assert.equal(second.workflowRun?.status, "success");
    }
    assert.equal(feishuCalls, 0);
    assert.equal(notifyCalls, 1, "两张审批均核实完成后应续跑执行 final_nt 一次");
  } finally {
    dispose();
    closeDatabase();
  }
});
