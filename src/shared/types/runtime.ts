// Phase 1 & Phase 2 Frozen Runtime, HITL, MCP, Hybrid Context, Fork & ModelRouter Contracts
// Consumed by src/core/, src/main/, src/preload/, src/renderer/, and tests/

import type { WorkflowCheckpoint, WorkflowRun, WorkflowStepRun, WorkflowStepStatus } from "./index";

// ============ Streaming LLM & Tools ============

export type RiskTier = "T0" | "T1" | "T2" | "T3";

export type ToolProviderKind = "builtin" | "mcp";

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDefinition {
  /** OpenAI-compatible function name: ^[a-zA-Z0-9_-]{1,64}$ */
  name: string;
  /** Optional logical identifier, e.g. builtin:context_search or mcp:github:get_issue */
  id?: string;
  description: string;
  /** JSON Schema for input parameters (validated at runtime with AJV in main/core) */
  inputSchema: Record<string, unknown>;
  providerKind: ToolProviderKind;
  serverId?: string;
  serverSlug?: string;
  riskTier: RiskTier;
  annotations?: ToolAnnotations;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
}

export type StreamEvent =
  | {
      type: "token_delta";
      delta: string;
    }
  | {
      type: "reasoning_delta";
      delta: string;
    }
  | {
      type: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | {
      type: "usage";
      usage: TokenUsage;
    }
  | {
      type: "done";
      finishReason: "stop" | "tool_calls" | "length" | "content_filter" | (string & {}) | null;
      model: string;
      content: string;
      reasoningContent?: string;
      toolCalls: ToolCall[];
      usage?: TokenUsage;
      ttftMs?: number;
      latencyMs?: number;
    };

// ============ Durable Agent Runs & Steps ============

export type AgentRunSource = "heartbeat" | "manual" | "workflow";

export type AgentRunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export type AgentRunStepType =
  | "llm_turn"
  | "tool_call"
  | "approval_gate"
  | "checkpoint";

export type AgentRunStepStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "skipped"
  | "rejected";

export interface AgentRunRecord {
  id: string;
  folderId: string;
  /** 空值表示由心跳在运行时选择该任务舱的下一个 Agent 待办。 */
  todoId: string | null;
  source: AgentRunSource;
  status: AgentRunStatus;
  lockKey: string;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  summary: string | null;
  error: string | null;
  errorCode: string | null;
  model: string | null;
  /** 手动重试时指向原 Run；原记录保持不变，便于审计。 */
  retryOfRunId: string | null;
  leaseOwner: string | null;
  leaseEpoch: number;
  checkpointStepIndex: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  estimatedCostUsd: number;
  parentRunId: string | null;
  forkFromStepIndex: number | null;
}

export interface EnqueueAgentRunInput {
  workflowStepRunId?: string;
  folderId: string;
  todoId?: string | null;
  source: AgentRunSource;
  /** 调度预检确定的互斥资源；当前默认按任务舱互斥。 */
  lockKey?: string;
  retryOfRunId?: string | null;
  model?: string | null;
  parentRunId?: string | null;
  forkFromStepIndex?: number | null;
}

export interface AgentRunStepRecord {
  id: string;
  runId: string;
  stepIndex: number;
  subIndex: number;
  stepType: AgentRunStepType;
  status: AgentRunStepStatus;
  modelProfileId: string | null;
  model: string | null;
  toolCallId: string | null;
  toolName: string | null;
  argsJson: string | null;
  argsHash: string | null;
  idempotencyKey: string | null;
  riskTier: RiskTier | null;
  outputJson: string | null;
  outputRef: string | null;
  error: string | null;
  ttftMs: number | null;
  latencyMs: number | null;
  promptTokens: number;
  completionTokens: number;
  reusedFromRunId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

// ============ HITL Approvals ============

export type ApprovalSourceType = "agent_run" | "workflow_run";

export type ApprovalRiskTier = Extract<RiskTier, "T2" | "T3">;

export type ApprovalReasonCode =
  | "PRE_EXEC_SIDE_EFFECT"
  | "UNCERTAIN_SIDE_EFFECT_ON_CRASH"
  | "EXPLICIT_GATE"
  | "BUDGET_EXCEEDED";

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "marked_completed"
  | "expired";

export interface ApprovalRequestRecord {
  id: string;
  sourceType: ApprovalSourceType;
  runId: string;
  stepId: string;
  iteration: number;
  riskTier: ApprovalRiskTier;
  reasonCode: ApprovalReasonCode;
  toolName: string;
  proposedArgsJson: string;
  approvedArgsJson: string | null;
  argsHash: string;
  previewText: string;
  idempotencyKey: string;
  stateEtag: string | null;
  status: ApprovalStatus;
  decisionNote: string | null;
  createdAt: number;
  decidedAt: number | null;
  expiresAt: number | null;
}

export interface ApprovalDecision {
  action: "approve" | "reject" | "mark_externally_completed";
  editedArgs?: Record<string, unknown>;
  decisionNote?: string;
  abortRun?: boolean;
  forceOverrideEtag?: boolean;
}

export interface ApprovalStateDriftInfo {
  expectedEtag: string | null;
  actualEtag: string | null;
  summary?: string;
  changedFields?: string[];
}

export type ApprovalResolveErrorCode =
  | "APPROVAL_STATE_DRIFT"
  | "APPROVAL_NOT_FOUND"
  | "APPROVAL_ALREADY_DECIDED"
  | "APPROVAL_EXPIRED"
  | "INVALID_EDITED_ARGS"
  | "LOCK_UNAVAILABLE"
  | "INTERNAL_ERROR";

export type ApprovalResolveResult =
  | {
      ok: true;
      approval: ApprovalRequestRecord;
      resumed: boolean;
    }
  | {
      ok: false;
      errorCode: ApprovalResolveErrorCode;
      error: string;
      drift?: ApprovalStateDriftInfo;
    };

// ============ MCP (Model Context Protocol) ============

export type McpTransport = "stdio" | "streamable_http";

export type McpTrustLevel = "untrusted" | "trusted";

export type McpServerStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error"
  | "disabled";

export interface McpToolInfo {
  name: string;
  exposedName: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
}

export interface McpServerConfig {
  name: string;
  slug: string;
  transport: McpTransport;
  command?: string | null;
  args?: string[];
  envAllowlist?: string[];
  cwd?: string | null;
  url?: string | null;
  enabled: boolean;
  trustLevel: McpTrustLevel;
}

export interface McpServerRecord extends McpServerConfig {
  id: string;
  status: McpServerStatus;
  lastError: string | null;
  tools: McpToolInfo[];
  schemaHash: string | null;
  updatedAt: number;
  createdAt: number;
}

// ============ Hybrid Context Engine ============

export type MaterialIndexStatus =
  | "pending"
  | "indexing"
  | "ready"
  | "stale"
  | "missing"
  | "failed";

export interface MaterialIndexStateRecord {
  materialId: string;
  folderId: string;
  contentHash: string | null;
  mtimeMs: number | null;
  byteSize: number | null;
  parserVersion: number;
  chunkCount: number;
  status: MaterialIndexStatus;
  error: string | null;
  lastIndexedAt: number | null;
}

export interface ContextChunkRecord {
  id: string;
  folderId: string;
  materialId: string;
  chunkIndex: number;
  chunkHash: string;
  headingPath: string;
  lineStart: number | null;
  lineEnd: number | null;
  tokenCount: number;
  text: string;
  metadataJson: string | null;
  createdAt: number;
}

export type ContextSearchSource =
  | "hybrid"
  | "fts_trigram"
  | "fts_uni"
  | "like_fallback"
  | "vector";

export interface ContextSearchHit {
  chunkId: string;
  folderId: string;
  materialId: string;
  materialName: string;
  chunkIndex: number;
  headingPath: string;
  lineStart: number | null;
  lineEnd: number | null;
  tokenCount: number;
  text: string;
  score: number;
  lexicalRank?: number | null;
  vectorRank?: number | null;
  source: ContextSearchSource;
  citation: string;
}

export interface ContextPackManifestItem {
  chunkId: string;
  materialId: string;
  materialName: string;
  chunkIndex: number;
  lineStart: number | null;
  lineEnd: number | null;
  tokenCount: number;
  score: number;
  citation: string;
}

export interface ContextPackManifest {
  folderId: string;
  query: string;
  tokenBudget: number;
  usedTokens: number;
  tierTokens: {
    system: number;
    memory: number;
    history: number;
    retrieved: number;
    manifest: number;
  };
  selectedChunks: ContextPackManifestItem[];
  droppedChunkCount: number;
  unpackedMaterialIds: string[];
  degradedMode?: "fts_only" | "like_fallback" | null;
  createdAt: number;
}

export type ContextIndexEvent =
  | {
      type: "material_index_updated";
      folderId: string;
      materialId: string;
      status: MaterialIndexStatus;
      chunkCount: number;
      error?: string | null;
      timestamp: number;
    }
  | {
      type: "folder_reindex_started";
      folderId: string;
      totalMaterials: number;
      timestamp: number;
    }
  | {
      type: "folder_reindex_finished";
      folderId: string;
      indexedCount: number;
      failedCount: number;
      durationMs: number;
      timestamp: number;
    };

// ============ Unified Runtime Events ============

export type RuntimeRunKind = "agent" | "workflow" | "copilot";

export interface RuntimeEventBase {
  runId: string;
  runKind: RuntimeRunKind;
  folderId?: string | null;
  stepId?: string;
  stepIndex?: number;
  iteration?: number;
  timestamp: number;
}

export type RuntimeEvent =
  | (RuntimeEventBase & {
      type: "run_status_changed";
      status: AgentRunStatus | WorkflowRun["status"];
      summary?: string | null;
      error?: string | null;
      errorCode?: string | null;
      usage?: TokenUsage;
      estimatedCostUsd?: number;
    })
  | (RuntimeEventBase & {
      type: "step_started";
      stepType: AgentRunStepType | string;
      model?: string | null;
      toolName?: string | null;
      riskTier?: RiskTier | null;
    })
  | (RuntimeEventBase & {
      type: "token_delta";
      delta: string;
      ttftMs?: number;
    })
  | (RuntimeEventBase & {
      type: "reasoning_delta";
      delta: string;
      ttftMs?: number;
    })
  | (RuntimeEventBase & {
      type: "tool_call_started";
      toolCallId: string;
      toolName: string;
      riskTier: RiskTier;
      argsPreview?: string;
    })
  | (RuntimeEventBase & {
      type: "tool_call_finished";
      toolCallId: string;
      toolName: string;
      status: "succeeded" | "failed" | "rejected" | "skipped";
      latencyMs?: number;
      outputPreview?: string;
      outputRef?: string | null;
      error?: string | null;
    })
  | (RuntimeEventBase & {
      type: "approval_required";
      approval: ApprovalRequestRecord;
    })
  | (RuntimeEventBase & {
      type: "approval_resolved";
      approvalId: string;
      status: ApprovalStatus;
      decisionAction?: ApprovalDecision["action"];
      decisionNote?: string | null;
    })
  | (RuntimeEventBase & {
      type: "step_finished";
      stepType: AgentRunStepType | string;
      status: AgentRunStepStatus | WorkflowStepStatus;
      ttftMs?: number | null;
      latencyMs?: number | null;
      usage?: TokenUsage;
      outputRef?: string | null;
      error?: string | null;
    });

// ============ Phase 2: Workflow Step Records, Run Detail & Time-Travel Fork ============

export interface WorkflowStepRunRecord extends WorkflowStepRun {
  nodeConfigHash: string | null;
  reusedFromRunId: string | null;
  latencyMs: number | null;
  costUsd: number;
}

export interface WorkflowRunDetail {
  run: WorkflowRun;
  steps: WorkflowStepRunRecord[];
  checkpointStatus: WorkflowCheckpoint["status"] | null;
}

export interface ForkWorkflowRunInput {
  sourceRunId: string;
  fromStepId: string;
  overrideInput?: unknown;
  overrideNodeConfig?: Record<string, unknown>;
  modelProfileOverride?: string | null;
  dryRunSideEffects?: boolean;
}

export interface ForkAgentRunInput {
  sourceRunId: string;
  fromStepIndex: number;
  overrideMessage?: string;
  modelProfileOverride?: string | null;
  dryRunSideEffects?: boolean;
}

// ============ Phase 2: ModelRouter, Budget Policy, Usage Ledger & Circuit Breaker ============

export type ModelTier = "fast" | "balanced" | "reasoning";

export interface ModelPricing {
  inputPer1MUsd: number;
  outputPer1MUsd: number;
  cachedInputPer1MUsd?: number;
}

export interface ModelRateLimits {
  maxConcurrency?: number;
  rpm?: number;
  tpm?: number;
}

export type BudgetExceedAction = "downgrade_fast" | "pause_hitl" | "abort";

export interface BudgetPolicy {
  dailyUsdCap: number;
  perRunUsdCap: number;
  perRunTokenCap: number;
  onExceed: BudgetExceedAction;
}

export type UsageRunKind = "agent" | "workflow" | "copilot" | "eval" | "embedding";

export type UsageLedgerStatus = "ok" | "error" | "timeout" | "budget_blocked" | "circuit_open";

export interface LlmUsageLedgerRecord {
  id: string;
  runId: string | null;
  runKind: UsageRunKind;
  stepId: string | null;
  folderId: string | null;
  modelProfileId: string;
  modelResolved: string;
  fallbackFromProfileId: string | null;
  ttftMs: number | null;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
  status: UsageLedgerStatus;
  errorCode: string | null;
  createdAt: number;
}

export interface UsageProfileBreakdown {
  modelProfileId: string;
  modelResolved: string;
  calls: number;
  errorCount: number;
  fallbackCount: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number;
  avgTtftMs: number | null;
  p95LatencyMs: number | null;
}

export interface UsageSummary {
  todaySpendUsd: number;
  sevenDaySpendUsd: number;
  totalTokens: number;
  avgTtftMs: number | null;
  p95LatencyMs: number | null;
  totalCalls: number;
  fallbackCount: number;
  errorCount: number;
  perProfile: UsageProfileBreakdown[];
  dailyUsdCap: number;
}

export type CircuitBreakerState = "closed" | "open" | "half_open";

export interface ModelProfileHealth {
  profileId: string;
  name: string;
  tier: ModelTier;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  cooldownUntil: number | null;
  lastError: string | null;
  callsToday: number;
  costTodayUsd: number;
}

export interface RouterHealthSnapshot {
  profiles: ModelProfileHealth[];
  dailySpendUsd: number;
  dailyUsdCap: number;
  updatedAt: number;
}
