import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { IpcMainInvokeEvent } from "electron";
import { initDatabase, closeDatabase } from "../src/core/db/client";
import { migrateDatabase } from "../src/core/db/migrate";
import { DEFAULT_CONFIG, type AppConfig, type ModelProfile } from "../src/core/config";
import {
  AgentRunRepository,
  AgentRunStepRepository,
  ApprovalRepository,
  FolderRepository,
  UsageLedgerRepository,
} from "../src/core/repositories";
import { WorkflowStepRunRepository } from "../src/core/repositories/workflowRepository";
import { createWorkflow, updateWorkflow } from "../src/core/services/workflowService";
import {
  createWorkflowModelRuntime,
  registerWorkflowRuntime,
  runWorkflow,
} from "../src/core/workflow";
import { forkAgentRun, runAgentLoop } from "../src/core/agent";
import { ModelRouter } from "../src/core/models";
import { McpClientManager } from "../src/core/mcp/McpClientManager";
import { ToolRegistry, type ToolProvider } from "../src/core/tools/ToolRegistry";
import { createRuntimeBridge, type IpcMainLike } from "../src/main/runtimeBridge";
import type {
  AgentRunRecord,
  RouterHealthSnapshot,
  StreamEvent,
  TaskFolder,
  UpsertWorkflowInput,
  UsageSummary,
  WorkflowGraph,
  WorkflowRun,
  WorkflowRunDetail,
} from "../src/shared/types";
import type { ChatMessage, ChatResult } from "../src/core/config/deepseekClient";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFolder(id: string): TaskFolder {
  return {
    id,
    name: `Phase2 Integration Folder (${id})`,
    category: "工程",
    priority: "high",
    status: "active",
    deadline: null,
    progress: 20,
    coverColor: "#6366f1",
    todos: [],
    materials: [],
    agentConfig: {
      enabled: true,
      strategy: "follow_up",
      permissions: {
        read: true,
        write: true,
        notify: true,
        create_subtask: true,
      },
      lastAction: null,
    },
    timeline: [],
    createdAt: Date.now(),
  };
}

function makeTestProfiles(): { primary: ModelProfile; override: ModelProfile } {
  const primary: ModelProfile = {
    id: "prof-primary",
    name: "Primary Balanced",
    provider: "deepseek",
    apiKey: "sk-primary-test",
    apiKeyConfigured: true,
    baseUrl: "https://example.invalid/v1",
    model: "deepseek-chat",
    capabilities: ["text"],
    tier: "balanced",
    pricing: { inputPer1MUsd: 1.0, outputPer1MUsd: 2.0 },
  };
  const override: ModelProfile = {
    id: "prof-reasoning",
    name: "Reasoning Override",
    provider: "openai_compatible",
    apiKey: "sk-reasoning-test",
    apiKeyConfigured: true,
    baseUrl: "https://example.invalid/v1",
    model: "deepseek-reasoner",
    capabilities: ["text"],
    tier: "reasoning",
    pricing: { inputPer1MUsd: 2.0, outputPer1MUsd: 4.0 },
  };
  return { primary, override };
}

function makeDagV2WorkflowInput(folderId: string): UpsertWorkflowInput {
  const graph: WorkflowGraph = {
    schemaVersion: 2,
    nodes: [
      { id: "trigger", type: "trigger", label: "手动触发", x: 40, y: 120, config: { folderId } },
      {
        id: "r1",
        type: "router",
        label: "分支路由",
        x: 260,
        y: 120,
        config: {
          router: {
            mode: "expression",
            defaultPort: "b",
            rules: [{ port: "a", field: "trigger.type", op: "eq", value: "manual" }],
          },
        },
      },
      {
        id: "gate1",
        type: "approval_gate",
        label: "人工审批门",
        x: 500,
        y: 60,
        config: {
          approvalGate: {
            title: "请确认继续执行",
            previewTemplate: "Phase 2 统一审批测试",
            riskTier: "T2",
          },
        },
      },
      {
        id: "b1",
        type: "write_timeline",
        label: "备用分支",
        x: 500,
        y: 220,
        config: { folderId, message: "fallback branch" },
      },
      {
        id: "j1",
        type: "join",
        label: "汇合",
        x: 740,
        y: 120,
        config: { join: { mode: "all", onBranchError: "fail_fast" } },
      },
      {
        id: "n1",
        type: "write_timeline",
        label: "记录结论",
        x: 960,
        y: 120,
        config: { folderId, message: "DAG v2 完成" },
      },
    ],
    edges: [
      { id: "e-t-r", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "r1", targetPort: "input" },
      { id: "e-r-g", sourceNodeId: "r1", sourcePort: "a", targetNodeId: "gate1", targetPort: "input" },
      { id: "e-r-b", sourceNodeId: "r1", sourcePort: "b", targetNodeId: "b1", targetPort: "input" },
      { id: "e-g-j", sourceNodeId: "gate1", sourcePort: "output", targetNodeId: "j1", targetPort: "input" },
      { id: "e-b-j", sourceNodeId: "b1", sourcePort: "output", targetNodeId: "j1", targetPort: "input" },
      { id: "e-j-n", sourceNodeId: "j1", sourcePort: "output", targetNodeId: "n1", targetPort: "input" },
    ],
  };

  return {
    name: "Phase 2 DAG v2 Approval Flow",
    enabled: true,
    trigger: { type: "manual", folderId, label: "手动触发" },
    conditions: [],
    actions: [
      { id: "r1", type: "router", label: "分支路由", config: graph.nodes[1].config },
      { id: "gate1", type: "approval_gate", label: "人工审批门", config: graph.nodes[2].config },
      { id: "b1", type: "write_timeline", label: "备用分支", config: graph.nodes[3].config },
      { id: "j1", type: "join", label: "汇合", config: graph.nodes[4].config },
      { id: "n1", type: "write_timeline", label: "记录结论", config: graph.nodes[5].config },
    ],
    layout: [
      { id: "trigger", kind: "trigger", refId: "trigger", x: 40, y: 120 },
      { id: "r1", kind: "action", refId: "r1", x: 260, y: 120 },
      { id: "gate1", kind: "action", refId: "gate1", x: 500, y: 60 },
      { id: "b1", kind: "action", refId: "b1", x: 500, y: 220 },
      { id: "j1", kind: "action", refId: "j1", x: 740, y: 120 },
      { id: "n1", kind: "action", refId: "n1", x: 960, y: 120 },
    ],
    graph,
  };
}

test("workflowService accepts DAG v2 workflows, preserves v1 linear workflows, and rejects cycles", () => {
  const tmpDir = makeTempDir("mc-p2-wf-svc-");
  initDatabase({ dbPath: path.join(tmpDir, "mission.db") });
  migrateDatabase();

  try {
    FolderRepository.insert(makeFolder("folder-wf-1"));

    // 1. Create and update DAG v2 workflow
    const dagInput = makeDagV2WorkflowInput("folder-wf-1");
    const createdDag = createWorkflow(dagInput);
    assert.equal(createdDag.graph.schemaVersion, 2);
    assert.equal(createdDag.graph.nodes.length, 6);

    const updatedDag = updateWorkflow(createdDag.id, {
      ...dagInput,
      name: "Phase 2 DAG v2 Updated",
    });
    assert.equal(updatedDag.version, 2);
    assert.equal(updatedDag.graph.schemaVersion, 2);

    // 2. Reject cyclic v2 DAG
    const cyclicInput = makeDagV2WorkflowInput("folder-wf-1");
    cyclicInput.graph = {
      ...cyclicInput.graph!,
      edges: [
        ...cyclicInput.graph!.edges,
        { id: "e-cycle", sourceNodeId: "n1", sourcePort: "output", targetNodeId: "r1", targetPort: "input" },
      ],
    };
    assert.throws(() => createWorkflow(cyclicInput), /循环|环路/);

    // 3. v1 linear workflow remains 100% valid
    const v1Input: UpsertWorkflowInput = {
      name: "Classic Linear v1",
      enabled: true,
      trigger: { type: "manual", folderId: "folder-wf-1", label: "手动触发" },
      conditions: [],
      actions: [
        { id: "a1", type: "write_timeline", label: "写时间线", config: { folderId: "folder-wf-1", message: "v1 ok" } },
      ],
      layout: [
        { id: "trigger", kind: "trigger", refId: "trigger", x: 32, y: 56 },
        { id: "a1", kind: "action", refId: "a1", x: 280, y: 56 },
      ],
    };
    const createdV1 = createWorkflow(v1Input);
    assert.equal(createdV1.graph.schemaVersion, 1);
  } finally {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runtimeBridge wires all 6 Phase 2 IPC channels, lazy ModelRouter config, and unified workflow_run HITL dispatch", async () => {
  const tmpDir = makeTempDir("mc-p2-bridge-");
  const artifactRoot = path.join(tmpDir, "artifacts");
  fs.mkdirSync(artifactRoot, { recursive: true });
  initDatabase({ dbPath: path.join(tmpDir, "mission.db") });
  migrateDatabase();

  const { primary, override } = makeTestProfiles();
  let liveConfig: AppConfig = {
    ...DEFAULT_CONFIG,
    models: {
      defaultPlannerProfileId: primary.id,
      profiles: [primary],
    },
    budget: {
      dailyUsdCap: 5,
      perRunUsdCap: 1,
      perRunTokenCap: 50_000,
      onExceed: "abort",
    },
  };

  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const mockIpcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
  };
  const fakeEvent = {} as IpcMainInvokeEvent;
  const router = new ModelRouter();
  const bridge = createRuntimeBridge({
    ipcMain: mockIpcMain,
    getConfig: () => liveConfig,
    getUserDataDir: () => tmpDir,
    getArtifactRoot: () => artifactRoot,
    sendToMainWindow: () => {},
    mcpManager: new McpClientManager(),
    modelRouter: router,
  });

  const disposeWf = registerWorkflowRuntime({
    runAgent: async () => ({ ok: true, summary: "ok" }),
    notify: () => {},
    changed: () => {},
    emitRuntimeEvent: (ev) => bridge.emitRuntimeEvent(ev),
  });

  try {
    const phase2Channels = [
      "workflow:getRunDetail",
      "workflow:forkRun",
      "agent:forkRun",
      "router:getUsageSummary",
      "router:getHealth",
      "router:resetCircuitBreaker",
    ];
    for (const ch of phase2Channels) {
      assert.ok(handlers.has(ch), `Missing Phase 2 IPC handler: ${ch}`);
    }

    // 1. Lazy config lookup in ModelRouter (Settings changes take effect immediately without restart)
    const healthBefore = (await handlers.get("router:getHealth")!(fakeEvent)) as RouterHealthSnapshot;
    assert.equal(healthBefore.profiles.length, 1);
    assert.equal(healthBefore.dailyUsdCap, 5);

    liveConfig = {
      ...liveConfig,
      models: { defaultPlannerProfileId: primary.id, profiles: [primary, override] },
      budget: { ...liveConfig.budget!, dailyUsdCap: 12.5 },
    };
    const healthAfter = (await handlers.get("router:getHealth")!(fakeEvent)) as RouterHealthSnapshot;
    assert.equal(healthAfter.profiles.length, 2);
    assert.equal(healthAfter.dailyUsdCap, 12.5);

    // 2. router:getUsageSummary & router:resetCircuitBreaker
    UsageLedgerRepository.insert({
      id: "ul-bridge-1",
      runId: "run-u1",
      runKind: "agent",
      stepId: "s1",
      folderId: "folder-p2",
      modelProfileId: primary.id,
      modelResolved: primary.model,
      fallbackFromProfileId: null,
      ttftMs: 42,
      latencyMs: 120,
      promptTokens: 500,
      completionTokens: 250,
      cachedTokens: 0,
      costUsd: 0.001,
      status: "ok",
      errorCode: null,
      createdAt: Date.now(),
    });
    const summary = (await handlers.get("router:getUsageSummary")!(fakeEvent, 7)) as UsageSummary;
    assert.equal(summary.totalCalls, 1);
    assert.equal(summary.totalTokens, 750);

    const resetSnap = (await handlers.get("router:resetCircuitBreaker")!(
      fakeEvent,
      primary.id,
    )) as RouterHealthSnapshot;
    assert.equal(resetSnap.profiles[0].state, "closed");

    // 3. DAG v2 approval_gate -> unified approval:resolve dispatches to resolveWorkflowApproval
    FolderRepository.insert(makeFolder("folder-p2"));
    const wf = createWorkflow(makeDagV2WorkflowInput("folder-p2"));
    const pausedRun = await runWorkflow(wf.id, {
      type: "manual",
      folderId: "folder-p2",
      timestamp: Date.now(),
    });
    assert.equal(pausedRun.status, "interrupted");

    const pendingApprovals = ApprovalRepository.listPending();
    assert.equal(pendingApprovals.length, 1);
    assert.equal(pendingApprovals[0].sourceType, "workflow_run");

    const resolveResult = (await handlers.get("approval:resolve")!(
      fakeEvent,
      pendingApprovals[0].id,
      { action: "approve", decisionNote: "LGTM from unified bridge" },
    )) as { ok: boolean; workflowRun?: WorkflowRun };
    assert.equal(resolveResult.ok, true);
    assert.equal(resolveResult.workflowRun?.status, "success");

    // 4. workflow:getRunDetail & workflow:forkRun
    const detail = (await handlers.get("workflow:getRunDetail")!(
      fakeEvent,
      pausedRun.id,
    )) as WorkflowRunDetail | null;
    assert.ok(detail);
    assert.equal(detail.run.id, pausedRun.id);
    assert.ok(detail.steps.length >= 4);

    const forkedWfRun = (await handlers.get("workflow:forkRun")!(fakeEvent, {
      sourceRunId: pausedRun.id,
      fromStepId: "n1",
      dryRunSideEffects: true,
    })) as WorkflowRun;
    assert.equal(forkedWfRun.resumedFromRunId, pausedRun.id);
    assert.equal(forkedWfRun.forkFromStepId, "n1");
    assert.equal(forkedWfRun.status, "success");

    // 5. agent:forkRun (valid + error caught cleanly into { ok: false, error })
    const { run: srcAgentRun } = AgentRunRepository.enqueue({
      folderId: "folder-p2",
      source: "manual",
      lockKey: "folder:folder-p2",
      model: primary.model,
    });
    AgentRunStepRepository.insert({
      runId: srcAgentRun.id,
      stepIndex: 0,
      subIndex: 0,
      stepType: "llm_turn",
      status: "succeeded",
      model: primary.model,
      outputJson: JSON.stringify({ content: "initial", toolCalls: [], finishReason: "stop" }),
      promptTokens: 100,
      completionTokens: 50,
    });

    const forkOk = (await handlers.get("agent:forkRun")!(fakeEvent, {
      sourceRunId: srcAgentRun.id,
      fromStepIndex: 1,
      overrideMessage: "Try a shorter summary",
      modelProfileOverride: override.id,
      dryRunSideEffects: true,
    })) as { ok: boolean; run?: AgentRunRecord; error?: string };
    assert.equal(forkOk.ok, true);
    assert.equal(forkOk.run?.parentRunId, srcAgentRun.id);

    const forkMissing = (await handlers.get("agent:forkRun")!(fakeEvent, {
      sourceRunId: "non-existent-run",
      fromStepIndex: 0,
    })) as { ok: boolean; error?: string };
    assert.equal(forkMissing.ok, false);
    assert.ok(forkMissing.error && forkMissing.error.length > 0);
  } finally {
    disposeWf();
    bridge.dispose();
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgentLoop honors fork checkpoint (overrideMessage, modelProfileOverride, dryRunSideEffects) and routes via ModelRouter", async () => {
  const tmpDir = makeTempDir("mc-p2-loop-");
  initDatabase({ dbPath: path.join(tmpDir, "mission.db") });
  migrateDatabase();

  try {
    FolderRepository.insert(makeFolder("folder-loop-1"));
    const { primary, override } = makeTestProfiles();
    const router = new ModelRouter({
      getConfig: () => ({
        ...DEFAULT_CONFIG,
        models: {
          defaultPlannerProfileId: primary.id,
          profiles: [primary, override],
        },
      }),
    });

    // Seed original run with step 0 completed
    const { run: sourceRun } = AgentRunRepository.enqueue({
      folderId: "folder-loop-1",
      source: "manual",
      lockKey: "folder:folder-loop-1",
      model: primary.model,
    });
    AgentRunStepRepository.insert({
      runId: sourceRun.id,
      stepIndex: 0,
      subIndex: 0,
      stepType: "llm_turn",
      status: "succeeded",
      model: primary.model,
      outputJson: JSON.stringify({ content: "Prior turn", toolCalls: [], finishReason: "stop" }),
      promptTokens: 200,
      completionTokens: 80,
    });

    // Fork at stepIndex 1 with overrideMessage + modelProfileOverride + dryRunSideEffects
    const forkedRun = forkAgentRun({
      sourceRunId: sourceRun.id,
      fromStepIndex: 1,
      overrideMessage: "Override: send report via external tool",
      modelProfileOverride: override.id,
      dryRunSideEffects: true,
    });

    let externalToolExecuted = false;
    const t3Provider: ToolProvider = {
      kind: "builtin",
      listTools: async () => [
        {
          name: "ext__send_alert",
          description: "Simulated T3 external alert",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          providerKind: "builtin",
          riskTier: "T3",
        },
      ],
      executeTool: async () => {
        externalToolExecuted = true;
        return { ok: true, output: { sent: true }, outputText: '{"sent":true}' };
      },
    };
    const registry = new ToolRegistry([t3Provider]);

    const seenModels: string[] = [];
    const seenMessages: ChatMessage[][] = [];
    let turn = 0;

    const scriptedStream = async function* (
      cfg: { model: string },
      messages: ChatMessage[],
    ): AsyncGenerator<StreamEvent, ChatResult, void> {
      seenModels.push(cfg.model);
      seenMessages.push(messages.map((m) => ({ ...m })));
      turn += 1;
      if (turn === 1) {
        const toolCalls = [
          {
            id: "tc-t3-1",
            type: "function" as const,
            function: { name: "ext__send_alert", arguments: JSON.stringify({ text: "hello" }) },
          },
        ];
        const usage = { promptTokens: 500, completionTokens: 100, totalTokens: 600 };
        yield { type: "usage", usage };
        yield { type: "done", finishReason: "tool_calls", model: cfg.model, content: "", toolCalls, usage };
        return { content: "", model: cfg.model, usage, toolCalls, finishReason: "tool_calls" };
      }
      const usage = { promptTokens: 600, completionTokens: 150, totalTokens: 750 };
      yield { type: "token_delta", delta: "DryRun verified!" };
      yield { type: "usage", usage };
      yield { type: "done", finishReason: "stop", model: cfg.model, content: "DryRun verified!", toolCalls: [], usage };
      return { content: "DryRun verified!", model: cfg.model, usage, toolCalls: [], finishReason: "stop" };
    };

    const outcome = await runAgentLoop({
      runId: forkedRun.id,
      folderId: "folder-loop-1",
      config: { apiKey: primary.apiKey, baseUrl: primary.baseUrl, model: primary.model },
      systemPrompt: "sys",
      userMessage: "orig user",
      toolRegistry: registry,
      modelRouter: router,
      streamLlm: scriptedStream,
    });

    assert.equal(outcome.status, "succeeded");
    assert.equal(outcome.content, "DryRun verified!");
    // T3 tool was NOT executed and no approval was created under dryRunSideEffects
    assert.equal(externalToolExecuted, false);
    assert.equal(ApprovalRepository.listPending().length, 0);
    // modelProfileOverride selected `prof-reasoning` -> `deepseek-reasoner`
    assert.deepEqual(seenModels, ["deepseek-reasoner", "deepseek-reasoner"]);
    // overrideMessage was injected into conversation
    assert.ok(
      seenMessages[0].some(
        (m) => m.role === "user" && m.content === "Override: send report via external tool",
      ),
    );
    // Usage ledger recorded both turns with real pricing from override profile
    const ledgerRows = UsageLedgerRepository.listByRun(forkedRun.id);
    assert.equal(ledgerRows.length, 2);
    assert.equal(ledgerRows[0].modelProfileId, override.id);
    assert.ok(ledgerRows[0].costUsd > 0);
  } finally {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("modelNodeRuntime routes workflow agent nodes through ModelRouter and persists real costUsd into workflow_step_runs", async () => {
  const tmpDir = makeTempDir("mc-p2-wf-cost-");
  initDatabase({ dbPath: path.join(tmpDir, "mission.db") });
  migrateDatabase();

  const { primary } = makeTestProfiles();
  const router = new ModelRouter({
    getConfig: () => ({
      ...DEFAULT_CONFIG,
      models: { defaultPlannerProfileId: primary.id, profiles: [primary] },
    }),
  });

  // Patch router.routeChat so we don't hit network while exercising the full router path + cost calculation
  const origRouteChat = router.routeChat.bind(router);
  const stubbedRouter = {
    routeChat: (
      request: Parameters<typeof origRouteChat>[0],
      messages: Parameters<typeof origRouteChat>[1],
      chatOptions?: Parameters<typeof origRouteChat>[2],
    ) =>
      origRouteChat(request, messages, chatOptions, async (profile) => ({
        content: "Workflow agent analysis complete",
        model: profile.model,
        usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
        latencyMs: 35,
      })),
  };

  const wfModelRuntime = createWorkflowModelRuntime({
    resolveProfile: (id) => (id === primary.id ? primary : null),
    modelConcurrency: 2,
    stateRoot: path.join(tmpDir, "wf-state"),
    artifactRoot: path.join(tmpDir, "wf-artifacts"),
    modelRouter: stubbedRouter,
  });

  const dispose = registerWorkflowRuntime({
    ...wfModelRuntime,
    runAgent: async () => ({ ok: true, summary: "ok" }),
    notify: () => {},
    changed: () => {},
  });

  try {
    FolderRepository.insert(makeFolder("folder-wf-cost"));
    const wf = createWorkflow({
      name: "Agent Node Cost Workflow",
      enabled: true,
      trigger: { type: "manual", folderId: "folder-wf-cost", label: "手动触发" },
      conditions: [],
      actions: [
        {
          id: "agent-node-1",
          type: "agent",
          label: "分析节点",
          config: {
            folderId: "folder-wf-cost",
            agent: {
              role: "Analyst",
              prompt: "Summarize input",
              modelProfileId: primary.id,
              inputSource: "previous",
              outputFormat: "text",
            },
          },
        },
      ],
      layout: [
        { id: "trigger", kind: "trigger", refId: "trigger", x: 32, y: 56 },
        { id: "agent-node-1", kind: "action", refId: "agent-node-1", x: 280, y: 56 },
      ],
    });

    const run = await runWorkflow(wf.id, {
      type: "manual",
      folderId: "folder-wf-cost",
      timestamp: Date.now(),
    });
    assert.equal(run.status, "success");

    const steps = WorkflowStepRunRepository.list(run.id);
    const agentStep = steps.find((s) => s.stepId === "agent-node-1");
    assert.ok(agentStep);
    // 1000 * $1/1M + 500 * $2/1M = $0.002
    assert.ok(Math.abs(agentStep.costUsd - 0.002) < 1e-9, `Expected costUsd 0.002, got ${agentStep.costUsd}`);

    const ledgerRows = UsageLedgerRepository.listByRun(run.id);
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0].runKind, "workflow");
    assert.ok(Math.abs(ledgerRows[0].costUsd - 0.002) < 1e-9);
  } finally {
    dispose();
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
