// Durable ReAct Agent Loop · 流式 Tool-Calling + 步骤级 SQLite 持久化 + HITL 审批暂停/恢复
// 零 Electron 依赖：token_delta / reasoning_delta 仅走内存回调，绝不逐 token 写 SQLite。

import { createHash } from "node:crypto";
import type {
  AgentRunStepRecord,
  ApprovalRequestRecord,
  RiskTier,
  RuntimeEvent,
  StreamEvent,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from "../../shared/types";
import type { DeepSeekConfig } from "../config/defaultConfig";
import {
  chatStream,
  type ChatMessage,
  type ChatOptions,
  type ChatResult,
} from "../config/deepseekClient";
import { DEFAULT_TOOL_TIMEOUT_MS } from "../deadline";
import { AgentRunRepository } from "../repositories/agentRunRepository";
import { AgentRunStepRepository } from "../repositories/agentRunStepRepository";
import {
  ApprovalRepository,
  computeArgsHash,
  computeFolderStateEtag,
} from "../repositories/approvalRepository";
import {
  createDefaultToolRegistry,
  type ToolExecutionResult,
  type ToolRegistry,
} from "../tools/ToolRegistry";
import { withModelCapacity } from "./modelCapacity";
import { extractForkCheckpoint, type ForkCheckpointPayload } from "./agentFork";
import type { ModelRouter, RoutedStreamResult } from "../models/modelRouter";

export const DEFAULT_MAX_STEPS = 12;
export const DEFAULT_MAX_TOOL_CALLS_PER_STEP = 6;
export const DEFAULT_MAX_TOKEN_BUDGET = 32_000;
export const DEFAULT_MAX_WALL_TIME_MS = 300_000;

export type LlmStreamFn = (
  config: DeepSeekConfig,
  messages: ChatMessage[],
  options?: ChatOptions,
) => AsyncGenerator<StreamEvent, ChatResult, void>;

/** AgentLoop 仅依赖 ModelRouter 的流式路由能力，便于测试注入。 */
export type AgentModelRouter = Pick<ModelRouter, "routeChatStream">;

export interface AgentLoopInput {
  runId: string;
  folderId: string;
  todoId?: string | null;
  config: DeepSeekConfig;
  systemPrompt: string;
  userMessage: string;
  toolRegistry?: ToolRegistry;
  artifactRoot?: string;
  stateRoot?: string;
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  ttftTimeoutMs?: number;
  idleChunkTimeoutMs?: number;
  maxTokens?: number;
  modelConcurrency?: number;
  modelCapacityKey?: string;
  maxSteps?: number;
  maxToolCallsPerStep?: number;
  maxTokenBudget?: number;
  maxWallTimeMs?: number;
  toolTimeoutMs?: number;
  /** 若提供，则只暴露指定工具子集（或空数组表示纯文本流式对话）。 */
  allowedToolNames?: string[];
  emitRuntimeEvent?: (event: RuntimeEvent) => void;
  notify?: (payload: { title: string; body: string; folderId: string }) => void;
  streamLlm?: LlmStreamFn;
  /** Phase 2：提供后所有 LLM 流式回合经 ModelRouter（熔断/降级/预算闸门/用量账本）路由。 */
  modelRouter?: AgentModelRouter;
  /** Router 首选模型配置 ID；Fork 的 modelProfileOverride 优先级更高。 */
  modelProfileId?: string | null;
  /** 强制 dry-run：跳过真实 T2/T3 副作用（Fork 的 dryRunSideEffects 同样生效）。 */
  dryRunSideEffects?: boolean;
}

export interface AgentLoopOutcome {
  status: "succeeded" | "waiting_approval" | "failed" | "cancelled";
  content: string;
  model: string;
  usage: TokenUsage;
  estimatedCostUsd: number;
  stepsExecuted: number;
  artifactPaths: string[];
  approval?: ApprovalRequestRecord;
  error?: string;
  errorCode?: string;
}

interface PersistedLlmTurnOutput {
  content: string;
  reasoningContent?: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
}

function makeStepIdempotencyKey(
  runId: string,
  stepIndex: number,
  toolCallId: string,
): string {
  return createHash("sha256")
    .update(`${runId}:${stepIndex}:${toolCallId}`)
    .digest("hex");
}

function estimateCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const lower = model.toLowerCase();
  if (lower.includes("deepseek-reasoner")) {
    return (promptTokens * 0.55 + completionTokens * 2.19) / 1_000_000;
  }
  if (lower.includes("deepseek")) {
    return (promptTokens * 0.27 + completionTokens * 1.1) / 1_000_000;
  }
  return (promptTokens * 0.5 + completionTokens * 1.5) / 1_000_000;
}

function safeParseJsonObject(
  raw: string | null | undefined,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "工具参数必须是 JSON 对象" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      error: `工具参数 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function parseLlmTurnOutput(raw: string | null): PersistedLlmTurnOutput {
  if (!raw) {
    return { content: "", toolCalls: [], finishReason: "stop" };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedLlmTurnOutput>;
    return {
      content: typeof parsed.content === "string" ? parsed.content : "",
      reasoningContent:
        typeof parsed.reasoningContent === "string"
          ? parsed.reasoningContent
          : undefined,
      toolCalls: Array.isArray(parsed.toolCalls) ? parsed.toolCalls : [],
      finishReason: parsed.finishReason ?? null,
    };
  } catch {
    return { content: raw, toolCalls: [], finishReason: "stop" };
  }
}

function buildApprovalPreview(
  toolName: string,
  args: Record<string, unknown>,
  riskTier: RiskTier,
): string {
  const compactArgs = JSON.stringify(args);
  const clipped =
    compactArgs.length > 260 ? `${compactArgs.slice(0, 260)}...` : compactArgs;
  return `[${riskTier}] 准备执行外部/敏感工具 ${toolName}，参数：${clipped}`;
}

function extractArtifactPath(result: ToolExecutionResult): string | null {
  if (
    result.ok &&
    result.output &&
    typeof result.output === "object" &&
    "artifactPath" in result.output &&
    typeof (result.output as { artifactPath?: unknown }).artifactPath === "string"
  ) {
    return (result.output as { artifactPath: string }).artifactPath;
  }
  return null;
}

/**
 * 从持久化 agent_run_steps 重建消息上下文、累计 Token、重复调用计数以及尚未完成的工具步骤。
 */
function reconstructStateFromSteps(
  systemPrompt: string,
  userMessage: string,
  steps: AgentRunStepRecord[],
  forkCheckpoint: ForkCheckpointPayload | null = null,
): {
  messages: ChatMessage[];
  usage: TokenUsage;
  duplicateCounts: Map<string, number>;
  artifactPaths: string[];
  pendingToolSteps: AgentRunStepRecord[];
  lastLlmStepIndex: number;
  lastModel: string | null;
} {
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userMessage },
  ];
  const usage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  const duplicateCounts = new Map<string, number>();
  const artifactPaths: string[] = [];
  let lastModel: string | null = null;

  const byStepIndex = new Map<number, AgentRunStepRecord[]>();
  for (const step of steps) {
    const group = byStepIndex.get(step.stepIndex) ?? [];
    group.push(step);
    byStepIndex.set(step.stepIndex, group);
  }

  const sortedIndices = Array.from(byStepIndex.keys()).sort((a, b) => a - b);
  const forkOverrideMessage = forkCheckpoint?.overrideMessage?.trim() || null;
  let forkOverrideInjected = false;
  let pendingToolSteps: AgentRunStepRecord[] = [];
  let lastLlmStepIndex = -1;

  for (const stepIndex of sortedIndices) {
    // Time-Travel Fork：在分叉点处注入用户覆盖指令，保持其在对话中的时间顺序
    if (
      forkOverrideMessage &&
      !forkOverrideInjected &&
      stepIndex >= (forkCheckpoint?.fromStepIndex ?? 0)
    ) {
      messages.push({ role: "user", content: forkOverrideMessage });
      forkOverrideInjected = true;
    }
    const group = (byStepIndex.get(stepIndex) ?? []).sort(
      (a, b) => a.subIndex - b.subIndex,
    );
    const llmStep = group.find((item) => item.stepType === "llm_turn");
    if (!llmStep || llmStep.status !== "succeeded") {
      // 未完成或中断失败的 llm_turn 不加入历史，确保可从下一个 stepIndex 干净续跑
      continue;
    }

    lastLlmStepIndex = stepIndex;
    if (llmStep.model) lastModel = llmStep.model;
    usage.promptTokens += llmStep.promptTokens;
    usage.completionTokens += llmStep.completionTokens;
    usage.totalTokens += llmStep.promptTokens + llmStep.completionTokens;

    const llmOutput = parseLlmTurnOutput(llmStep.outputJson);
    messages.push({
      role: "assistant",
      content:
        llmOutput.content || (llmOutput.toolCalls.length > 0 ? null : ""),
      ...(llmOutput.toolCalls.length > 0
        ? { tool_calls: llmOutput.toolCalls }
        : {}),
      ...(llmOutput.reasoningContent
        ? { reasoning_content: llmOutput.reasoningContent }
        : {}),
    });

    const toolSteps = group.filter((item) => item.stepType === "tool_call");
    const unfinishedInRound: AgentRunStepRecord[] = [];

    for (const toolStep of toolSteps) {
      if (
        toolStep.status === "succeeded" ||
        toolStep.status === "failed" ||
        toolStep.status === "rejected" ||
        toolStep.status === "skipped"
      ) {
        if (toolStep.toolName && toolStep.argsHash && toolStep.status === "succeeded") {
          const dupKey = `${toolStep.toolName}:${toolStep.argsHash}`;
          duplicateCounts.set(dupKey, (duplicateCounts.get(dupKey) ?? 0) + 1);
        }
        if (toolStep.toolName === "builtin__artifact_write" && toolStep.outputJson) {
          try {
            const parsed = JSON.parse(toolStep.outputJson) as { artifactPath?: string };
            if (parsed.artifactPath) artifactPaths.push(parsed.artifactPath);
          } catch {
            // ignore
          }
        }
        messages.push({
          role: "tool",
          tool_call_id: toolStep.toolCallId ?? toolStep.id,
          name: toolStep.toolName ?? "unknown_tool",
          content:
            toolStep.outputJson ??
            JSON.stringify({
              error: toolStep.error ?? `tool ${toolStep.status}`,
            }),
        });
      } else {
        unfinishedInRound.push(toolStep);
      }
    }

    if (unfinishedInRound.length > 0) {
      pendingToolSteps = unfinishedInRound;
    }
  }

  if (forkOverrideMessage && !forkOverrideInjected) {
    messages.push({ role: "user", content: forkOverrideMessage });
    forkOverrideInjected = true;
  }

  return {
    messages,
    usage,
    duplicateCounts,
    artifactPaths,
    pendingToolSteps,
    lastLlmStepIndex,
    lastModel,
  };
}

/**
 * 执行 Durable ReAct Agent Loop：
 * - 自动从 agent_run_steps 重建历史，支持 HITL 暂停恢复与崩溃后断点续跑而不丢失已完成步骤。
 * - T0 只读工具并发（Promise.allSettled），T1 本地写入串行，T2/T3 原子暂停进入 approval_requests 并释放锁。
 * - 强制执行 maxSteps / maxToolCallsPerStep / maxTokenBudget / maxWallTimeMs / duplicate call 防死循环。
 */
export async function runAgentLoop(
  input: AgentLoopInput,
): Promise<AgentLoopOutcome> {
  const wallStart = Date.now();
  const maxSteps = input.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxToolCallsPerStep =
    input.maxToolCallsPerStep ?? DEFAULT_MAX_TOOL_CALLS_PER_STEP;
  const maxTokenBudget = input.maxTokenBudget ?? DEFAULT_MAX_TOKEN_BUDGET;
  const maxWallTimeMs = input.maxWallTimeMs ?? DEFAULT_MAX_WALL_TIME_MS;
  const deadline = wallStart + maxWallTimeMs;
  const toolTimeoutMs = input.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const wallTimeout = {
    error: `Agent 执行超过最大时长限制（${maxWallTimeMs}ms）`,
    errorCode: "WALL_TIME_EXCEEDED",
  };
  let timeoutFailure: { error: string; errorCode: string } | undefined;
  const stopped = () => input.signal?.aborted || timeoutFailure !== undefined || Date.now() >= deadline;
  const registry = input.toolRegistry ?? createDefaultToolRegistry();
  const streamFn = input.streamLlm ?? chatStream;

  const emit = (event: RuntimeEvent) => {
    try {
      input.emitRuntimeEvent?.(event);
    } catch {
      // 事件监听异常不得中断核心运行
    }
  };

  const allTools = await registry.listTools({ folderId: input.folderId });
  const availableTools: ToolDefinition[] =
    input.allowedToolNames !== undefined
      ? allTools.filter((tool) => input.allowedToolNames!.includes(tool.name))
      : allTools;
  const toolDefByName = new Map(availableTools.map((t) => [t.name, t]));

  const existingSteps = AgentRunStepRepository.listByRun(input.runId);
  // 预算审批通过后，ApprovalResolver 会把被预算闸门拦截的 llm_turn 置为 pending；
  // 该回合从未产生输出，续跑时以全新 llm_turn 重试，故将其收敛为 failed 避免 Trace 悬挂。
  for (const stale of existingSteps) {
    if (stale.stepType === "llm_turn" && stale.status === "pending") {
      AgentRunStepRepository.update(stale.id, {
        status: "failed",
        error: "预算审批已放行，本回合将以新步骤重试",
        finishedAt: Date.now(),
      });
    }
  }
  const existingApprovals = ApprovalRepository.listByRun(input.runId);
  const approvedByStepId = new Map<string, ApprovalRequestRecord>();
  for (const apr of existingApprovals) {
    if (apr.status === "approved") {
      approvedByStepId.set(apr.stepId, apr);
    }
  }

  const forkCheckpoint = extractForkCheckpoint(existingSteps);
  const dryRunSideEffects =
    Boolean(input.dryRunSideEffects) || Boolean(forkCheckpoint?.dryRunSideEffects);
  const routerProfileId =
    forkCheckpoint?.modelProfileOverride ?? input.modelProfileId ?? null;
  const budgetOverrideApproved = existingApprovals.some(
    (apr) => apr.reasonCode === "BUDGET_EXCEEDED" && apr.status === "approved",
  );

  const state = reconstructStateFromSteps(
    input.systemPrompt,
    input.userMessage,
    existingSteps,
    forkCheckpoint,
  );
  const messages = state.messages;
  const totalUsage: TokenUsage = { ...state.usage };
  let estimatedCostUsd = 0;
  let lastModel = state.lastModel ?? input.config.model;
  let stepsExecuted = 0;

  // 预审批和发送后对账共用一个事务，避免重启时出现已暂停却没有审批单的步骤。
  const pauseTool = (
    step: AgentRunStepRecord,
    args: Record<string, unknown>,
    uncertain?: { error: string; finishedAt: number; latencyMs: number },
  ): ApprovalRequestRecord => {
    const toolName = step.toolName ?? "unknown_tool";
    const riskTier = uncertain || step.riskTier === "T3" ? "T3" : "T2";
    const summary = uncertain ? `等待人工核对：${toolName}` : `等待人工审批：${toolName}`;
    const proposedArgsJson = JSON.stringify(args);
    const argsHash = computeArgsHash(args);
    const idempotencyKey = step.idempotencyKey ??
      makeStepIdempotencyKey(input.runId, step.stepIndex, step.toolCallId ?? step.id);
    let approval: ApprovalRequestRecord;
    AgentRunRepository.pauseForApproval(input.runId, step.stepIndex, summary, () => {
      AgentRunStepRepository.update(step.id, {
        status: "waiting_approval", argsJson: proposedArgsJson, argsHash, idempotencyKey,
        ...uncertain,
      });
      approval = ApprovalRepository.findPendingByStep("agent_run", input.runId, step.id, step.stepIndex)
        ?? ApprovalRepository.createPending({
          sourceType: "agent_run",
          runId: input.runId,
          stepId: step.id,
          iteration: step.stepIndex,
          riskTier,
          reasonCode: uncertain ? "UNCERTAIN_SIDE_EFFECT_ON_CRASH" : "PRE_EXEC_SIDE_EFFECT",
          toolName,
          proposedArgsJson,
          argsHash,
          previewText: uncertain?.error ?? buildApprovalPreview(toolName, args, riskTier),
          idempotencyKey,
          stateEtag: computeFolderStateEtag(input.folderId),
        });
    });
    emit({
      type: "approval_required", runId: input.runId, runKind: "agent", folderId: input.folderId,
      stepId: step.id, stepIndex: step.stepIndex, approval, timestamp: Date.now(),
    });
    emit({
      type: "run_status_changed", runId: input.runId, runKind: "agent", folderId: input.folderId,
      status: "waiting_approval", summary, timestamp: Date.now(),
    });
    return approval;
  };

  /**
   * 执行单个已持久化的 tool_call 步骤（用于 T0 并发 / T1 串行 / 已批准 T2-T3 恢复）。
   */
  const executeSingleToolStep = async (
    step: AgentRunStepRecord,
    approvedRecord?: ApprovalRequestRecord,
  ): Promise<{
    step: AgentRunStepRecord;
    toolMessage: ChatMessage;
    loopHardAbort?: boolean;
    approval?: ApprovalRequestRecord;
  }> => {
    const toolName = step.toolName ?? "unknown_tool";
    const toolCallId = step.toolCallId ?? step.id;
    const riskTier: RiskTier = step.riskTier ?? "T1";
    const startedAt = Date.now();

    const parsed = safeParseJsonObject(
      approvedRecord?.approvedArgsJson ?? step.argsJson,
    );
    if (parsed.ok === false) {
      const parseError = parsed.error;
      const errorText = JSON.stringify({
        error: parseError,
        errorCode: "INVALID_TOOL_ARGS_JSON",
        hint: "请返回合法 JSON 对象作为工具参数后重试。",
      });
      const updated = AgentRunStepRepository.update(step.id, {
        status: "failed",
        outputJson: errorText,
        error: parseError,
        startedAt,
        finishedAt: Date.now(),
        latencyMs: Date.now() - startedAt,
      })!;
      emit({
        type: "tool_call_finished",
        runId: input.runId,
        runKind: "agent",
        folderId: input.folderId,
        stepId: step.id,
        stepIndex: step.stepIndex,
        toolCallId,
        toolName,
        status: "failed",
        latencyMs: updated.latencyMs ?? 0,
        error: parseError,
        timestamp: Date.now(),
      });
      emit({
        type: "step_finished",
        runId: input.runId,
        runKind: "agent",
        folderId: input.folderId,
        stepId: step.id,
        stepIndex: step.stepIndex,
        stepType: "tool_call",
        status: "failed",
        latencyMs: updated.latencyMs,
        error: parseError,
        timestamp: Date.now(),
      });
      return {
        step: updated,
        toolMessage: {
          role: "tool",
          tool_call_id: toolCallId,
          name: toolName,
          content: errorText,
        },
      };
    }

    const args = (parsed as { ok: true; value: Record<string, unknown> }).value;
    const argsHash = computeArgsHash(args);

    // 重复调用检测（仅对非已人工批准重试步骤生效）
    if (!approvedRecord) {
      const dupKey = `${toolName}:${argsHash}`;
      const priorCount = state.duplicateCounts.get(dupKey) ?? 0;
      const nextCount = priorCount + 1;
      state.duplicateCounts.set(dupKey, nextCount);

      if (nextCount >= 2) {
        const errorMsg = `LOOP_DETECTED: 工具 ${toolName} 使用完全相同的参数已重复调用 ${nextCount} 次，禁止重复无效调用。`;
        const observation = JSON.stringify({
          error: errorMsg,
          errorCode: "LOOP_DETECTED",
          hint: "不要使用相同参数重复调用同一工具；请基于已有观测结果直接总结或调整参数。",
        });
        const updated = AgentRunStepRepository.update(step.id, {
          status: "failed",
          argsHash,
          outputJson: observation,
          error: errorMsg,
          startedAt,
          finishedAt: Date.now(),
          latencyMs: 0,
        })!;
        emit({
          type: "tool_call_finished",
          runId: input.runId,
          runKind: "agent",
          folderId: input.folderId,
          stepId: step.id,
          stepIndex: step.stepIndex,
          toolCallId,
          toolName,
          status: "failed",
          latencyMs: 0,
          error: errorMsg,
          timestamp: Date.now(),
        });
        emit({
          type: "step_finished",
          runId: input.runId,
          runKind: "agent",
          folderId: input.folderId,
          stepId: step.id,
          stepIndex: step.stepIndex,
          stepType: "tool_call",
          status: "failed",
          latencyMs: 0,
          error: errorMsg,
          timestamp: Date.now(),
        });
        return {
          step: updated,
          toolMessage: {
            role: "tool",
            tool_call_id: toolCallId,
            name: toolName,
            content: observation,
          },
          loopHardAbort: nextCount >= 3,
        };
      }
    }

    // Write-Ahead Intent：在执行副作用前落库 status='running'
    AgentRunStepRepository.update(step.id, {
      status: "running",
      argsJson: JSON.stringify(args),
      argsHash,
      startedAt,
      error: null,
    });

    emit({
      type: "step_started",
      runId: input.runId,
      runKind: "agent",
      folderId: input.folderId,
      stepId: step.id,
      stepIndex: step.stepIndex,
      stepType: "tool_call",
      toolName,
      riskTier,
      timestamp: startedAt,
    });
    emit({
      type: "tool_call_started",
      runId: input.runId,
      runKind: "agent",
      folderId: input.folderId,
      stepId: step.id,
      stepIndex: step.stepIndex,
      toolCallId,
      toolName,
      riskTier,
      argsPreview: JSON.stringify(args).slice(0, 240),
      timestamp: startedAt,
    });

    const idempotencyKey =
      step.idempotencyKey ??
      makeStepIdempotencyKey(input.runId, step.stepIndex, toolCallId);

    const remainingMs = Math.max(0, deadline - Date.now());
    const wallCapped = remainingMs <= toolTimeoutMs;
    const timeoutMs = Math.min(toolTimeoutMs, remainingMs);
    const execResult = await registry.executeTool(toolName, args, {
      timeoutMs,
      folderId: input.folderId,
      runId: input.runId,
      stepId: step.id,
      stepIndex: step.stepIndex,
      todoId: input.todoId,
      artifactRoot: input.artifactRoot,
      stateRoot: input.stateRoot,
      idempotencyKey,
      signal: input.signal,
      notify: input.notify,
    });

    const finishedAt = Date.now();
    const latencyMs = finishedAt - startedAt;
    if (execResult.errorCode === "TOOL_TIMEOUT") {
      // 以派发时的预算和实际触发的计时器归因，避免墙钟精度和并发工具收尾影响结果。
      const actualLimit = execResult.timeoutMs ?? timeoutMs;
      timeoutFailure ??= wallCapped && actualLimit === remainingMs
        ? wallTimeout
        : {
            error: `工具 ${toolName} ${execResult.error ?? `调用超时（${actualLimit}ms）`}`,
            errorCode: "TOOL_TIMEOUT",
          };
    }
    if (execResult.errorCode === "UNCERTAIN_SIDE_EFFECT") {
      const approval = pauseTool(step, args, {
        error: execResult.error ?? "请人工核对外部执行结果",
        finishedAt,
        latencyMs,
      });
      return {
        step: AgentRunStepRepository.getById(step.id)!,
        approval,
        toolMessage: { role: "tool", tool_call_id: toolCallId, name: toolName, content: execResult.outputText },
      };
    }
    const stepStatus = execResult.ok ? "succeeded" : "failed";

    const artifactPath = extractArtifactPath(execResult);
    if (artifactPath) {
      state.artifactPaths.push(artifactPath);
    }

    const updated = AgentRunStepRepository.update(step.id, {
      status: stepStatus,
      outputJson: execResult.outputText,
      outputRef: execResult.outputRef ?? null,
      error: execResult.ok ? null : execResult.error ?? "工具执行失败",
      latencyMs,
      finishedAt,
    })!;

    emit({
      type: "tool_call_finished",
      runId: input.runId,
      runKind: "agent",
      folderId: input.folderId,
      stepId: step.id,
      stepIndex: step.stepIndex,
      toolCallId,
      toolName,
      status: stepStatus,
      latencyMs,
      outputPreview: execResult.outputText.slice(0, 300),
      outputRef: execResult.outputRef ?? null,
      error: execResult.ok ? null : execResult.error ?? null,
      timestamp: finishedAt,
    });
    emit({
      type: "step_finished",
      runId: input.runId,
      runKind: "agent",
      folderId: input.folderId,
      stepId: step.id,
      stepIndex: step.stepIndex,
      stepType: "tool_call",
      status: stepStatus,
      latencyMs,
      outputRef: execResult.outputRef ?? null,
      error: execResult.ok ? null : execResult.error ?? null,
      timestamp: finishedAt,
    });

    return {
      step: updated,
      toolMessage: {
        role: "tool",
        tool_call_id: toolCallId,
        name: toolName,
        content: execResult.outputText,
      },
    };
  };

  /**
   * 按风险分级调度一批 tool_call 步骤：
   * - T0 并发执行（Promise.allSettled）
   * - T1 串行执行
   * - T2/T3：若存在匹配的 approved 审批则校验 argsHash 后执行；否则原子暂停并释放资源锁。
   */
  const processToolStepsBatch = async (
    toolSteps: AgentRunStepRecord[],
  ): Promise<
    | { action: "continue" }
    | { action: "paused"; approval: ApprovalRequestRecord }
    | { action: "loop_abort"; error: string }
  > => {
    const t0Steps: AgentRunStepRecord[] = [];
    const t1Steps: AgentRunStepRecord[] = [];
    const gatedSteps: AgentRunStepRecord[] = [];

    for (const step of toolSteps) {
      if (step.status !== "pending" && step.status !== "waiting_approval") {
        continue;
      }
      const tier = step.riskTier ?? "T1";
      if (tier === "T0") t0Steps.push(step);
      else if (tier === "T1") t1Steps.push(step);
      else gatedSteps.push(step);
    }

    const messageBySubIndex = new Map<number, ChatMessage>();
    let loopAbortError: string | null = null;

    // 1. T0 只读并发执行
    if (t0Steps.length > 0) {
      const settled = await Promise.allSettled(
        t0Steps.map((step) => executeSingleToolStep(step)),
      );
      for (let idx = 0; idx < settled.length; idx += 1) {
        const res = settled[idx];
        const step = t0Steps[idx];
        if (res.status === "fulfilled") {
          messageBySubIndex.set(step.subIndex, res.value.toolMessage);
          if (res.value.loopHardAbort) {
            loopAbortError = res.value.step.error ?? "检测到重复工具调用死循环";
          }
        } else {
          const errMsg =
            res.reason instanceof Error ? res.reason.message : String(res.reason);
          const obs = JSON.stringify({ error: errMsg, errorCode: "TOOL_EXECUTION_ERROR" });
          AgentRunStepRepository.update(step.id, {
            status: "failed",
            outputJson: obs,
            error: errMsg,
            finishedAt: Date.now(),
          });
          messageBySubIndex.set(step.subIndex, {
            role: "tool",
            tool_call_id: step.toolCallId ?? step.id,
            name: step.toolName ?? "unknown_tool",
            content: obs,
          });
        }
      }
    }

    // 2. T1 本地写入串行执行
    for (const step of t1Steps) {
      if (stopped()) break;
      const res = await executeSingleToolStep(step);
      messageBySubIndex.set(step.subIndex, res.toolMessage);
      if (res.loopHardAbort) {
        loopAbortError = res.step.error ?? "检测到重复工具调用死循环";
      }
    }

    // 先把已完成的 T0/T1 结果按 subIndex 顺序写入 messages
    const orderedCompleted = Array.from(messageBySubIndex.entries()).sort(
      ([a], [b]) => a - b,
    );
    for (const [, msg] of orderedCompleted) {
      messages.push(msg);
    }

    if (loopAbortError) {
      return { action: "loop_abort", error: loopAbortError };
    }

    // 3. T2/T3 审批闸门处理
    for (const step of gatedSteps) {
      if (stopped()) break;
      const toolName = step.toolName ?? "unknown_tool";
      const toolCallId = step.toolCallId ?? step.id;
      const riskTier: "T2" | "T3" = step.riskTier === "T3" ? "T3" : "T2";

      // Time-Travel Fork dry-run：干净跳过真实 T2/T3 副作用，不创建审批、不调用工具
      if (dryRunSideEffects) {
        const dryRunStartedAt = Date.now();
        const dryRunOutput = JSON.stringify({
          dryRun: true,
          skipped: true,
          toolName,
          riskTier,
          note: `[DryRun] 已跳过 ${riskTier} 副作用工具 ${toolName}`,
        });
        const skipped = AgentRunStepRepository.update(step.id, {
          status: "skipped",
          outputJson: dryRunOutput,
          error: null,
          startedAt: dryRunStartedAt,
          finishedAt: dryRunStartedAt,
          latencyMs: 0,
        });
        emit({
          type: "tool_call_finished",
          runId: input.runId,
          runKind: "agent",
          folderId: input.folderId,
          stepId: step.id,
          stepIndex: step.stepIndex,
          toolCallId,
          toolName,
          status: "skipped",
          latencyMs: 0,
          outputPreview: dryRunOutput.slice(0, 300),
          error: null,
          timestamp: dryRunStartedAt,
        });
        emit({
          type: "step_finished",
          runId: input.runId,
          runKind: "agent",
          folderId: input.folderId,
          stepId: step.id,
          stepIndex: step.stepIndex,
          stepType: "tool_call",
          status: skipped?.status ?? "skipped",
          latencyMs: 0,
          timestamp: dryRunStartedAt,
        });
        messages.push({
          role: "tool",
          tool_call_id: toolCallId,
          name: toolName,
          content: dryRunOutput,
        });
        continue;
      }

      // 若该步骤参数本身未通过 AJV 校验，直接作为错误反馈给 LLM 自修复，无需打扰用户审批
      const parsedArgs = safeParseJsonObject(step.argsJson);
      if (parsedArgs.ok === false) {
        const res = await executeSingleToolStep(step);
        messages.push(res.toolMessage);
        continue;
      }
      const parsedArgsValue = (parsedArgs as { ok: true; value: Record<string, unknown> }).value;
      const toolDef = toolDefByName.get(toolName);
      if (toolDef) {
        const validation = registry.validateToolArgs(toolDef, parsedArgsValue);
        if (!validation.ok) {
          const res = await executeSingleToolStep(step);
          messages.push(res.toolMessage);
          continue;
        }
      }

      const approved = approvedByStepId.get(step.id);
      if (approved && approved.status === "approved") {
        // 核验 argsHash 与已审批参数一致后执行
        const res = await executeSingleToolStep(step, approved);
        if (res.approval) return { action: "paused", approval: res.approval };
        messages.push(res.toolMessage);
        continue;
      }

      return { action: "paused", approval: pauseTool(step, parsedArgsValue) };
    }

    return { action: "continue" };
  };

  // 如果是从 HITL 审批恢复，且上一轮尚有待处理的 tool_call 步骤，先消化完该批步骤！
  if (state.pendingToolSteps.length > 0 && state.lastLlmStepIndex >= 0) {
    const resumeBatch = await processToolStepsBatch(state.pendingToolSteps);
    if (resumeBatch.action === "paused") {
      return {
        status: "waiting_approval",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        approval: resumeBatch.approval,
      };
    }
    if (resumeBatch.action === "loop_abort") {
      return {
        status: "failed",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        error: resumeBatch.error,
        errorCode: "LOOP_DETECTED",
      };
    }
  }

  let completedLlmTurns = existingSteps.filter(
    (s) => s.stepType === "llm_turn" && s.status === "succeeded",
  ).length;

  while (true) {
    if (input.signal?.aborted) {
      return {
        status: "cancelled",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        error: "运行已取消",
        errorCode: "RUN_CANCELLED",
      };
    }

    if (timeoutFailure || Date.now() >= deadline) {
      return {
        status: "failed",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        ...(timeoutFailure ?? wallTimeout),
      };
    }

    if (completedLlmTurns >= maxSteps) {
      return {
        status: "failed",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        error: `Agent 达到最大推理步数限制（${maxSteps} 步）`,
        errorCode: "MAX_STEPS_EXCEEDED",
      };
    }

    if (totalUsage.totalTokens >= maxTokenBudget) {
      return {
        status: "failed",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        error: `Agent 达到单次运行 Token 预算上限（${totalUsage.totalTokens}/${maxTokenBudget}）`,
        errorCode: "BUDGET_EXCEEDED",
      };
    }

    const stepIndex = AgentRunStepRepository.nextStepIndex(input.runId);
    const llmStartedAt = Date.now();
    const llmStep = AgentRunStepRepository.insert({
      runId: input.runId,
      stepIndex,
      subIndex: 0,
      stepType: "llm_turn",
      status: "running",
      model: input.config.model,
      startedAt: llmStartedAt,
    });

    emit({
      type: "step_started",
      runId: input.runId,
      runKind: "agent",
      folderId: input.folderId,
      stepId: llmStep.id,
      stepIndex,
      stepType: "llm_turn",
      model: input.config.model,
      timestamp: llmStartedAt,
    });

    let llmResult: ChatResult;
    let routedMeta: { profileId: string; costUsd: number } | null = null;
    try {
      const consumeStream = async (
        gen: AsyncGenerator<StreamEvent, ChatResult, void>,
      ): Promise<ChatResult> => {
        let firstTokenRecorded = false;
        while (true) {
          const next = await gen.next();
          if (next.done) {
            return next.value as ChatResult;
          }
          const ev = next.value as StreamEvent;
          if (ev.type === "token_delta") {
            const ttft = !firstTokenRecorded
              ? Date.now() - llmStartedAt
              : undefined;
            firstTokenRecorded = true;
            emit({
              type: "token_delta",
              runId: input.runId,
              runKind: "agent",
              folderId: input.folderId,
              stepId: llmStep.id,
              stepIndex,
              delta: ev.delta,
              ...(ttft !== undefined ? { ttftMs: ttft } : {}),
              timestamp: Date.now(),
            });
          } else if (ev.type === "reasoning_delta") {
            const ttft = !firstTokenRecorded
              ? Date.now() - llmStartedAt
              : undefined;
            firstTokenRecorded = true;
            emit({
              type: "reasoning_delta",
              runId: input.runId,
              runKind: "agent",
              folderId: input.folderId,
              stepId: llmStep.id,
              stepIndex,
              delta: ev.delta,
              ...(ttft !== undefined ? { ttftMs: ttft } : {}),
              timestamp: Date.now(),
            });
          }
        }
      };

      const chatOptions: ChatOptions = {
        signal: input.signal,
        timeoutMs: input.requestTimeoutMs,
        ttftTimeoutMs: input.ttftTimeoutMs ?? input.requestTimeoutMs,
        idleChunkTimeoutMs: input.idleChunkTimeoutMs,
        maxTokens: input.maxTokens ?? 2048,
        ...(availableTools.length > 0
          ? { tools: availableTools, toolChoice: "auto" as const }
          : {}),
      };

      if (input.modelRouter) {
        // Phase 2：经 ModelRouter 路由（预算闸门 → 熔断器 → 限速 → 调用 + 账本 + 首 token 前自动降级）
        llmResult = await consumeStream(
          input.modelRouter.routeChatStream(
            {
              profileId: routerProfileId,
              runId: input.runId,
              runKind: "agent",
              stepId: llmStep.id,
              folderId: input.folderId,
              iteration: stepIndex,
              bypassBudgetGate: budgetOverrideApproved,
            },
            messages,
            chatOptions,
            input.streamLlm
              ? (profile, msgs, opts) =>
                  streamFn(profile as unknown as DeepSeekConfig, msgs, opts)
              : undefined,
          ),
        );
        const routed = llmResult as Partial<RoutedStreamResult>;
        if (typeof routed.profileId === "string") {
          routedMeta = { profileId: routed.profileId, costUsd: routed.costUsd ?? 0 };
        }
      } else {
        llmResult = await withModelCapacity(
          input.modelCapacityKey ?? `${input.config.baseUrl}|${input.config.model}`,
          input.modelConcurrency ?? 1,
          async () => consumeStream(streamFn(input.config, messages, chatOptions)),
          input.signal,
        );
      }
    } catch (caught) {
      const finishedAt = Date.now();
      const errMsg = caught instanceof Error ? caught.message : String(caught);

      // 预算闸门：pause_hitl 原子暂停并等待人工审批；abort 直接以 BUDGET_EXCEEDED 失败
      if ((caught as { code?: string } | null)?.code === "BUDGET_EXCEEDED") {
        const budgetErr = caught as { approvalId?: string | null };
        AgentRunStepRepository.update(llmStep.id, {
          status: "failed",
          error: errMsg,
          latencyMs: finishedAt - llmStartedAt,
          finishedAt,
        });
        emit({
          type: "step_finished",
          runId: input.runId,
          runKind: "agent",
          folderId: input.folderId,
          stepId: llmStep.id,
          stepIndex,
          stepType: "llm_turn",
          status: "failed",
          latencyMs: finishedAt - llmStartedAt,
          error: errMsg,
          timestamp: finishedAt,
        });
        const budgetApproval = budgetErr.approvalId
          ? ApprovalRepository.getById(budgetErr.approvalId)
          : null;
        if (budgetApproval) {
          AgentRunRepository.pauseForApproval(input.runId, stepIndex, errMsg);
          emit({
            type: "run_status_changed",
            runId: input.runId,
            runKind: "agent",
            folderId: input.folderId,
            status: "waiting_approval",
            summary: errMsg,
            timestamp: Date.now(),
          });
          return {
            status: "waiting_approval",
            content: "",
            model: lastModel,
            usage: totalUsage,
            estimatedCostUsd,
            stepsExecuted,
            artifactPaths: state.artifactPaths,
            approval: budgetApproval,
          };
        }
        return {
          status: "failed",
          content: "",
          model: lastModel,
          usage: totalUsage,
          estimatedCostUsd,
          stepsExecuted,
          artifactPaths: state.artifactPaths,
          error: errMsg,
          errorCode: "BUDGET_EXCEEDED",
        };
      }
      const cancelled =
        Boolean(input.signal?.aborted) || errMsg.includes("请求已取消");
      const timedOut = errMsg.includes("请求超时");

      AgentRunStepRepository.update(llmStep.id, {
        status: "failed",
        error: errMsg,
        latencyMs: finishedAt - llmStartedAt,
        finishedAt,
      });
      emit({
        type: "step_finished",
        runId: input.runId,
        runKind: "agent",
        folderId: input.folderId,
        stepId: llmStep.id,
        stepIndex,
        stepType: "llm_turn",
        status: "failed",
        latencyMs: finishedAt - llmStartedAt,
        error: errMsg,
        timestamp: finishedAt,
      });

      return {
        status: cancelled ? "cancelled" : "failed",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        error: errMsg,
        errorCode: cancelled
          ? "RUN_CANCELLED"
          : timedOut
            ? "MODEL_TIMEOUT"
            : "MODEL_ERROR",
      };
    }

    const llmFinishedAt = Date.now();
    lastModel = llmResult.model || input.config.model;
    const turnPromptTokens = llmResult.usage?.promptTokens ?? 0;
    const turnCompletionTokens = llmResult.usage?.completionTokens ?? 0;
    const turnCostUsd =
      routedMeta && routedMeta.costUsd > 0
        ? routedMeta.costUsd
        : estimateCostUsd(lastModel, turnPromptTokens, turnCompletionTokens);

    totalUsage.promptTokens += turnPromptTokens;
    totalUsage.completionTokens += turnCompletionTokens;
    totalUsage.totalTokens +=
      llmResult.usage?.totalTokens ?? turnPromptTokens + turnCompletionTokens;
    estimatedCostUsd += turnCostUsd;

    const toolCalls = llmResult.toolCalls ?? [];
    const persistedTurn: PersistedLlmTurnOutput = {
      content: llmResult.content,
      ...(llmResult.reasoningContent
        ? { reasoningContent: llmResult.reasoningContent }
        : {}),
      toolCalls,
      finishReason: llmResult.finishReason ?? null,
    };

    AgentRunStepRepository.update(llmStep.id, {
      status: "succeeded",
      model: lastModel,
      ...(routedMeta ? { modelProfileId: routedMeta.profileId } : {}),
      outputJson: JSON.stringify(persistedTurn),
      ttftMs: llmResult.ttftMs ?? null,
      latencyMs: llmResult.latencyMs ?? llmFinishedAt - llmStartedAt,
      promptTokens: turnPromptTokens,
      completionTokens: turnCompletionTokens,
      finishedAt: llmFinishedAt,
    });
    AgentRunRepository.updateUsage(
      input.runId,
      turnPromptTokens,
      turnCompletionTokens,
      turnCostUsd,
    );
    AgentRunRepository.updateCheckpoint(input.runId, stepIndex);

    emit({
      type: "step_finished",
      runId: input.runId,
      runKind: "agent",
      folderId: input.folderId,
      stepId: llmStep.id,
      stepIndex,
      stepType: "llm_turn",
      status: "succeeded",
      ttftMs: llmResult.ttftMs ?? null,
      latencyMs: llmResult.latencyMs ?? llmFinishedAt - llmStartedAt,
      usage: llmResult.usage,
      timestamp: llmFinishedAt,
    });

    completedLlmTurns += 1;
    stepsExecuted += 1;

    messages.push({
      role: "assistant",
      content: llmResult.content || (toolCalls.length > 0 ? null : ""),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(llmResult.reasoningContent
        ? { reasoning_content: llmResult.reasoningContent }
        : {}),
    });

    // 若没有工具调用，则本轮为最终答复
    if (toolCalls.length === 0) {
      return {
        status: "succeeded",
        content: llmResult.content,
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
      };
    }

    // 为本轮所有 tool_calls 持久化 step_type='tool_call'（含超额截断）
    const persistedToolSteps: AgentRunStepRecord[] = [];
    for (let idx = 0; idx < toolCalls.length; idx += 1) {
      const tc = toolCalls[idx];
      const subIndex = idx + 1;
      const toolName = tc.function.name;
      const toolDef = toolDefByName.get(toolName);
      const riskTier: RiskTier = toolDef?.riskTier ?? "T1";
      const idempotencyKey = makeStepIdempotencyKey(input.runId, stepIndex, tc.id);
      const argsHash = computeArgsHash(tc.function.arguments);

      if (idx >= maxToolCallsPerStep) {
        const skippedMsg = JSON.stringify({
          error: `单轮工具调用数量超过上限（${maxToolCallsPerStep}），已跳过`,
          errorCode: "MAX_TOOL_CALLS_PER_STEP_EXCEEDED",
        });
        const skippedStep = AgentRunStepRepository.insert({
          runId: input.runId,
          stepIndex,
          subIndex,
          stepType: "tool_call",
          status: "skipped",
          toolCallId: tc.id,
          toolName,
          argsJson: tc.function.arguments,
          argsHash,
          idempotencyKey,
          riskTier,
          outputJson: skippedMsg,
          error: `单轮工具调用数量超过上限（${maxToolCallsPerStep}）`,
          startedAt: Date.now(),
          finishedAt: Date.now(),
        });
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: toolName,
          content: skippedMsg,
        });
        emit({
          type: "tool_call_finished",
          runId: input.runId,
          runKind: "agent",
          folderId: input.folderId,
          stepId: skippedStep.id,
          stepIndex,
          toolCallId: tc.id,
          toolName,
          status: "skipped",
          error: skippedStep.error,
          timestamp: Date.now(),
        });
        continue;
      }

      const stepRecord = AgentRunStepRepository.insert({
        runId: input.runId,
        stepIndex,
        subIndex,
        stepType: "tool_call",
        status: "pending",
        toolCallId: tc.id,
        toolName,
        argsJson: tc.function.arguments,
        argsHash,
        idempotencyKey,
        riskTier,
      });
      persistedToolSteps.push(stepRecord);
    }

    const batchOutcome = await processToolStepsBatch(persistedToolSteps);
    if (batchOutcome.action === "paused") {
      return {
        status: "waiting_approval",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        approval: batchOutcome.approval,
      };
    }
    if (batchOutcome.action === "loop_abort") {
      return {
        status: "failed",
        content: "",
        model: lastModel,
        usage: totalUsage,
        estimatedCostUsd,
        stepsExecuted,
        artifactPaths: state.artifactPaths,
        error: batchOutcome.error,
        errorCode: "LOOP_DETECTED",
      };
    }
  }
}
