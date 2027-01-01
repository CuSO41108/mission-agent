import { createHash } from "node:crypto";
import { getDb } from "../db/client";
import { AgentRunRepository } from "../repositories/agentRunRepository";
import { AgentConfigRepository } from "../repositories/agentConfigRepository";
import { ApprovalRepository, computeFolderStateEtag } from "../repositories/approvalRepository";
import { FolderRepository } from "../repositories/folderRepository";
import { TimelineRepository } from "../repositories/timelineRepository";
import { TodoRepository } from "../repositories/todoRepository";
import {
  FencingLeaseLostError,
  WorkflowCheckpointRepository,
  WorkflowRepository,
  WorkflowRunRepository,
  WorkflowStepRunRepository,
  WorkflowVersionRepository,
  type AtomicStepUpdate,
  type WorkflowDagEdgeState,
  type WorkflowDagSchedulerState,
} from "../repositories/workflowRepository";
import { createTodo, setFolderStatus } from "../services/mutationService";
import type {
  ApprovalDecision,
  ApprovalRequestRecord,
  ApprovalResolveResult,
  FolderStatus,
  ForkWorkflowRunInput,
  RuntimeEvent,
  WorkflowCondition,
  WorkflowDataEnvelope,
  WorkflowGraph,
  WorkflowGraphNode,
  WorkflowRouterRule,
  WorkflowRule,
  WorkflowRun,
  WorkflowStepRunRecord,
  WorkflowStepStatus,
} from "../../shared/types";
import {
  computeNodeConfigHash,
  computeUpstreamSubgraph,
  validateWorkflowGraph,
  workflowGraph,
  type WorkflowGraphValidation,
} from "./graph";
import { UncertainIntegrationStateError } from "../integrations/feishuConnector";
import type { ToolRegistry } from "../tools/ToolRegistry";
import {
  onWorkflowEvent,
  withWorkflowTrace,
  type WorkflowEvent,
  type WorkflowTrace,
} from "./events";

export interface WorkflowRuntime {
  runAgent: (folderId: string, childRunId: string) => Promise<{ ok: boolean; pausedForApproval?: boolean; summary?: string; error?: string }>;
  runAgentNode?: (request: {
    /** 纯 Prompt / 上一节点输入模式不要求绑定任务舱。 */
    folderId: string | null;
    node: WorkflowGraphNode;
    input: WorkflowDataEnvelope;
    runId: string;
    stepId: string;
    idempotencyKey: string;
  }) => Promise<{
    ok: boolean;
    output?: WorkflowDataEnvelope;
    outputRef?: string | null;
    summary?: string;
    error?: string;
    costUsd?: number;
    latencyMs?: number;
  }>;
  saveArtifact?: (request: {
    folderId: string;
    node: WorkflowGraphNode;
    input: WorkflowDataEnvelope;
    runId: string;
    stepId: string;
    idempotencyKey: string;
  }) => Promise<{ output: WorkflowDataEnvelope; outputRef?: string | null }>;
  sendIntegrationMessage?: (request: {
    node: WorkflowGraphNode;
    input: WorkflowDataEnvelope;
    runId: string;
    stepId: string;
    idempotencyKey: string;
  }) => Promise<{ integrationId: string; targetId: string; messageLength: number; messageHash: string }>;
  callMcpTool?: (request: {
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
    folderId: string | null;
    node: WorkflowGraphNode;
    input: WorkflowDataEnvelope;
    runId: string;
    stepId: string;
    idempotencyKey: string;
  }) => Promise<{ ok: boolean; output?: unknown; error?: string; latencyMs?: number }>;
  /** 统一工具注册表：若提供，DAG mcp_tool 节点将复用与 AgentLoop 一致的 Schema 校验、T0–T3 风险审批与溢出落盘策略。 */
  toolRegistry?: ToolRegistry;
  stateRoot?: string;
  emitRuntimeEvent?: (event: RuntimeEvent) => void;
  notify: (payload: { title: string; body: string; folderId: string | null }) => void;
  changed: (folderIds: string[]) => void;
}

const MAX_PARALLEL_STEPS = 3;
const WORKFLOW_LEASE_TTL_MS = 60_000;
const WORKFLOW_LEASE_HEARTBEAT_MS = 20_000;

let runtime: WorkflowRuntime | null = null;
let unsubscribe: (() => void) | null = null;

export function registerWorkflowRuntime(nextRuntime: WorkflowRuntime): () => void {
  runtime = nextRuntime;
  unsubscribe?.();
  unsubscribe = onWorkflowEvent(async (event, trace) => dispatchWorkflowEvent(event, trace));
  return () => {
    unsubscribe?.();
    unsubscribe = null;
    runtime = null;
  };
}

function emitRuntimeEventSafe(event: RuntimeEvent): void {
  try {
    runtime?.emitRuntimeEvent?.(event);
  } catch {
    // 事件监听异常不得中断核心运行
  }
}

function eventValue(condition: WorkflowCondition, event: WorkflowEvent): string | number | null {
  const folder = event.folderId ? FolderRepository.findById(event.folderId) : null;
  const todo = event.todoId ? TodoRepository.findById(event.todoId) : null;
  switch (condition.field) {
    case "folder_id": return event.folderId;
    case "folder_priority": return folder?.priority ?? null;
    case "folder_status": return event.status ?? folder?.status ?? null;
    case "assignee": return event.assignee ?? todo?.assignee ?? null;
    case "keyword": return event.text ?? todo?.title ?? "";
    case "deadline": return folder?.deadline ?? null;
  }
}

function conditionMatches(condition: WorkflowCondition, event: WorkflowEvent): boolean {
  const actual = eventValue(condition, event);
  if (actual === null) return false;
  switch (condition.op) {
    case "eq": return String(actual) === condition.value;
    case "neq": return String(actual) !== condition.value;
    case "contains": return String(actual).toLocaleLowerCase().includes(condition.value.toLocaleLowerCase());
    case "before": return Number(actual) < Number(condition.value);
    case "after": return Number(actual) > Number(condition.value);
  }
}

function triggerMatches(workflow: WorkflowRule, event: WorkflowEvent): boolean {
  if (!workflow.enabled || workflow.trigger.type !== event.type) return false;
  if (workflow.trigger.folderId && workflow.trigger.folderId !== event.folderId) return false;
  return workflow.conditions.every((condition) => conditionMatches(condition, event));
}

function resolveFolderId(workflow: WorkflowRule, node: WorkflowGraphNode, event: WorkflowEvent): string | null {
  const folderId = node.config.folderId || event.folderId || workflow.trigger.folderId;
  if (!folderId) return null;
  if (!FolderRepository.findById(folderId)) throw new Error("工作流动作引用的任务舱不存在");
  return folderId;
}

function resolveApprovalTargetFolderId(params: {
  node?: WorkflowGraphNode | null;
  eventFolderId?: string | null;
  runFolderId?: string | null;
  triggerFolderId?: string | null;
}): string | null {
  return (
    params.node?.config.folderId ||
    params.eventFolderId ||
    params.runFolderId ||
    params.triggerFolderId ||
    null
  );
}

function requireFolderId(folderId: string | null, node: WorkflowGraphNode): string {
  if (!folderId) throw new Error(`节点“${node.label}”需要选择或继承一个有效任务舱`);
  return folderId;
}

function appendStepResult(input: WorkflowDataEnvelope, node: WorkflowGraphNode, result: unknown): WorkflowDataEnvelope {
  return {
    ...input,
    data: result,
    meta: { ...input.meta, lastStepId: node.id, lastStepLabel: node.label },
  };
}

function envelopeHash(envelope: WorkflowDataEnvelope): string {
  return createHash("sha256").update(JSON.stringify(envelope)).digest("hex");
}

function initialEnvelope(workflow: WorkflowRule, event: WorkflowEvent): WorkflowDataEnvelope {
  return {
    version: 1,
    data: { trigger: event },
    meta: { workflowId: workflow.id, workflowVersion: workflow.version },
  };
}

function uncertainStepRequiresReview(node: WorkflowGraphNode): boolean {
  return (
    node.type === "notify" ||
    node.type === "run_agent" ||
    node.type === "send_feishu_message" ||
    node.type === "mcp_tool"
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readDotPath(root: unknown, dotPath: string): unknown {
  const segments = dotPath
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean);
  let cursor: unknown = root;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function resolveRouterFieldValue(field: string, input: WorkflowDataEnvelope, event: WorkflowEvent): unknown {
  const trimmed = field.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("trigger.")) {
    const subPath = trimmed.slice("trigger.".length);
    const fromDataTrigger = isPlainRecord(input.data) ? readDotPath(input.data.trigger, subPath) : undefined;
    return fromDataTrigger !== undefined ? fromDataTrigger : readDotPath(event, subPath);
  }
  if (trimmed.startsWith("data.")) {
    return readDotPath(input.data, trimmed.slice("data.".length));
  }
  const direct = readDotPath(input.data, trimmed);
  if (direct !== undefined) return direct;
  if (isPlainRecord(input.data) && "trigger" in input.data) {
    const nestedTrigger = readDotPath(input.data.trigger, trimmed);
    if (nestedTrigger !== undefined) return nestedTrigger;
  }
  return readDotPath(event, trimmed);
}

function evaluateRouterRule(rule: WorkflowRouterRule, input: WorkflowDataEnvelope, event: WorkflowEvent): boolean {
  const actual = resolveRouterFieldValue(rule.field, input, event);
  switch (rule.op) {
    case "exists":
      return actual !== undefined && actual !== null && actual !== "";
    case "eq":
      return actual !== undefined && actual !== null && String(actual) === String(rule.value ?? "");
    case "neq":
      return actual === undefined || actual === null || String(actual) !== String(rule.value ?? "");
    case "contains":
      return (
        actual !== undefined &&
        actual !== null &&
        String(actual).toLocaleLowerCase().includes(String(rule.value ?? "").toLocaleLowerCase())
      );
    case "gt": {
      if (actual === undefined || actual === null) return false;
      const lhs = Number(actual);
      const rhs = Number(rule.value);
      return Number.isFinite(lhs) && Number.isFinite(rhs) && lhs > rhs;
    }
    case "lt": {
      if (actual === undefined || actual === null) return false;
      const lhs = Number(actual);
      const rhs = Number(rule.value);
      return Number.isFinite(lhs) && Number.isFinite(rhs) && lhs < rhs;
    }
  }
}

function evaluateRouterPorts(
  node: WorkflowGraphNode,
  input: WorkflowDataEnvelope,
  event: WorkflowEvent,
): string[] {
  const routerCfg = node.config.router;
  if (!routerCfg) {
    return ["output"];
  }
  const matchedPorts: string[] = [];
  for (const rule of routerCfg.rules ?? []) {
    if (evaluateRouterRule(rule, input, event) && !matchedPorts.includes(rule.port)) {
      matchedPorts.push(rule.port);
    }
  }
  if (matchedPorts.length === 0 && routerCfg.defaultPort) {
    matchedPorts.push(routerCfg.defaultPort);
  }
  return matchedPorts;
}

function renderTemplateValue(value: unknown, input: WorkflowDataEnvelope, event: WorkflowEvent): unknown {
  if (typeof value === "string") {
    const fullMatch = value.match(/^\{\{\s*([^}]+)\s*\}\}$/);
    if (fullMatch) {
      const expr = fullMatch[1].trim();
      if (expr === "data") return input.data;
      if (expr === "trigger") return event;
      const resolved = resolveRouterFieldValue(expr, input, event);
      return resolved !== undefined ? resolved : value;
    }
    return value.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_all, rawExpr: string) => {
      const expr = rawExpr.trim();
      if (expr === "data") {
        return typeof input.data === "string" ? input.data : JSON.stringify(input.data);
      }
      if (expr === "trigger") {
        return JSON.stringify(event);
      }
      const resolved = resolveRouterFieldValue(expr, input, event);
      if (resolved === undefined || resolved === null) return "";
      return typeof resolved === "string" ? resolved : JSON.stringify(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => renderTemplateValue(item, input, event));
  }
  if (isPlainRecord(value)) {
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      next[key] = renderTemplateValue(item, input, event);
    }
    return next;
  }
  return value;
}

function mergeNodeConfig(
  baseConfig: WorkflowGraphNode["config"],
  overrideConfig: Record<string, unknown>,
): WorkflowGraphNode["config"] {
  const merged: Record<string, unknown> = { ...baseConfig };
  for (const [key, value] of Object.entries(overrideConfig)) {
    if (isPlainRecord(value) && isPlainRecord(merged[key])) {
      merged[key] = { ...(merged[key] as Record<string, unknown>), ...value };
    } else {
      merged[key] = value;
    }
  }
  return merged as WorkflowGraphNode["config"];
}

function cloneGraph(graph: WorkflowGraph): WorkflowGraph {
  return JSON.parse(JSON.stringify(graph)) as WorkflowGraph;
}

function collectDownstreamNodeIds(validated: WorkflowGraphValidation, startNodeId: string): Set<string> {
  const visited = new Set<string>([startNodeId]);
  const queue: string[] = [startNodeId];
  for (let head = 0; head < queue.length; head += 1) {
    const currentId = queue[head];
    for (const edge of validated.outgoingEdges.get(currentId) ?? []) {
      if (!visited.has(edge.targetNodeId)) {
        visited.add(edge.targetNodeId);
        queue.push(edge.targetNodeId);
      }
    }
  }
  return visited;
}

function applyStateOverridesToGraph(
  graph: WorkflowGraph,
  state: WorkflowDagSchedulerState | null,
  fromStepId?: string | null,
): WorkflowGraph {
  if (!state?.overrideNodeConfigs && state?.modelProfileOverride === undefined) {
    return graph;
  }
  const cloned = cloneGraph(graph);
  const validated = validateWorkflowGraph(cloned);
  const downstreamOfFork =
    fromStepId && validated.nodesById.has(fromStepId)
      ? collectDownstreamNodeIds(validated, fromStepId)
      : null;

  for (const node of cloned.nodes) {
    const nodeOverride = state.overrideNodeConfigs?.[node.id];
    if (nodeOverride) {
      node.config = mergeNodeConfig(node.config, nodeOverride);
    }
    if (
      state.modelProfileOverride !== undefined &&
      node.type === "agent" &&
      node.config.agent &&
      (!downstreamOfFork || downstreamOfFork.has(node.id))
    ) {
      node.config = {
        ...node.config,
        agent: {
          ...node.config.agent,
          modelProfileId: state.modelProfileOverride,
        },
      };
    }
  }
  return cloned;
}

interface NodeExecutionResult {
  waitingAgentId?: string;
  message: string;
  output: WorkflowDataEnvelope;
  outputRef?: string | null;
  costUsd?: number;
  selectedPorts?: string[];
}

async function executeNode(
  workflow: WorkflowRule,
  node: WorkflowGraphNode,
  event: WorkflowEvent,
  input: WorkflowDataEnvelope,
  runId: string,
  idempotencyKey: string,
  changedFolderIds: Set<string>,
  dryRunSideEffects: boolean,
  stepAttempts = 0,
  approvedArgsOverride?: Record<string, unknown>,
): Promise<NodeExecutionResult> {
  const folderId = resolveFolderId(workflow, node, event);
  switch (node.type) {
    case "trigger":
      return { message: node.label, output: input };

    case "router": {
      const selectedPorts = evaluateRouterPorts(node, input, event);
      const output: WorkflowDataEnvelope = {
        ...input,
        meta: {
          ...input.meta,
          lastStepId: node.id,
          lastStepLabel: node.label,
          routerNodeId: node.id,
          routedPorts: selectedPorts,
        },
      };
      return {
        message: `条件路由「${node.label}」命中分支：${selectedPorts.join(", ") || "无"}`,
        output,
        selectedPorts,
      };
    }

    case "join": {
      return {
        message: `汇合节点「${node.label}」完成`,
        output: {
          ...input,
          meta: {
            ...input.meta,
            lastStepId: node.id,
            lastStepLabel: node.label,
          },
        },
      };
    }

    case "approval_gate": {
      return {
        message: `审批节点「${node.config.approvalGate?.title || node.label}」已放行`,
        output: {
          ...input,
          meta: {
            ...input.meta,
            lastStepId: node.id,
            lastStepLabel: node.label,
          },
        },
      };
    }

    case "mcp_tool": {
      const mcpCfg = node.config.mcpTool;
      if (!mcpCfg?.serverId || !mcpCfg?.toolName) {
        throw new Error(`MCP 工具节点“${node.label}”缺少 serverId 或 toolName`);
      }
      const renderedArgs =
        approvedArgsOverride ??
        (isPlainRecord(mcpCfg.argsTemplate)
          ? (renderTemplateValue(mcpCfg.argsTemplate, input, event) as Record<string, unknown>)
          : {});
      if (dryRunSideEffects) {
        return {
          message: `[DryRun] 跳过 MCP 工具调用：${mcpCfg.toolName}`,
          output: appendStepResult(input, node, {
            dryRun: true,
            action: "mcp_tool",
            serverId: mcpCfg.serverId,
            toolName: mcpCfg.toolName,
            args: renderedArgs,
          }),
        };
      }
      if (runtime?.toolRegistry) {
        const resolvedTool = await runtime.toolRegistry.getMcpTool(mcpCfg.serverId, mcpCfg.toolName);
        if (!resolvedTool) {
          throw new Error(
            `未在工具注册表中找到已启用的 MCP 工具“${mcpCfg.toolName}”（serverId=${mcpCfg.serverId}），请先在集成页启用并测试连接以同步工具列表`,
          );
        }
        const execResult = await runtime.toolRegistry.executeTool(
          resolvedTool.definition.name,
          renderedArgs,
          {
            folderId: folderId ?? "",
            runId,
            stepId: node.id,
            stepIndex: stepAttempts,
            stateRoot: runtime.stateRoot,
            idempotencyKey,
          },
        );
        if (execResult.errorCode === "UNCERTAIN_SIDE_EFFECT") {
          throw new UncertainIntegrationStateError(execResult.error);
        }
        if (!execResult.ok) {
          throw new Error(execResult.error || `MCP 工具“${mcpCfg.toolName}”执行失败`);
        }
        return {
          message: `MCP 工具 ${mcpCfg.toolName} 执行完成`,
          output: appendStepResult(
            input,
            node,
            execResult.output ?? { text: execResult.outputText },
          ),
          outputRef: execResult.outputRef ?? null,
        };
      }
      if (!runtime?.callMcpTool) {
        throw new Error("尚未注册 MCP 工具运行时");
      }
      const result = await runtime.callMcpTool({
        serverId: mcpCfg.serverId,
        toolName: mcpCfg.toolName,
        args: renderedArgs,
        folderId,
        node,
        input,
        runId,
        stepId: node.id,
        idempotencyKey,
      });
      if (!result.ok) {
        throw new Error(result.error || `MCP 工具“${mcpCfg.toolName}”执行失败`);
      }
      return {
        message: `MCP 工具 ${mcpCfg.toolName} 执行完成`,
        output: appendStepResult(input, node, result.output ?? { ok: true }),
      };
    }

    case "agent": {
      if (!runtime?.runAgentNode) throw new Error("尚未注册可配置 Agent 节点运行时");
      const result = await runtime.runAgentNode({
        folderId,
        node,
        input,
        runId,
        stepId: node.id,
        idempotencyKey,
      });
      if (!result.ok || !result.output) throw new Error(result.error || `Agent 节点“${node.label}”执行失败`);
      return {
        message: result.summary || `${node.label} 执行完成`,
        output: result.output,
        outputRef: result.outputRef,
        costUsd: result.costUsd ?? 0,
      };
    }

    case "create_todo": {
      const targetFolderId = requireFolderId(folderId, node);
      const title = node.config.title?.trim() || node.label.trim();
      if (!title) throw new Error("创建待办动作缺少标题");
      const source = `workflow:${workflow.id}:${idempotencyKey}`;
      const existing = getDb().prepare("SELECT id FROM todos WHERE source = ? LIMIT 1;").get(source);
      if (!existing) {
        createTodo(
          targetFolderId,
          {
            title,
            dueDate: null,
            assignee: node.config.assignee ?? "human",
            source,
          },
          "system",
        );
      }
      changedFolderIds.add(targetFolderId);
      return { message: `创建待办：${title}`, output: appendStepResult(input, node, { title, source }) };
    }

    case "set_folder_status": {
      const targetFolderId = requireFolderId(folderId, node);
      const status = node.config.status as FolderStatus | undefined;
      if (!status) throw new Error("修改状态动作缺少目标状态");
      setFolderStatus(targetFolderId, status, "system");
      changedFolderIds.add(targetFolderId);
      return { message: `任务舱状态改为 ${status}`, output: appendStepResult(input, node, { status }) };
    }

    case "run_agent": {
      const targetFolderId = requireFolderId(folderId, node);
      if (!runtime) throw new Error("工作流运行时尚未注册");
      const childId = workflowChildId(runId, node.id);
      const existing = AgentRunRepository.getById(childId);
      const config = AgentConfigRepository.findByFolder(targetFolderId);
      if (!existing && FolderRepository.findById(targetFolderId)?.status !== "active") throw new Error("目标任务舱未启用");
      if (!existing && !config?.enabled) throw new Error("目标任务舱的 Agent 未启用");
      const result = await runtime.runAgent(targetFolderId, childId);
      if (result.pausedForApproval) return { waitingAgentId: childId, message: result.summary || "等待 Agent 审批", output: input };
      changedFolderIds.add(targetFolderId);
      if (!result.ok) throw new Error(result.error || "Agent 执行失败");
      const summary = result.summary || "Agent 执行完成";
      return { message: summary, output: appendStepResult(input, node, { summary }) };
    }

    case "write_timeline": {
      const targetFolderId = requireFolderId(folderId, node);
      const message = node.config.message?.trim() || node.label;
      const existing = getDb()
        .prepare("SELECT id FROM timeline WHERE meta LIKE ? LIMIT 1;")
        .get(`%"idempotencyKey":"${idempotencyKey}"%`);
      if (!existing) {
        TimelineRepository.insert({
          id: `tl-wf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          folderId: targetFolderId,
          actor: "system",
          action: message,
          timestamp: Date.now(),
          meta: { workflowId: workflow.id, idempotencyKey },
        });
      }
      changedFolderIds.add(targetFolderId);
      return { message, output: appendStepResult(input, node, { message }) };
    }

    case "notify": {
      const message = node.config.message?.trim() || node.label;
      if (dryRunSideEffects) {
        return {
          message: `[DryRun] 跳过应用内通知：${message}`,
          output: appendStepResult(input, node, { dryRun: true, action: "notify", title: workflow.name, message }),
        };
      }
      if (!runtime) throw new Error("工作流运行时尚未注册");
      runtime.notify({ title: workflow.name, body: message, folderId });
      return { message: `应用内通知：${message}`, output: appendStepResult(input, node, { message }) };
    }

    case "send_feishu_message": {
      if (dryRunSideEffects) {
        return {
          message: "[DryRun] 跳过飞书消息发送",
          output: appendStepResult(input, node, {
            dryRun: true,
            action: "send_feishu_message",
            integrationId: node.config.integrationId ?? null,
            targetId: node.config.integrationTargetId ?? null,
          }),
        };
      }
      if (!runtime?.sendIntegrationMessage) throw new Error("尚未注册飞书消息连接器");
      const result = await runtime.sendIntegrationMessage({
        node,
        input,
        runId,
        stepId: node.id,
        idempotencyKey,
      });
      return {
        message: "飞书消息发送成功",
        output: appendStepResult(input, node, result),
      };
    }

    case "save_artifact": {
      const targetFolderId = requireFolderId(folderId, node);
      if (dryRunSideEffects) {
        return {
          message: `[DryRun] 跳过保存产物：${node.config.artifactName || node.label}`,
          output: appendStepResult(input, node, {
            dryRun: true,
            action: "save_artifact",
            folderId: targetFolderId,
            artifactName: node.config.artifactName || node.label,
          }),
        };
      }
      if (!runtime?.saveArtifact) throw new Error("尚未注册工作流产物存储运行时");
      const result = await runtime.saveArtifact({
        folderId: targetFolderId,
        node,
        input,
        runId,
        stepId: node.id,
        idempotencyKey,
      });
      changedFolderIds.add(targetFolderId);
      return {
        message: `保存产物：${node.config.artifactName || node.label}`,
        output: result.output,
        outputRef: result.outputRef,
      };
    }
  }
}

function buildInitialDagState(
  validated: WorkflowGraphValidation,
  triggerOutput: WorkflowDataEnvelope,
): WorkflowDagSchedulerState {
  const edgeStates: Record<string, WorkflowDagEdgeState> = {};
  for (const node of validated.orderedNodes) {
    for (const edge of validated.outgoingEdges.get(node.id) ?? []) {
      edgeStates[edge.id] = node.id === validated.triggerNode.id ? "active" : "pending";
    }
  }
  const readyQueue = computeReadyNodeIds(validated, edgeStates, new Map(
    validated.orderedNodes
      .filter((node) => node.type !== "trigger")
      .map((node) => [node.id, "pending" as WorkflowStepStatus]),
  ), new Set());
  return {
    readyQueue,
    edgeStates,
    stepOutputs: {
      [validated.triggerNode.id]: triggerOutput,
    },
  };
}

function reconstructDagStateFromSteps(
  validated: WorkflowGraphValidation,
  triggerOutput: WorkflowDataEnvelope,
  steps: WorkflowStepRunRecord[],
): WorkflowDagSchedulerState {
  const stepById = new Map(steps.map((step) => [step.stepId, step]));
  const edgeStates: Record<string, WorkflowDagEdgeState> = {};
  const stepOutputs: Record<string, WorkflowDataEnvelope> = {
    [validated.triggerNode.id]: triggerOutput,
  };

  for (const node of validated.orderedNodes) {
    for (const edge of validated.outgoingEdges.get(node.id) ?? []) {
      edgeStates[edge.id] = "pending";
    }
  }
  for (const edge of validated.outgoingEdges.get(validated.triggerNode.id) ?? []) {
    edgeStates[edge.id] = "active";
  }

  for (const node of validated.orderedNodes) {
    if (node.type === "trigger") continue;
    const step = stepById.get(node.id);
    if (!step) continue;
    if (step.status === "succeeded" && step.output) {
      stepOutputs[node.id] = step.output;
      const outEdges = validated.outgoingEdges.get(node.id) ?? [];
      if (node.type === "router") {
        const routedPorts = Array.isArray(step.output.meta?.routedPorts)
          ? (step.output.meta!.routedPorts as string[])
          : null;
        for (const edge of outEdges) {
          edgeStates[edge.id] = routedPorts
            ? routedPorts.includes(edge.sourcePort)
              ? "active"
              : "inactive"
            : "active";
        }
      } else {
        for (const edge of outEdges) {
          edgeStates[edge.id] = "active";
        }
      }
    } else if (step.status === "skipped") {
      for (const edge of validated.outgoingEdges.get(node.id) ?? []) {
        edgeStates[edge.id] = "inactive";
      }
    }
  }

  const statuses = new Map(steps.map((step) => [step.stepId, step.status]));
  const readyQueue = computeReadyNodeIds(validated, edgeStates, statuses, new Set());
  return { readyQueue, edgeStates, stepOutputs };
}

function computeReadyNodeIds(
  validated: WorkflowGraphValidation,
  edgeStates: Record<string, WorkflowDagEdgeState>,
  stepStatuses: Map<string, WorkflowStepStatus>,
  inFlightIds: Set<string>,
): string[] {
  const ready: string[] = [];
  for (const node of validated.orderedNodes) {
    if (node.type === "trigger") continue;
    if (inFlightIds.has(node.id)) continue;
    if (stepStatuses.get(node.id) !== "pending") continue;

    const inEdges = validated.incomingEdges.get(node.id) ?? [];
    if (inEdges.length === 0) continue;

    if (node.type === "join") {
      const joinMode = node.config.join?.mode ?? "all";
      if (joinMode === "any") {
        if (inEdges.some((edge) => edgeStates[edge.id] === "active")) {
          ready.push(node.id);
        }
      } else {
        const allResolved = inEdges.every((edge) => edgeStates[edge.id] !== "pending");
        const hasActive = inEdges.some((edge) => edgeStates[edge.id] === "active");
        if (allResolved && hasActive) {
          ready.push(node.id);
        }
      }
    } else {
      const allResolved = inEdges.every((edge) => edgeStates[edge.id] !== "pending");
      const hasActive = inEdges.some((edge) => edgeStates[edge.id] === "active");
      if (allResolved && hasActive) {
        ready.push(node.id);
      }
    }
  }
  return ready;
}

function propagateDeadBranches(
  validated: WorkflowGraphValidation,
  edgeStates: Record<string, WorkflowDagEdgeState>,
  stepStatuses: Map<string, WorkflowStepStatus>,
): string[] {
  const newlySkipped: string[] = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const node of validated.orderedNodes) {
      if (node.type === "trigger") continue;
      if (stepStatuses.get(node.id) !== "pending") continue;
      const inEdges = validated.incomingEdges.get(node.id) ?? [];
      if (inEdges.length > 0 && inEdges.every((edge) => edgeStates[edge.id] === "inactive")) {
        stepStatuses.set(node.id, "skipped");
        newlySkipped.push(node.id);
        for (const outEdge of validated.outgoingEdges.get(node.id) ?? []) {
          edgeStates[outEdge.id] = "inactive";
        }
        progressed = true;
      }
    }
  }
  return newlySkipped;
}

function buildNodeInputEnvelope(
  workflow: WorkflowRule,
  validated: WorkflowGraphValidation,
  node: WorkflowGraphNode,
  state: WorkflowDagSchedulerState,
  fallbackContext: WorkflowDataEnvelope,
): WorkflowDataEnvelope {
  if (state.overrideInputs?.[node.id]) {
    return state.overrideInputs[node.id];
  }
  const inEdges = validated.incomingEdges.get(node.id) ?? [];
  const activeEdges = inEdges.filter((edge) => state.edgeStates[edge.id] === "active");

  if (node.type === "join") {
    const branches: Record<string, unknown> = {};
    const errors: Record<string, string> = {};
    const artifactByRef = new Map<string, { name: string; mediaType: string; ref: string }>();

    for (const edge of inEdges) {
      if (state.edgeStates[edge.id] === "active") {
        const srcEnvelope = state.stepOutputs[edge.sourceNodeId];
        branches[edge.sourceNodeId] = srcEnvelope?.data ?? null;
        for (const art of srcEnvelope?.artifacts ?? []) {
          artifactByRef.set(art.ref, art);
        }
      } else if (state.branchErrors?.[edge.sourceNodeId]) {
        errors[edge.sourceNodeId] = state.branchErrors[edge.sourceNodeId];
      }
    }

    const artifacts = Array.from(artifactByRef.values());
    const data = Object.keys(errors).length > 0 ? { branches, errors } : { branches };
    return {
      version: 1,
      data,
      ...(artifacts.length > 0 ? { artifacts } : {}),
      meta: {
        workflowId: workflow.id,
        workflowVersion: workflow.version,
        joinedFrom: activeEdges.map((edge) => edge.sourceNodeId),
      },
    };
  }

  if (activeEdges.length === 1) {
    return state.stepOutputs[activeEdges[0].sourceNodeId] ?? fallbackContext;
  }
  if (activeEdges.length > 1) {
    const merged: Record<string, unknown> = {};
    for (const edge of activeEdges) {
      merged[edge.sourceNodeId] = state.stepOutputs[edge.sourceNodeId]?.data ?? null;
    }
    return {
      version: 1,
      data: merged,
      meta: {
        ...fallbackContext.meta,
        mergedFrom: activeEdges.map((edge) => edge.sourceNodeId),
      },
    };
  }
  return fallbackContext;
}

function canAbsorbBranchError(validated: WorkflowGraphValidation, failedNodeId: string): boolean {
  const visited = new Set<string>([failedNodeId]);
  const queue: string[] = [failedNodeId];
  const reachedJoins: WorkflowGraphNode[] = [];

  for (let head = 0; head < queue.length; head += 1) {
    const currentId = queue[head];
    const outEdges = validated.outgoingEdges.get(currentId) ?? [];
    if (outEdges.length === 0) {
      // 有分支不汇合直接终止，不能静默吞错
      return false;
    }
    for (const edge of outEdges) {
      const target = validated.nodesById.get(edge.targetNodeId);
      if (!target) continue;
      if (target.type === "join") {
        reachedJoins.push(target);
        continue;
      }
      if (!visited.has(target.id)) {
        visited.add(target.id);
        queue.push(target.id);
      }
    }
  }

  return (
    reachedJoins.length > 0 &&
    reachedJoins.every((joinNode) => joinNode.config.join?.onBranchError === "collect_partial")
  );
}

function createWorkflowApprovalIfAbsent(params: {
  workflow: WorkflowRule;
  run: WorkflowRun;
  node: WorkflowGraphNode;
  step: WorkflowStepRunRecord;
  input: WorkflowDataEnvelope;
  event: WorkflowEvent;
  riskTier: "T2" | "T3";
  reasonCode: "EXPLICIT_GATE" | "PRE_EXEC_SIDE_EFFECT" | "UNCERTAIN_SIDE_EFFECT_ON_CRASH";
  previewText: string;
  toolNameOverride?: string;
  proposedArgsOverride?: Record<string, unknown>;
}): ApprovalRequestRecord {
  const existing = ApprovalRepository.findPendingByStep(
    "workflow_run",
    params.run.id,
    params.node.id,
    params.step.attempts,
  );
  if (existing) return existing;

  const folderId = resolveApprovalTargetFolderId({
    node: params.node,
    eventFolderId: params.event.folderId,
    runFolderId: params.run.folderId,
    triggerFolderId: params.workflow.trigger.folderId,
  });
  const validFolder = folderId && FolderRepository.findById(folderId) ? folderId : null;
  const stateEtag = validFolder ? computeFolderStateEtag(validFolder) : null;
  const toolName =
    params.toolNameOverride ??
    (params.node.type === "approval_gate"
      ? params.node.config.approvalGate?.title?.trim() || params.node.label || "approval_gate"
      : params.node.type);

  return ApprovalRepository.createPending({
    sourceType: "workflow_run",
    runId: params.run.id,
    stepId: params.node.id,
    iteration: params.step.attempts,
    riskTier: params.riskTier,
    reasonCode: params.reasonCode,
    toolName,
    proposedArgsJson: JSON.stringify(
      params.proposedArgsOverride ?? {
        workflowId: params.workflow.id,
        nodeId: params.node.id,
        nodeType: params.node.type,
        label: params.node.label,
        input: params.input.data,
      },
    ),
    previewText: params.previewText,
    idempotencyKey: params.step.idempotencyKey,
    stateEtag,
  });
}

function buildConfigHashMap(graph: WorkflowGraph): Record<string, string> {
  const map: Record<string, string> = {};
  for (const node of graph.nodes) {
    if (node.type !== "trigger") {
      map[node.id] = computeNodeConfigHash(node);
    }
  }
  return map;
}

type ParallelStepOutcome =
  | {
      kind: "succeeded";
      node: WorkflowGraphNode;
      inputHash: string;
      nodeConfigHash: string;
      result: NodeExecutionResult;
      latencyMs: number;
    }
  | {
      kind: "fencing_lost";
      node: WorkflowGraphNode;
      error: FencingLeaseLostError;
    }
  | {
      kind: "failed";
      node: WorkflowGraphNode;
      input: WorkflowDataEnvelope;
      inputHash: string;
      nodeConfigHash: string;
      error: string;
      rawError: unknown;
      uncertain: boolean;
      latencyMs: number;
    };

async function executePersistedRun(
  workflow: WorkflowRule,
  run: WorkflowRun,
  event: WorkflowEvent,
  trace: WorkflowTrace,
  countRun: boolean,
): Promise<WorkflowRun> {
  const checkpoint = WorkflowCheckpointRepository.find(run.id);
  if (!checkpoint) throw new Error("工作流 Checkpoint 不存在");

  const storedState = WorkflowCheckpointRepository.parseState(checkpoint);
  const rawGraph = workflowGraph(workflow);
  const effectiveGraph = applyStateOverridesToGraph(rawGraph, storedState, run.forkFromStepId);
  const validated = validateWorkflowGraph(effectiveGraph);

  const leaseOwner = `workflow-${process.pid}-${Math.random().toString(36).slice(2, 9)}`;
  const lease = WorkflowCheckpointRepository.tryAcquireLease(run.id, leaseOwner, WORKFLOW_LEASE_TTL_MS);
  if (!lease.acquired) {
    throw new Error("该工作流运行已被另一个进程接管");
  }
  const leaseEpoch = lease.leaseEpoch;

  let leaseLost = false;
  const heartbeat = setInterval(() => {
    try {
      const renewed = WorkflowCheckpointRepository.renewLease(
        run.id,
        leaseOwner,
        leaseEpoch,
        WORKFLOW_LEASE_TTL_MS,
      );
      if (!renewed) {
        leaseLost = true;
      }
    } catch {
      // 忽略瞬态异常；真正提交时的 Fencing Token 校验是权威防线
    }
  }, WORKFLOW_LEASE_HEARTBEAT_MS);
  heartbeat.unref?.();

  const changedFolderIds = new Set<string>();
  const messages: string[] = [];
  let context: WorkflowDataEnvelope = checkpoint.context;
  let pausedForApproval = false;
  let uncertainPause = false;
  let pauseMessage = "";
  let leaseAlreadyReleased = false;

  const triggerOut =
    storedState?.stepOutputs[validated.triggerNode.id] ?? initialEnvelope(workflow, event);
  const initialSteps = WorkflowStepRunRepository.list(run.id);
  const dagState: WorkflowDagSchedulerState = storedState
    ? {
        ...storedState,
        stepOutputs: {
          [validated.triggerNode.id]: triggerOut,
          ...storedState.stepOutputs,
        },
        edgeStates: { ...storedState.edgeStates },
        branchErrors: storedState.branchErrors ? { ...storedState.branchErrors } : undefined,
      }
    : reconstructDagStateFromSteps(validated, triggerOut, initialSteps);

  // 确保图中所有边在 edgeStates 中都有初始值
  for (const edge of effectiveGraph.edges) {
    if (!dagState.edgeStates[edge.id]) {
      dagState.edgeStates[edge.id] =
        edge.sourceNodeId === validated.triggerNode.id ? "active" : "pending";
    }
  }

  const dryRunSideEffects = Boolean(dagState.dryRunSideEffects);
  const stepStatuses = new Map<string, WorkflowStepStatus>();
  for (const step of initialSteps) {
    stepStatuses.set(step.stepId, step.status);
  }

  const nextTrace: WorkflowTrace = {
    ...trace,
    depth: trace.depth + 1,
    visitedWorkflowIds: [...trace.visitedWorkflowIds, workflow.id],
  };

  try {
    await withWorkflowTrace(nextTrace, async () => {
      // 崩溃恢复检查：若上次中断时有处于 running 状态的副作用节点，升级为 T3 人工对账审批
      for (const node of validated.orderedNodes) {
        if (node.type === "trigger") continue;
        const step = WorkflowStepRunRepository.find(run.id, node.id);
        if (!step) throw new Error(`节点“${node.label}”缺少持久化步骤状态`);

        if (step.status === "running") {
          const trackedChild = node.type === "run_agent" && AgentRunRepository.getById(workflowChildId(run.id, node.id));
          if (!trackedChild && uncertainStepRequiresReview(node)) {
            const detail = `节点“${node.label}”上次中断时外部状态不确定，需要人工核对后再继续`;
            const nodeInput = buildNodeInputEnvelope(workflow, validated, node, dagState, context);
            let createdApproval: ApprovalRequestRecord | null = null;
            WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
              runId: run.id,
              leaseOwner,
              leaseEpoch,
              stepUpdates: [{ stepId: node.id, status: "needs_review", error: detail }],
              context,
              nextStepId: node.id,
              checkpointStatus: "needs_review",
              state: dagState,
              releaseLease: true,
              withinTransaction: () => {
                createdApproval = createWorkflowApprovalIfAbsent({
                  workflow,
                  run,
                  node,
                  step,
                  input: nodeInput,
                  event,
                  riskTier: "T3",
                  reasonCode: "UNCERTAIN_SIDE_EFFECT_ON_CRASH",
                  previewText: detail,
                });
              },
            });
            leaseAlreadyReleased = true;
            uncertainPause = true;
            pauseMessage = detail;
            if (createdApproval) {
              emitRuntimeEventSafe({
                type: "approval_required",
                runId: run.id,
                runKind: "workflow",
                folderId: resolveApprovalTargetFolderId({
                  node,
                  eventFolderId: event.folderId,
                  runFolderId: run.folderId,
                  triggerFolderId: workflow.trigger.folderId,
                }),
                stepId: node.id,
                approval: createdApproval,
                timestamp: Date.now(),
              });
            }
            throw new Error(detail);
          } else {
            WorkflowStepRunRepository.resetPending(run.id, node.id);
            stepStatuses.set(node.id, "pending");
          }
        }
      }

      const inFlight = new Map<string, Promise<ParallelStepOutcome>>();

      while (true) {
        if (leaseLost) {
          throw new FencingLeaseLostError(run.id, leaseOwner, leaseEpoch);
        }

        const newlySkipped = propagateDeadBranches(validated, dagState.edgeStates, stepStatuses);
        const readyIds = computeReadyNodeIds(
          validated,
          dagState.edgeStates,
          stepStatuses,
          new Set(inFlight.keys()),
        );
        dagState.readyQueue = readyIds;

        if (newlySkipped.length > 0) {
          const skipUpdates: AtomicStepUpdate[] = newlySkipped.map((stepId) => ({
            stepId,
            status: "skipped",
            error: null,
            latencyMs: 0,
            costUsd: 0,
          }));
          WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
            runId: run.id,
            leaseOwner,
            leaseEpoch,
            stepUpdates: skipUpdates,
            context,
            nextStepId: readyIds[0] ?? null,
            checkpointStatus: "running",
            state: dagState,
          });
        }

        if (readyIds.length === 0 && inFlight.size === 0) {
          break;
        }

        let nonGateReady = readyIds.filter((id) => validated.nodesById.get(id)?.type !== "approval_gate");
        const gateReady = readyIds.filter((id) => validated.nodesById.get(id)?.type === "approval_gate");

        // Drain sibling outcomes before a child or policy-gated MCP node can suspend the checkpoint.
        const canSuspendCheckpoint = (id: string): boolean => {
          const type = validated.nodesById.get(id)?.type;
          return type === "run_agent" || (type === "mcp_tool" && !dryRunSideEffects && Boolean(runtime?.toolRegistry));
        };
        const independent = nonGateReady.filter((id) => !canSuspendCheckpoint(id));
        nonGateReady = independent.length ? independent : inFlight.size ? [] : nonGateReady.slice(0, 1);

        // 启动最多 MAX_PARALLEL_STEPS 个并行就绪的非审批门节点
        for (const nodeId of nonGateReady) {
          if (inFlight.size >= MAX_PARALLEL_STEPS) break;
          const node = validated.nodesById.get(nodeId)!;
          const nodeInput = buildNodeInputEnvelope(workflow, validated, node, dagState, context);
          const inputHash = envelopeHash(nodeInput);
          const nodeConfigHash = computeNodeConfigHash(node);
          let approvedMcpArgs: Record<string, unknown> | undefined;

          // DAG mcp_tool 节点统一接入 ToolRegistry 的 T0–T3 风险分级与审批策略
          if (node.type === "mcp_tool" && !dryRunSideEffects && runtime?.toolRegistry) {
            const mcpCfg = node.config.mcpTool;
            if (mcpCfg?.serverId && mcpCfg?.toolName) {
              const resolvedMcp = await runtime.toolRegistry.getMcpTool(mcpCfg.serverId, mcpCfg.toolName);
              if (resolvedMcp) {
                const priorApprovedMcp = ApprovalRepository.listByRun(run.id).find(
                  (item) =>
                    item.sourceType === "workflow_run" &&
                    item.stepId === node.id &&
                    item.reasonCode === "PRE_EXEC_SIDE_EFFECT" &&
                    (item.status === "approved" || item.status === "marked_completed"),
                );

                if (priorApprovedMcp) {
                  try {
                    const parsed = JSON.parse(
                      priorApprovedMcp.approvedArgsJson ?? priorApprovedMcp.proposedArgsJson,
                    );
                    if (isPlainRecord(parsed)) {
                      approvedMcpArgs = parsed;
                    }
                  } catch {
                    // 保留模板渲染参数
                  }
                } else if (
                  resolvedMcp.definition.riskTier === "T2" ||
                  resolvedMcp.definition.riskTier === "T3"
                ) {
                  const renderedArgs = isPlainRecord(mcpCfg.argsTemplate)
                    ? (renderTemplateValue(mcpCfg.argsTemplate, nodeInput, event) as Record<string, unknown>)
                    : {};
                  const validation = runtime.toolRegistry.validateToolArgs(
                    resolvedMcp.definition,
                    renderedArgs,
                  );
                  if (validation.ok) {
                    const stepRecord = WorkflowStepRunRepository.find(run.id, node.id)!;
                    const riskTier = resolvedMcp.definition.riskTier;
                    const previewText = `工作流「${workflow.name}」的 MCP 节点「${node.label}」拟调用 ${riskTier} 工具 ${resolvedMcp.definition.name}，等待人工审批后执行。`;
                    const approvalFolderId = resolveApprovalTargetFolderId({
                      node,
                      eventFolderId: event.folderId,
                      runFolderId: run.folderId,
                      triggerFolderId: workflow.trigger.folderId,
                    });
                    let createdApproval: ApprovalRequestRecord | null = null;
                    WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
                      runId: run.id,
                      leaseOwner,
                      leaseEpoch,
                      stepUpdates: [
                        {
                          stepId: node.id,
                          status: "needs_review",
                          inputHash,
                          nodeConfigHash,
                          error: null,
                        },
                      ],
                      context: nodeInput,
                      nextStepId: node.id,
                      checkpointStatus: "needs_review",
                      state: dagState,
                      releaseLease: true,
                      withinTransaction: () => {
                        createdApproval = createWorkflowApprovalIfAbsent({
                          workflow,
                          run,
                          node,
                          step: stepRecord,
                          input: nodeInput,
                          event,
                          riskTier,
                          reasonCode: "PRE_EXEC_SIDE_EFFECT",
                          previewText,
                          toolNameOverride: resolvedMcp.definition.name,
                          proposedArgsOverride: renderedArgs,
                        });
                      },
                    });
                    leaseAlreadyReleased = true;
                    pausedForApproval = true;
                    pauseMessage = `等待人工审批：MCP 工具 ${mcpCfg.toolName} (${riskTier})`;

                    if (createdApproval) {
                      emitRuntimeEventSafe({
                        type: "approval_required",
                        runId: run.id,
                        runKind: "workflow",
                        folderId: approvalFolderId,
                        stepId: node.id,
                        approval: createdApproval,
                        timestamp: Date.now(),
                      });
                    }
                    break;
                  }
                }
              }
            }
          }

          WorkflowCheckpointRepository.markStepRunningAtomic(
            run.id,
            node.id,
            inputHash,
            nodeConfigHash,
            leaseOwner,
            leaseEpoch,
          );
          stepStatuses.set(node.id, "running");
          const currentStep = WorkflowStepRunRepository.find(run.id, node.id)!;
          const stepStartedAt = Date.now();

          emitRuntimeEventSafe({
            type: "step_started",
            runId: run.id,
            runKind: "workflow",
            folderId: run.folderId,
            stepId: node.id,
            stepType: node.type,
            timestamp: stepStartedAt,
          });

          const task: Promise<ParallelStepOutcome> = executeNode(
            workflow,
            node,
            event,
            nodeInput,
            run.id,
            currentStep.idempotencyKey,
            changedFolderIds,
            dryRunSideEffects,
            currentStep.attempts,
            approvedMcpArgs,
          ).then(
            (result): ParallelStepOutcome => ({
              kind: "succeeded",
              node,
              inputHash,
              nodeConfigHash,
              result,
              latencyMs: Math.max(0, Date.now() - stepStartedAt),
            }),
            (caught): ParallelStepOutcome => {
              if (caught instanceof FencingLeaseLostError) {
                return { kind: "fencing_lost", node, error: caught };
              }
              return {
                kind: "failed",
                node,
                input: nodeInput,
                inputHash,
                nodeConfigHash,
                error: caught instanceof Error ? caught.message : String(caught),
                rawError: caught,
                uncertain: caught instanceof UncertainIntegrationStateError,
                latencyMs: Math.max(0, Date.now() - stepStartedAt),
              };
            },
          );
          inFlight.set(node.id, task);
        }

        if (pausedForApproval) {
          break;
        }

        if (inFlight.size > 0) {
          const outcome = await Promise.race(inFlight.values());
          inFlight.delete(outcome.node.id);

          if (outcome.kind === "fencing_lost") {
            await Promise.allSettled(inFlight.values());
            throw outcome.error;
          }

          if (outcome.kind === "succeeded") {
            if (outcome.result.waitingAgentId) {
              WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
                runId: run.id, leaseOwner, leaseEpoch, context, state: dagState,
                stepUpdates: [{ stepId: outcome.node.id, status: "pending", outputRef: outcome.result.waitingAgentId }],
                nextStepId: outcome.node.id, checkpointStatus: "running", releaseLease: true,
              });
              leaseAlreadyReleased = true;
              pausedForApproval = true;
              pauseMessage = outcome.result.message;
              break;
            }
            stepStatuses.set(outcome.node.id, "succeeded");
            dagState.stepOutputs[outcome.node.id] = outcome.result.output;
            context = outcome.result.output;
            messages.push(outcome.result.message);

            const outEdges = validated.outgoingEdges.get(outcome.node.id) ?? [];
            if (outcome.node.type === "router") {
              const selectedSet = new Set(outcome.result.selectedPorts ?? []);
              for (const edge of outEdges) {
                dagState.edgeStates[edge.id] = selectedSet.has(edge.sourcePort) ? "active" : "inactive";
              }
            } else {
              for (const edge of outEdges) {
                dagState.edgeStates[edge.id] = "active";
              }
            }

            const skippedAfter = propagateDeadBranches(validated, dagState.edgeStates, stepStatuses);
            const nextReady = computeReadyNodeIds(
              validated,
              dagState.edgeStates,
              stepStatuses,
              new Set(inFlight.keys()),
            );
            dagState.readyQueue = nextReady;

            const updates: AtomicStepUpdate[] = [
              {
                stepId: outcome.node.id,
                status: "succeeded",
                inputHash: outcome.inputHash,
                output: outcome.result.output,
                outputRef: outcome.result.outputRef ?? null,
                error: null,
                nodeConfigHash: outcome.nodeConfigHash,
                latencyMs: outcome.latencyMs,
                costUsd: outcome.result.costUsd ?? 0,
              },
              ...skippedAfter.map(
                (stepId): AtomicStepUpdate => ({
                  stepId,
                  status: "skipped",
                  error: null,
                  latencyMs: 0,
                  costUsd: 0,
                }),
              ),
            ];

            try {
              WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
                runId: run.id,
                leaseOwner,
                leaseEpoch,
                stepUpdates: updates,
                context,
                nextStepId: nextReady[0] ?? null,
                checkpointStatus: "running",
                state: dagState,
              });
            } catch (commitError) {
              if (commitError instanceof FencingLeaseLostError) {
                await Promise.allSettled(inFlight.values());
              }
              throw commitError;
            }

            emitRuntimeEventSafe({
              type: "step_finished",
              runId: run.id,
              runKind: "workflow",
              folderId: run.folderId,
              stepId: outcome.node.id,
              stepType: outcome.node.type,
              status: "succeeded",
              latencyMs: outcome.latencyMs,
              outputRef: outcome.result.outputRef ?? null,
              timestamp: Date.now(),
            });
            continue;
          }

          // outcome.kind === "failed"
          if (outcome.uncertain) {
            await Promise.allSettled(inFlight.values());
            const stepRecord = WorkflowStepRunRepository.find(run.id, outcome.node.id)!;
            let createdApproval: ApprovalRequestRecord | null = null;
            WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
              runId: run.id,
              leaseOwner,
              leaseEpoch,
              stepUpdates: [
                {
                  stepId: outcome.node.id,
                  status: "needs_review",
                  error: outcome.error,
                  latencyMs: outcome.latencyMs,
                },
              ],
              context,
              nextStepId: outcome.node.id,
              checkpointStatus: "needs_review",
              state: dagState,
              releaseLease: true,
              withinTransaction: () => {
                createdApproval = createWorkflowApprovalIfAbsent({
                  workflow,
                  run,
                  node: outcome.node,
                  step: stepRecord,
                  input: outcome.input,
                  event,
                  riskTier: "T3",
                  reasonCode: "UNCERTAIN_SIDE_EFFECT_ON_CRASH",
                  previewText: outcome.error,
                });
              },
            });
            leaseAlreadyReleased = true;
            uncertainPause = true;
            if (createdApproval) {
              emitRuntimeEventSafe({
                type: "approval_required",
                runId: run.id,
                runKind: "workflow",
                folderId: resolveApprovalTargetFolderId({
                  node: outcome.node,
                  eventFolderId: event.folderId,
                  runFolderId: run.folderId,
                  triggerFolderId: workflow.trigger.folderId,
                }),
                stepId: outcome.node.id,
                approval: createdApproval,
                timestamp: Date.now(),
              });
            }
            throw outcome.rawError;
          }

          if (canAbsorbBranchError(validated, outcome.node.id)) {
            stepStatuses.set(outcome.node.id, "failed");
            dagState.branchErrors = { ...(dagState.branchErrors ?? {}), [outcome.node.id]: outcome.error };
            for (const outEdge of validated.outgoingEdges.get(outcome.node.id) ?? []) {
              dagState.edgeStates[outEdge.id] = "inactive";
            }
            const skippedAfter = propagateDeadBranches(validated, dagState.edgeStates, stepStatuses);
            const nextReady = computeReadyNodeIds(
              validated,
              dagState.edgeStates,
              stepStatuses,
              new Set(inFlight.keys()),
            );
            dagState.readyQueue = nextReady;

            WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
              runId: run.id,
              leaseOwner,
              leaseEpoch,
              stepUpdates: [
                {
                  stepId: outcome.node.id,
                  status: "failed",
                  error: outcome.error,
                  latencyMs: outcome.latencyMs,
                },
                ...skippedAfter.map(
                  (stepId): AtomicStepUpdate => ({
                    stepId,
                    status: "skipped",
                    error: null,
                    latencyMs: 0,
                    costUsd: 0,
                  }),
                ),
              ],
              context,
              nextStepId: nextReady[0] ?? null,
              checkpointStatus: "running",
              state: dagState,
            });
            continue;
          }

          // fail_fast：等待其余并行分支结束以避免悬空 Promise，再提交失败状态
          await Promise.allSettled(inFlight.values());
          WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
            runId: run.id,
            leaseOwner,
            leaseEpoch,
            stepUpdates: [
              {
                stepId: outcome.node.id,
                status: "failed",
                error: outcome.error,
                latencyMs: outcome.latencyMs,
              },
            ],
            context,
            nextStepId: outcome.node.id,
            checkpointStatus: "failed",
            state: dagState,
          });
          throw outcome.rawError;
        }

        // 所有在途并行任务已完成，现在处理就绪的 approval_gate 节点
        if (gateReady.length > 0) {
          const gateNode = validated.nodesById.get(gateReady[0])!;
          const gateInput = buildNodeInputEnvelope(workflow, validated, gateNode, dagState, context);
          const inputHash = envelopeHash(gateInput);
          const nodeConfigHash = computeNodeConfigHash(gateNode);
          const stepRecord = WorkflowStepRunRepository.find(run.id, gateNode.id)!;

          // 检查是否已存在已批准的审批记录（例如审批后重入）
          const priorApprovals = ApprovalRepository.listByRun(run.id).filter(
            (item) => item.sourceType === "workflow_run" && item.stepId === gateNode.id,
          );
          const approved = priorApprovals.find(
            (item) => item.status === "approved" || item.status === "marked_completed",
          );
          if (approved) {
            const gateOutput: WorkflowDataEnvelope = {
              ...gateInput,
              meta: {
                ...gateInput.meta,
                lastStepId: gateNode.id,
                lastStepLabel: gateNode.label,
                approvalId: approved.id,
                approvalStatus: approved.status,
                decisionNote: approved.decisionNote,
              },
            };
            stepStatuses.set(gateNode.id, "succeeded");
            dagState.stepOutputs[gateNode.id] = gateOutput;
            context = gateOutput;
            messages.push(`审批节点「${gateNode.config.approvalGate?.title || gateNode.label}」已放行`);
            for (const edge of validated.outgoingEdges.get(gateNode.id) ?? []) {
              dagState.edgeStates[edge.id] = "active";
            }
            const nextReady = computeReadyNodeIds(validated, dagState.edgeStates, stepStatuses, new Set());
            dagState.readyQueue = nextReady;
            WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
              runId: run.id,
              leaseOwner,
              leaseEpoch,
              stepUpdates: [
                {
                  stepId: gateNode.id,
                  status: "succeeded",
                  inputHash,
                  output: gateOutput,
                  error: null,
                  nodeConfigHash,
                  latencyMs: 0,
                  costUsd: 0,
                },
              ],
              context,
              nextStepId: nextReady[0] ?? null,
              checkpointStatus: "running",
              state: dagState,
            });
            continue;
          }

          // 尚未审批：原子暂停进入 needs_review、创建 approval_requests 并释放租约
          const gateTitle = gateNode.config.approvalGate?.title?.trim() || gateNode.label;
          const previewText = gateNode.config.approvalGate?.previewTemplate
            ? String(renderTemplateValue(gateNode.config.approvalGate.previewTemplate, gateInput, event))
            : `工作流「${workflow.name}」在审批节点「${gateTitle}」暂停，等待人工确认。`;
          const riskTier: "T2" | "T3" = gateNode.config.approvalGate?.riskTier === "T3" ? "T3" : "T2";

          let createdApproval: ApprovalRequestRecord | null = null;
          WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
            runId: run.id,
            leaseOwner,
            leaseEpoch,
            stepUpdates: [
              {
                stepId: gateNode.id,
                status: "needs_review",
                inputHash,
                nodeConfigHash,
                error: null,
              },
            ],
            context: gateInput,
            nextStepId: gateNode.id,
            checkpointStatus: "needs_review",
            state: dagState,
            releaseLease: true,
            withinTransaction: () => {
              createdApproval = createWorkflowApprovalIfAbsent({
                workflow,
                run,
                node: gateNode,
                step: stepRecord,
                input: gateInput,
                event,
                riskTier,
                reasonCode: "EXPLICIT_GATE",
                previewText,
              });
            },
          });
          leaseAlreadyReleased = true;
          pausedForApproval = true;
          pauseMessage = `等待人工审批：${gateTitle}`;

          if (createdApproval) {
            emitRuntimeEventSafe({
              type: "approval_required",
              runId: run.id,
              runKind: "workflow",
              folderId: resolveApprovalTargetFolderId({
                node: gateNode,
                eventFolderId: event.folderId,
                runFolderId: run.folderId,
                triggerFolderId: workflow.trigger.folderId,
              }),
              stepId: gateNode.id,
              approval: createdApproval,
              timestamp: Date.now(),
            });
          }
          break;
        }
      }
    });

    if (pausedForApproval) {
      run.status = "interrupted";
      run.message = [...messages, pauseMessage].join("；") || "等待人工审批";
    } else {
      WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
        runId: run.id,
        leaseOwner,
        leaseEpoch,
        context,
        nextStepId: null,
        checkpointStatus: "completed",
        state: dagState,
        releaseLease: true,
      });
      leaseAlreadyReleased = true;
      run.status = "success";
      run.message = messages.join("；") || "工作流执行完成";
    }
  } catch (caught) {
    if (caught instanceof FencingLeaseLostError) {
      leaseLost = true;
      throw caught;
    }
    const error = caught instanceof Error ? caught.message : String(caught);
    if (!uncertainPause && !leaseAlreadyReleased) {
      try {
        WorkflowCheckpointRepository.saveStepAndCheckpointAtomic({
          runId: run.id,
          leaseOwner,
          leaseEpoch,
          context,
          nextStepId: dagState.readyQueue[0] ?? null,
          checkpointStatus: "failed",
          state: dagState,
          releaseLease: true,
        });
        leaseAlreadyReleased = true;
      } catch (cpError) {
        if (cpError instanceof FencingLeaseLostError) {
          leaseLost = true;
          throw cpError;
        }
      }
    }
    run.status = "failed";
    run.message = [...messages, error].join("；");
  } finally {
    clearInterval(heartbeat);
    if (!leaseLost) {
      run.finishedAt = Date.now();
      WorkflowRunRepository.update(run);
      if (!pausedForApproval) {
        const resultStatus = run.status === "success" ? "success" : "failed";
        const resultError = run.status === "failed" ? run.message : null;
        if (countRun) WorkflowRepository.recordResult(workflow.id, resultStatus, resultError);
        else WorkflowRepository.updateLastResult(workflow.id, resultStatus, resultError);
      }
      if (!leaseAlreadyReleased) {
        WorkflowCheckpointRepository.releaseLease(run.id, leaseOwner, leaseEpoch);
      }
      runtime?.changed([...changedFolderIds]);
    }
  }
  return run;
}

export async function runWorkflow(
  workflowId: string,
  event: WorkflowEvent,
  trace: WorkflowTrace = {
    chainId: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    depth: 0,
    visitedWorkflowIds: [],
  },
): Promise<WorkflowRun> {
  const workflow = WorkflowRepository.findById(workflowId);
  if (!workflow) throw new Error("工作流不存在");
  if (trace.depth >= 8) throw new Error("已阻止超过 8 层的工作流执行链");
  if (trace.visitedWorkflowIds.includes(workflow.id)) throw new Error("已阻止工作流循环执行");
  const graph = workflowGraph(workflow);
  const validated = validateWorkflowGraph(graph);

  // 旧工作流首次运行时把即时转换的图和计划版本快照补写入库，便于进程重启后恢复。
  WorkflowRepository.ensureGraphSnapshot(workflow.id, graph, workflow.version);

  const startedAt = Date.now();
  const run: WorkflowRun = {
    id: `wfr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    workflowId: workflow.id,
    status: "running",
    triggerType: event.type,
    folderId: event.folderId,
    message: "工作流正在执行",
    startedAt,
    finishedAt: startedAt,
    planVersion: workflow.version,
    resumedFromRunId: null,
    forkFromStepId: null,
  };
  const triggerOut = initialEnvelope(workflow, event);
  const dagState = buildInitialDagState(validated, triggerOut);
  const executableStepIds = validated.orderedNodes
    .filter((node) => node.type !== "trigger")
    .map((node) => node.id);
  const configHashMap = buildConfigHashMap(graph);

  const db = getDb();
  db.exec("BEGIN IMMEDIATE;");
  try {
    WorkflowRunRepository.insert(run);
    WorkflowStepRunRepository.initialize(run.id, executableStepIds, configHashMap);
    WorkflowCheckpointRepository.create({
      runId: run.id,
      workflowId: workflow.id,
      planVersion: workflow.version,
      event: event as unknown as Record<string, unknown>,
      context: triggerOut,
      nextStepId: dagState.readyQueue[0] ?? executableStepIds[0] ?? null,
      status: "running",
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: Date.now(),
      stateJson: JSON.stringify(dagState),
      leaseEpoch: 0,
    });
    db.exec("COMMIT;");
  } catch (caught) {
    db.exec("ROLLBACK;");
    throw caught;
  }
  return executePersistedRun(workflow, run, event, trace, true);
}

function workflowChildId(runId: string, stepId: string): string {
  return `workflow-agent:${runId}:${stepId}`;
}

/**
 * 启动期工作流崩溃恢复（与 AgentRunRepository.recoverInterruptedRuns 对称）：
 * - 清理上次异常退出遗留的僵尸租约（单实例应用重启后旧进程已不存在，无需干等 60s 租约过期）；
 * - 若有处于 running 状态的外部副作用步骤（send_feishu_message / mcp_tool / notify / 未落库子 Agent），
 *   不盲目重发，原子升级为 needs_review 并创建 T3 UNCERTAIN_SIDE_EFFECT_ON_CRASH 对账审批单；
 * - 若仅存在非副作用运行中步骤，重置为 pending 并将 Run 标为 interrupted，允许立即断点续跑；
 * - 若步骤关联的 run_agent 子任务已持久化，则回退为等待子任务状态，交由 resumeCompletedAgentParents 接管。
 */
export function recoverInterruptedWorkflowRuns(): number {
  const db = getDb();
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE;");
  try {
    const candidateRows = db
      .prepare(
        `SELECT r.id
         FROM workflow_runs r
         LEFT JOIN workflow_checkpoints c ON c.run_id = r.id
         WHERE r.status = 'running'
            OR (c.status = 'running' AND c.lease_owner IS NOT NULL);`,
      )
      .all() as Array<{ id: string }>;

    for (const row of candidateRows) {
      const run = WorkflowRunRepository.findById(String(row.id));
      if (!run) continue;
      const checkpoint = WorkflowCheckpointRepository.find(run.id);
      if (!checkpoint) {
        db.prepare(
          `UPDATE workflow_runs
           SET status = 'interrupted',
               message = '应用在工作流执行完成前退出',
               finished_at = ?
           WHERE id = ?;`,
        ).run(now, run.id);
        continue;
      }

      if (checkpoint.status === "completed") {
        db.prepare(
          `UPDATE workflow_checkpoints
           SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE run_id = ?;`,
        ).run(now, run.id);
        db.prepare(
          `UPDATE workflow_runs
           SET status = 'success',
               message = CASE WHEN message = '' OR message = '工作流正在执行' THEN '工作流执行完成' ELSE message END,
               finished_at = ?
           WHERE id = ?;`,
        ).run(now, run.id);
        continue;
      }

      if (checkpoint.status === "failed") {
        db.prepare(
          `UPDATE workflow_checkpoints
           SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE run_id = ?;`,
        ).run(now, run.id);
        db.prepare(
          `UPDATE workflow_runs
           SET status = 'failed',
               message = CASE WHEN message = '' OR message = '工作流正在执行' THEN '工作流执行失败' ELSE message END,
               finished_at = ?
           WHERE id = ?;`,
        ).run(now, run.id);
        continue;
      }

      if (checkpoint.status === "needs_review") {
        db.prepare(
          `UPDATE workflow_checkpoints
           SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE run_id = ?;`,
        ).run(now, run.id);
        db.prepare(
          `UPDATE workflow_runs
           SET status = 'interrupted',
               message = CASE WHEN message = '' OR message = '工作流正在执行' THEN '工作流正在等待人工审批或核对' ELSE message END,
               finished_at = ?
           WHERE id = ?;`,
        ).run(now, run.id);
        continue;
      }

      const currentWorkflow = WorkflowRepository.findById(run.workflowId);
      const baseGraph =
        WorkflowVersionRepository.findGraph(run.workflowId, checkpoint.planVersion) ??
        (currentWorkflow ? workflowGraph(currentWorkflow) : null);

      if (!currentWorkflow || !baseGraph) {
        db.prepare(
          `UPDATE workflow_step_runs
           SET status = 'failed',
               error = '应用在工作流执行完成前退出，且无法加载工作流定义',
               finished_at = ?
           WHERE run_id = ? AND status = 'running';`,
        ).run(now, run.id);
        db.prepare(
          `UPDATE workflow_checkpoints
           SET status = 'failed',
               lease_owner = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE run_id = ?;`,
        ).run(now, run.id);
        db.prepare(
          `UPDATE workflow_runs
           SET status = 'failed',
               message = '应用在工作流执行完成前退出，且无法加载工作流定义',
               finished_at = ?
           WHERE id = ?;`,
        ).run(now, run.id);
        continue;
      }

      const storedState = WorkflowCheckpointRepository.parseState(checkpoint);
      const effectiveGraph = applyStateOverridesToGraph(baseGraph, storedState, run.forkFromStepId);
      const validated = validateWorkflowGraph(effectiveGraph);
      const workflowForRun: WorkflowRule = {
        ...currentWorkflow,
        graph: effectiveGraph,
        version: checkpoint.planVersion,
      };
      const event = checkpoint.event as unknown as WorkflowEvent;
      const steps = WorkflowStepRunRepository.list(run.id);
      const triggerOut =
        storedState?.stepOutputs[validated.triggerNode.id] ??
        initialEnvelope(workflowForRun, event);
      const dagState: WorkflowDagSchedulerState = storedState
        ? {
            ...storedState,
            stepOutputs: {
              [validated.triggerNode.id]: triggerOut,
              ...storedState.stepOutputs,
            },
            edgeStates: { ...storedState.edgeStates },
            branchErrors: storedState.branchErrors ? { ...storedState.branchErrors } : undefined,
          }
        : reconstructDagStateFromSteps(validated, triggerOut, steps);

      const runningSteps = steps.filter((step) => step.status === "running");
      const uncertainNodes: Array<{ node: WorkflowGraphNode; step: WorkflowStepRunRecord }> = [];
      let waitingTrackedAgent = false;

      for (const step of runningSteps) {
        const node = validated.nodesById.get(step.stepId);
        if (!node || node.type === "trigger") {
          WorkflowStepRunRepository.resetPending(run.id, step.stepId);
          continue;
        }
        const childId = workflowChildId(run.id, node.id);
        const trackedChild = node.type === "run_agent" ? AgentRunRepository.getById(childId) : null;
        if (trackedChild) {
          db.prepare(
            `UPDATE workflow_step_runs
             SET status = 'pending',
                 output_ref = ?,
                 error = NULL,
                 finished_at = NULL
             WHERE run_id = ? AND step_id = ?;`,
          ).run(childId, run.id, step.stepId);
          waitingTrackedAgent = true;
          continue;
        }
        if (uncertainStepRequiresReview(node)) {
          uncertainNodes.push({ node, step });
        } else {
          WorkflowStepRunRepository.resetPending(run.id, step.stepId);
        }
      }

      if (uncertainNodes.length > 0) {
        for (const { node, step } of uncertainNodes) {
          const detail = `节点“${node.label}”上次中断时外部状态不确定，需要人工核对后再继续`;
          const nodeInput = buildNodeInputEnvelope(
            workflowForRun,
            validated,
            node,
            dagState,
            checkpoint.context,
          );
          db.prepare(
            `UPDATE workflow_step_runs
             SET status = 'needs_review',
                 error = ?,
                 finished_at = ?
             WHERE run_id = ? AND step_id = ?;`,
          ).run(detail, now, run.id, node.id);

          createWorkflowApprovalIfAbsent({
            workflow: workflowForRun,
            run,
            node,
            step,
            input: nodeInput,
            event,
            riskTier: "T3",
            reasonCode: "UNCERTAIN_SIDE_EFFECT_ON_CRASH",
            previewText: detail,
          });
        }

        const primary = uncertainNodes[0].node;
        const summary =
          uncertainNodes.length === 1
            ? `节点“${primary.label}”上次中断时外部状态不确定，已转为 T3 人工对账审批`
            : `${uncertainNodes.length} 个副作用节点在中断时外部状态不确定，已转为 T3 人工对账审批`;

        db.prepare(
          `UPDATE workflow_checkpoints
           SET status = 'needs_review',
               next_step_id = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE run_id = ?;`,
        ).run(primary.id, now, run.id);

        db.prepare(
          `UPDATE workflow_runs
           SET status = 'interrupted',
               message = ?,
               finished_at = ?
           WHERE id = ?;`,
        ).run(summary, now, run.id);
      } else {
        const message = waitingTrackedAgent
          ? "应用中断后已释放工作流租约，等待子 Agent 状态恢复"
          : "应用在工作流执行完成前退出，可点击断点续跑恢复";

        db.prepare(
          `UPDATE workflow_checkpoints
           SET lease_owner = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE run_id = ?;`,
        ).run(now, run.id);

        db.prepare(
          `UPDATE workflow_runs
           SET status = 'interrupted',
               message = ?,
               finished_at = ?
           WHERE id = ?;`,
        ).run(message, now, run.id);
      }
    }

    db.exec("COMMIT;");
    return candidateRows.length;
  } catch (error) {
    db.exec("ROLLBACK;");
    throw error;
  }
}

// Lease checks also cover a process exit between child completion and checkpoint advancement.
export async function resumeCompletedAgentParents(): Promise<void> {
  const rows = getDb().prepare(`SELECT DISTINCT s.run_id FROM workflow_step_runs s
    JOIN workflow_checkpoints c ON c.run_id=s.run_id
    JOIN agent_runs a ON a.id='workflow-agent:' || s.run_id || ':' || s.step_id
    WHERE c.status='running' AND (c.lease_owner IS NULL OR c.lease_expires_at <= ?)
      AND (s.status='running' OR (s.status='pending' AND s.output_ref=a.id))
      AND a.status NOT IN ('queued','running','waiting_approval')`).all(Date.now());
  await Promise.all(rows.map(row => resumeWorkflowRun(String(row.run_id))));
}

/** 使用原计划版本和原 runId 从最后一个稳定业务边界继续。 */
export async function resumeWorkflowRun(runId: string): Promise<WorkflowRun> {
  const run = WorkflowRunRepository.findById(runId);
  const checkpoint = WorkflowCheckpointRepository.find(runId);
  if (!run || !checkpoint) throw new Error("找不到可恢复的工作流运行");
  if (checkpoint.status === "completed") return run;
  if (checkpoint.status === "needs_review") {
    throw new Error("该运行正在等待人工审批或核对，请通过审批中心处理后再继续");
  }
  const current = WorkflowRepository.findById(run.workflowId);
  if (!current) throw new Error("工作流已不存在，无法恢复");
  const originalGraph = WorkflowVersionRepository.findGraph(run.workflowId, checkpoint.planVersion);
  if (!originalGraph) throw new Error("找不到运行时使用的工作流计划版本");
  const workflow: WorkflowRule = { ...current, graph: originalGraph, version: checkpoint.planVersion };
  const event = checkpoint.event as unknown as WorkflowEvent;

  // 将上次非 collect_partial 吸收的失败步骤重置为 pending，允许幂等重试
  const storedState = WorkflowCheckpointRepository.parseState(checkpoint);
  const absorbedErrors = new Set(Object.keys(storedState?.branchErrors ?? {}));
  for (const step of WorkflowStepRunRepository.list(run.id)) {
    if (step.status === "failed" && !absorbedErrors.has(step.stepId)) {
      WorkflowStepRunRepository.resetPending(run.id, step.stepId);
    }
  }

  run.status = "running";
  run.message = "正在从 Checkpoint 恢复";
  WorkflowRunRepository.update(run);
  return executePersistedRun(
    workflow,
    run,
    event,
    {
      chainId: `resume-${run.id}`,
      depth: 0,
      visitedWorkflowIds: [],
    },
    false,
  );
}

/**
 * 统一处理工作流 HITL 审批请求（支持 approval_gate 显式审批门与 T3 崩溃不确定节点对账）：
 * - approve：放行审批门（或重试 T3 不确定节点）并恢复工作流继续执行；
 * - mark_externally_completed：标记 T3 副作用节点已在外部完成并跳过重发，恢复后续节点；
 * - reject：默认中止工作流并标记失败；若 abortRun === false 则跳过该分支并继续汇合执行。
 */
export async function resolveWorkflowApproval(
  approvalId: string,
  decision: ApprovalDecision,
): Promise<ApprovalResolveResult & { workflowRun?: WorkflowRun }> {
  const existing = ApprovalRepository.getById(approvalId);
  if (!existing) {
    return {
      ok: false,
      errorCode: "APPROVAL_NOT_FOUND",
      error: "审批请求不存在",
    };
  }
  if (existing.sourceType !== "workflow_run") {
    return {
      ok: false,
      errorCode: "INTERNAL_ERROR",
      error: "该审批请求不属于工作流运行",
    };
  }

  const run = WorkflowRunRepository.findById(existing.runId);
  const checkpoint = WorkflowCheckpointRepository.find(existing.runId);
  const currentWorkflow = run ? WorkflowRepository.findById(run.workflowId) : null;
  const baseGraph =
    run && checkpoint
      ? (WorkflowVersionRepository.findGraph(run.workflowId, checkpoint.planVersion) ??
          (currentWorkflow ? workflowGraph(currentWorkflow) : null))
      : null;
  const storedState = checkpoint ? WorkflowCheckpointRepository.parseState(checkpoint) : null;
  const effectiveGraph =
    run && baseGraph ? applyStateOverridesToGraph(baseGraph, storedState, run.forkFromStepId) : null;
  const validated = effectiveGraph ? validateWorkflowGraph(effectiveGraph) : null;
  const targetNode = validated?.nodesById.get(existing.stepId) ?? null;
  const event = checkpoint ? (checkpoint.event as unknown as WorkflowEvent) : null;

  // 与创建审批时保持同一目标任务舱口径（节点目标舱 > 触发事件舱 > 运行所属舱 > 触发器默认舱）
  const targetFolderId = resolveApprovalTargetFolderId({
    node: targetNode,
    eventFolderId: event?.folderId ?? null,
    runFolderId: run?.folderId ?? null,
    triggerFolderId: currentWorkflow?.trigger.folderId ?? null,
  });
  const currentStateEtag =
    targetFolderId !== null
      ? FolderRepository.findById(targetFolderId)
        ? computeFolderStateEtag(targetFolderId)
        : null
      : undefined;

  let validateEditedArgs:
    | ((toolName: string, editedArgs: Record<string, unknown>) => { ok: boolean; error?: string })
    | undefined;
  if (
    decision.action === "approve" &&
    decision.editedArgs !== undefined &&
    existing.reasonCode === "PRE_EXEC_SIDE_EFFECT" &&
    targetNode?.type === "mcp_tool" &&
    runtime?.toolRegistry
  ) {
    const mcpCfg = targetNode.config.mcpTool;
    const resolvedMcp = mcpCfg?.serverId && mcpCfg?.toolName
      ? await runtime.toolRegistry.getMcpTool(mcpCfg.serverId, mcpCfg.toolName)
      : await runtime.toolRegistry.getTool(existing.toolName);
    if (!resolvedMcp) {
      return {
        ok: false,
        errorCode: "INVALID_EDITED_ARGS",
        error: `MCP 工具“${existing.toolName}”当前不可用，无法校验修改后的参数`,
      };
    }
    validateEditedArgs = (_toolName, editedArgs) => {
      const check = runtime!.toolRegistry!.validateToolArgs(resolvedMcp.definition, editedArgs);
      return check.ok
        ? { ok: true }
        : { ok: false, error: `修改后的 MCP 工具参数未通过 Schema 校验：${check.errors.join("; ")}` };
    };
  }

  const resolved = ApprovalRepository.resolve(approvalId, decision, currentStateEtag, {
    validateEditedArgs,
  });
  if (!resolved.ok) {
    return resolved;
  }

  const updatedApproval = resolved.approval;
  emitRuntimeEventSafe({
    type: "approval_resolved",
    runId: updatedApproval.runId,
    runKind: "workflow",
    folderId: targetFolderId ?? run?.folderId ?? null,
    stepId: updatedApproval.stepId,
    approvalId: updatedApproval.id,
    status: updatedApproval.status,
    decisionAction: decision.action,
    decisionNote: updatedApproval.decisionNote,
    timestamp: Date.now(),
  });

  if (!run || !checkpoint || !currentWorkflow || !baseGraph || !effectiveGraph || !validated || !event) {
    return { ok: true, approval: updatedApproval, resumed: false };
  }

  const triggerOut =
    storedState?.stepOutputs[validated.triggerNode.id] ??
    initialEnvelope({ ...currentWorkflow, graph: effectiveGraph, version: checkpoint.planVersion }, event);
  const dagState: WorkflowDagSchedulerState = storedState
    ? {
        ...storedState,
        edgeStates: { ...storedState.edgeStates },
        stepOutputs: { [validated.triggerNode.id]: triggerOut, ...storedState.stepOutputs },
      }
    : reconstructDagStateFromSteps(validated, triggerOut, WorkflowStepRunRepository.list(run.id));

  const hasRemainingPending = () =>
    ApprovalRepository.listByRun(run.id).some(
      (item) => item.sourceType === "workflow_run" && item.status === "pending",
    );

  if (decision.action === "approve") {
    const remainingPending = hasRemainingPending();
    if (targetNode?.type === "approval_gate") {
      const gateInput = buildNodeInputEnvelope(
        currentWorkflow,
        validated,
        targetNode,
        dagState,
        checkpoint.context,
      );
      const gateOutput: WorkflowDataEnvelope = {
        ...gateInput,
        meta: {
          ...gateInput.meta,
          lastStepId: targetNode.id,
          lastStepLabel: targetNode.label,
          approvalId: updatedApproval.id,
          approvalStatus: updatedApproval.status,
          decisionNote: updatedApproval.decisionNote,
          ...(decision.editedArgs ? { approvedArgs: decision.editedArgs } : {}),
        },
      };
      WorkflowStepRunRepository.markSucceeded(run.id, targetNode.id, gateOutput, null, {
        latencyMs: 0,
        costUsd: 0,
        nodeConfigHash: computeNodeConfigHash(targetNode),
      });
      dagState.stepOutputs[targetNode.id] = gateOutput;
      for (const edge of validated.outgoingEdges.get(targetNode.id) ?? []) {
        dagState.edgeStates[edge.id] = "active";
      }
      WorkflowCheckpointRepository.saveBoundary(
        run.id,
        gateOutput,
        null,
        remainingPending ? "needs_review" : "running",
        dagState,
      );
    } else {
      // T3 崩溃不确定节点批准重试
      WorkflowStepRunRepository.resetPending(run.id, existing.stepId);
      WorkflowCheckpointRepository.saveBoundary(
        run.id,
        checkpoint.context,
        existing.stepId,
        remainingPending ? "needs_review" : "running",
        dagState,
      );
    }
    if (remainingPending) {
      return {
        ok: true,
        approval: updatedApproval,
        resumed: false,
        workflowRun: run,
      };
    }
    const resumedRun = await resumeWorkflowRun(run.id);
    return {
      ok: true,
      approval: updatedApproval,
      resumed: true,
      workflowRun: resumedRun,
    };
  }

  if (decision.action === "mark_externally_completed") {
    const remainingPending = hasRemainingPending();
    const note = decision.decisionNote?.trim() || "人工核对确认外部副作用已完成，跳过重发";
    const externalOutput: WorkflowDataEnvelope = {
      version: 1,
      data: {
        markedExternallyCompleted: true,
        stepId: existing.stepId,
        note,
      },
      meta: {
        lastStepId: existing.stepId,
        approvalId: updatedApproval.id,
        markedExternallyCompleted: true,
      },
    };
    WorkflowStepRunRepository.markSucceeded(run.id, existing.stepId, externalOutput, null, {
      latencyMs: 0,
      costUsd: 0,
    });
    dagState.stepOutputs[existing.stepId] = externalOutput;
    for (const edge of validated.outgoingEdges.get(existing.stepId) ?? []) {
      dagState.edgeStates[edge.id] = "active";
    }
    WorkflowCheckpointRepository.saveBoundary(
      run.id,
      externalOutput,
      null,
      remainingPending ? "needs_review" : "running",
      dagState,
    );
    if (remainingPending) {
      return {
        ok: true,
        approval: updatedApproval,
        resumed: false,
        workflowRun: run,
      };
    }
    const resumedRun = await resumeWorkflowRun(run.id);
    return {
      ok: true,
      approval: updatedApproval,
      resumed: true,
      workflowRun: resumedRun,
    };
  }

  // decision.action === "reject"
  const rejectReason = decision.decisionNote?.trim() || "人工审批拒绝";
  if (decision.abortRun === false) {
    const remainingPending = hasRemainingPending();
    WorkflowStepRunRepository.markSkipped(run.id, existing.stepId, rejectReason);
    for (const edge of validated.outgoingEdges.get(existing.stepId) ?? []) {
      dagState.edgeStates[edge.id] = "inactive";
    }
    WorkflowCheckpointRepository.saveBoundary(
      run.id,
      checkpoint.context,
      null,
      remainingPending ? "needs_review" : "running",
      dagState,
    );
    if (remainingPending) {
      return {
        ok: true,
        approval: updatedApproval,
        resumed: false,
        workflowRun: run,
      };
    }
    const resumedRun = await resumeWorkflowRun(run.id);
    return {
      ok: true,
      approval: updatedApproval,
      resumed: true,
      workflowRun: resumedRun,
    };
  }

  WorkflowStepRunRepository.markFailed(run.id, existing.stepId, rejectReason, false);
  WorkflowCheckpointRepository.saveBoundary(run.id, checkpoint.context, existing.stepId, "failed", dagState);
  getDb()
    .prepare(
      `UPDATE approval_requests
       SET status = 'expired', decided_at = ?, decision_note = '工作流运行已中止'
       WHERE source_type = 'workflow_run' AND run_id = ? AND status = 'pending';`,
    )
    .run(Date.now(), run.id);
  run.status = "failed";
  run.message = rejectReason;
  run.finishedAt = Date.now();
  WorkflowRunRepository.update(run);
  WorkflowRepository.updateLastResult(run.workflowId, "failed", rejectReason);
  return {
    ok: true,
    approval: updatedApproval,
    resumed: false,
    workflowRun: run,
  };
}

/**
 * Time-Travel Fork / Replay：
 * - 加载源运行、不可变工作流图快照与历史步骤；
 * - 对 fromStepId 的严格上游子图中已成功且 input_hash + node_config_hash 未变的步骤零成本复用（$0 / 0ms）；
 * - 支持覆盖节点配置、模型配置与输入，并支持 dryRunSideEffects 拦截外部副作用。
 */
export async function forkWorkflowRun(input: ForkWorkflowRunInput): Promise<WorkflowRun> {
  const sourceRun = WorkflowRunRepository.findById(input.sourceRunId);
  if (!sourceRun) throw new Error("源工作流运行不存在");
  const sourceCheckpoint = WorkflowCheckpointRepository.find(input.sourceRunId);
  const currentWorkflow = WorkflowRepository.findById(sourceRun.workflowId);
  if (!currentWorkflow) throw new Error("源工作流已不存在，无法分叉回放");

  const planVersion = sourceRun.planVersion ?? sourceCheckpoint?.planVersion ?? currentWorkflow.version;
  const baseGraph =
    WorkflowVersionRepository.findGraph(sourceRun.workflowId, planVersion) ??
    workflowGraph(currentWorkflow);

  const overrideNodeConfigs: Record<string, Record<string, unknown>> | undefined =
    input.overrideNodeConfig ? { [input.fromStepId]: input.overrideNodeConfig } : undefined;

  const tempOverrideState: WorkflowDagSchedulerState = {
    readyQueue: [],
    edgeStates: {},
    stepOutputs: {},
    overrideNodeConfigs,
    modelProfileOverride: input.modelProfileOverride,
  };
  const effectiveGraph = applyStateOverridesToGraph(baseGraph, tempOverrideState, input.fromStepId);
  const validated = validateWorkflowGraph(effectiveGraph);
  if (!validated.nodesById.has(input.fromStepId)) {
    throw new Error(`目标分叉节点不存在：${input.fromStepId}`);
  }

  const workflowForRun: WorkflowRule = {
    ...currentWorkflow,
    graph: effectiveGraph,
    version: planVersion,
  };
  const event: WorkflowEvent = sourceCheckpoint?.event
    ? (sourceCheckpoint.event as unknown as WorkflowEvent)
    : {
        type: sourceRun.triggerType,
        folderId: sourceRun.folderId,
        timestamp: sourceRun.startedAt,
      };

  const sourceState = WorkflowCheckpointRepository.parseState(sourceCheckpoint);
  const triggerOut =
    sourceState?.stepOutputs[validated.triggerNode.id] ?? initialEnvelope(workflowForRun, event);
  const dagState = buildInitialDagState(validated, triggerOut);
  dagState.dryRunSideEffects = Boolean(input.dryRunSideEffects);
  if (overrideNodeConfigs) dagState.overrideNodeConfigs = overrideNodeConfigs;
  if (input.modelProfileOverride !== undefined) {
    dagState.modelProfileOverride = input.modelProfileOverride;
  }
  if (input.overrideInput !== undefined) {
    const overrideEnvelope: WorkflowDataEnvelope =
      isPlainRecord(input.overrideInput) &&
      input.overrideInput.version === 1 &&
      "data" in input.overrideInput
        ? (input.overrideInput as unknown as WorkflowDataEnvelope)
        : {
            version: 1,
            data: input.overrideInput,
            meta: {
              workflowId: workflowForRun.id,
              workflowVersion: planVersion,
              overriddenForStepId: input.fromStepId,
            },
          };
    dagState.overrideInputs = { [input.fromStepId]: overrideEnvelope };
  }

  const upstream = computeUpstreamSubgraph(effectiveGraph, input.fromStepId);
  const sourceSteps = WorkflowStepRunRepository.list(input.sourceRunId);
  const sourceStepById = new Map(sourceSteps.map((step) => [step.stepId, step]));
  const configHashMap = buildConfigHashMap(effectiveGraph);

  const reusedSteps: WorkflowStepRunRecord[] = [];
  const stepStatuses = new Map<string, WorkflowStepStatus>(
    validated.orderedNodes
      .filter((node) => node.type !== "trigger")
      .map((node) => [node.id, "pending" as WorkflowStepStatus]),
  );

  // 按拓扑序检查严格上游节点：已成功且 input_hash + node_config_hash 仍匹配则直接复用
  for (const upstreamId of upstream.orderedNodeIds) {
    const node = validated.nodesById.get(upstreamId);
    if (!node || node.type === "trigger") continue;

    // 先传播由上游 router 产生的死分支
    propagateDeadBranches(validated, dagState.edgeStates, stepStatuses);
    if (stepStatuses.get(node.id) === "skipped") continue;

    const srcStep = sourceStepById.get(node.id);
    if (!srcStep || srcStep.status !== "succeeded" || !srcStep.output) {
      continue;
    }

    const inEdges = validated.incomingEdges.get(node.id) ?? [];
    const hasPendingIn = inEdges.some((edge) => dagState.edgeStates[edge.id] === "pending");
    if (hasPendingIn) continue;

    const currentInput = buildNodeInputEnvelope(workflowForRun, validated, node, dagState, triggerOut);
    const currentInputHash = envelopeHash(currentInput);
    const currentConfigHash = configHashMap[node.id];

    const inputMatches = srcStep.inputHash === currentInputHash;
    const configMatches =
      srcStep.nodeConfigHash === null || srcStep.nodeConfigHash === currentConfigHash;

    if (inputMatches && configMatches) {
      reusedSteps.push(srcStep);
      stepStatuses.set(node.id, "succeeded");
      dagState.stepOutputs[node.id] = srcStep.output;
      const outEdges = validated.outgoingEdges.get(node.id) ?? [];
      if (node.type === "router") {
        const routedPorts = Array.isArray(srcStep.output.meta?.routedPorts)
          ? (srcStep.output.meta!.routedPorts as string[])
          : null;
        for (const edge of outEdges) {
          if (sourceState?.edgeStates[edge.id]) {
            dagState.edgeStates[edge.id] = sourceState.edgeStates[edge.id];
          } else if (routedPorts) {
            dagState.edgeStates[edge.id] = routedPorts.includes(edge.sourcePort)
              ? "active"
              : "inactive";
          } else {
            dagState.edgeStates[edge.id] = "active";
          }
        }
      } else {
        for (const edge of outEdges) {
          dagState.edgeStates[edge.id] = "active";
        }
      }
    }
  }

  // 传播最终死分支并计算初始就绪队列
  const preSkippedIds = propagateDeadBranches(validated, dagState.edgeStates, stepStatuses);
  dagState.readyQueue = computeReadyNodeIds(validated, dagState.edgeStates, stepStatuses, new Set());

  const startedAt = Date.now();
  const forkedRun: WorkflowRun = {
    id: `wfr-fork-${startedAt}-${Math.random().toString(36).slice(2, 7)}`,
    workflowId: workflowForRun.id,
    status: "running",
    triggerType: sourceRun.triggerType,
    folderId: sourceRun.folderId,
    message: `从节点 ${input.fromStepId} 分叉回放`,
    startedAt,
    finishedAt: startedAt,
    planVersion,
    resumedFromRunId: sourceRun.id,
    forkFromStepId: input.fromStepId,
  };

  const executableStepIds = validated.orderedNodes
    .filter((node) => node.type !== "trigger")
    .map((node) => node.id);

  const db = getDb();
  db.exec("BEGIN IMMEDIATE;");
  try {
    WorkflowRunRepository.insert(forkedRun);
    WorkflowStepRunRepository.initialize(forkedRun.id, executableStepIds, configHashMap);
    for (const srcStep of reusedSteps) {
      WorkflowStepRunRepository.insertReused(forkedRun.id, srcStep, configHashMap[srcStep.stepId]);
    }
    for (const skippedId of preSkippedIds) {
      WorkflowStepRunRepository.markSkipped(forkedRun.id, skippedId, null);
    }
    WorkflowCheckpointRepository.create({
      runId: forkedRun.id,
      workflowId: workflowForRun.id,
      planVersion,
      event: event as unknown as Record<string, unknown>,
      context: triggerOut,
      nextStepId: dagState.readyQueue[0] ?? input.fromStepId,
      status: "running",
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: Date.now(),
      stateJson: JSON.stringify(dagState),
      leaseEpoch: 0,
    });
    db.exec("COMMIT;");
  } catch (caught) {
    db.exec("ROLLBACK;");
    throw caught;
  }

  return executePersistedRun(
    workflowForRun,
    forkedRun,
    event,
    {
      chainId: `fork-${forkedRun.id}`,
      depth: 0,
      visitedWorkflowIds: [],
    },
    true,
  );
}

export async function dispatchWorkflowEvent(event: WorkflowEvent, trace: WorkflowTrace): Promise<void> {
  const workflows = WorkflowRepository.list().filter((workflow) => triggerMatches(workflow, event));
  for (const workflow of workflows) {
    if (trace.visitedWorkflowIds.includes(workflow.id)) continue;
    const run = await runWorkflow(workflow.id, event, trace);
    if (run.status === "failed") console.error(`[workflow] ${workflow.name} 执行失败：${run.message}`);
  }
}

export async function runDueScheduledWorkflows(now = Date.now()): Promise<WorkflowRun[]> {
  const due = WorkflowRepository.list().filter((workflow) => {
    if (!workflow.enabled || workflow.trigger.type !== "schedule") return false;
    const intervalMs = Math.max(5, workflow.trigger.intervalMin ?? 60) * 60_000;
    return workflow.lastRun === null || now - workflow.lastRun >= intervalMs;
  });
  const results: WorkflowRun[] = [];
  for (const workflow of due) {
    results.push(
      await runWorkflow(workflow.id, {
        type: "schedule",
        folderId: workflow.trigger.folderId ?? null,
        timestamp: now,
      }),
    );
  }
  return results;
}
