// 任务指挥中心 · 共享领域类型定义（核心层、主进程、Preload 与渲染层共用）

import type { RiskTier } from "./runtime";

export type Priority = "critical" | "high" | "medium" | "low";
export type FolderStatus = "active" | "paused" | "done" | "archived";
export type Assignee = "human" | "agent";
export type Actor = "human" | "agent" | "system";
export type MaterialType = "doc" | "link" | "note" | "image" | "file";
export type AgentTaskType =
  | "analysis"
  | "artifact"
  | "follow_up"
  | "material_organize"
  | "material_audit"
  | "progress_summary"
  | "workflow";
export type ArtifactFormat = "markdown" | "text" | "json";
export type AgentStrategy =
  | "follow_up"
  | "material_collect"
  | "progress_sync"
  | "custom";

export interface Todo {
  id: string;
  folderId: string;
  title: string;
  done: boolean;
  dueDate: number | null;
  assignee: Assignee;
  subtasks: Todo[];
  source?: string;
  agentTaskType?: AgentTaskType;
  artifactFormat?: ArtifactFormat;
  workflowId?: string | null;
}

export interface CreateTodoInput {
  title: string;
  dueDate: number | null;
  assignee: Assignee;
  parentId?: string | null;
  source?: string;
  agentTaskType?: AgentTaskType;
  artifactFormat?: ArtifactFormat;
  workflowId?: string | null;
}

export interface UpdateTodoAssignmentInput {
  assignee: Assignee;
  agentTaskType?: AgentTaskType;
  artifactFormat?: ArtifactFormat;
  workflowId?: string | null;
}

export interface UpdateTodoInput {
  title: string;
  dueDate: number | null;
  assignee: Assignee;
  agentTaskType?: AgentTaskType;
  artifactFormat?: ArtifactFormat;
  workflowId?: string | null;
}

export interface Material {
  id: string;
  folderId: string;
  type: MaterialType;
  name: string;
  content: string;
  sourceIntegration?: string;
  addedAt: number;
}

export interface AgentConfig {
  enabled: boolean;
  strategy: AgentStrategy;
  permissions: {
    read: boolean;
    write: boolean;
    notify: boolean;
    create_subtask: boolean;
  };
  lastAction: number | null;
  workflowId?: string | null;
}

export interface UpdateAgentConfigInput {
  strategy?: AgentStrategy;
  permissions?: Partial<AgentConfig["permissions"]>;
  workflowId?: string | null;
}

export interface TimelineEntry {
  id: string;
  folderId: string;
  actor: Actor;
  action: string;
  timestamp: number;
  meta?: Record<string, unknown>;
}

export interface TaskFolder {
  id: string;
  name: string;
  category: string;
  priority: Priority;
  status: FolderStatus;
  deadline: number | null;
  progress: number; // 0-100
  coverColor: string;
  todos: Todo[];
  materials: Material[];
  agentConfig: AgentConfig;
  timeline: TimelineEntry[];
  createdAt: number;
  sourceIntegration?: string;
}

export interface CreateFolderInput {
  name: string;
  category: string;
  priority: Priority;
  deadline: number | null;
  agentEnabled?: boolean;
}

export type IntegrationType =
  | "email"
  | "calendar"
  | "social"
  | "chat"
  | "custom";
export type IntegrationStatus = "connected" | "disconnected" | "error" | "beta";
export type IntegrationAuthType = "none" | "api_key" | "oauth2" | "basic" | "webhook";
export type IntegrationMode = "legacy" | "feishu_webhook" | "feishu_app";
export type IntegrationSecretKey =
  | "apiKey"
  | "clientId"
  | "clientSecret"
  | "username"
  | "password"
  | "token"
  | "webhookUrl";

export interface IntegrationTarget {
  id: string;
  name: string;
  kind: "chat" | "webhook";
}

export interface IntegrationConnectionConfig {
  provider: string;
  account: string;
  endpoint: string;
  imapHost: string;
  imapPort: number | null;
  smtpHost: string;
  smtpPort: number | null;
  webhookUrl: string;
  authType: IntegrationAuthType;
  mode: IntegrationMode;
  targets: IntegrationTarget[];
  secretConfigured: Record<IntegrationSecretKey, boolean>;
}

export interface IntegrationAdapter {
  id: string;
  type: IntegrationType;
  name: string;
  description: string;
  status: IntegrationStatus;
  lastSync: number | null;
  eventsToday: number;
  config: IntegrationConnectionConfig;
}

export interface UpsertIntegrationInput {
  name: string;
  type: IntegrationType;
  description: string;
  config: Omit<IntegrationConnectionConfig, "secretConfigured">;
  /** null 清除已有凭据；空字符串或缺省表示保持不变。 */
  secrets?: Partial<Record<IntegrationSecretKey, string | null>>;
}

export type WorkflowTriggerType =
  | "manual"
  | "schedule"
  | "todo_created"
  | "todo_completed"
  | "material_added"
  | "folder_status_changed";
export type WorkflowConditionField =
  | "folder_id"
  | "folder_priority"
  | "folder_status"
  | "assignee"
  | "keyword"
  | "deadline";
export type WorkflowConditionOperator = "eq" | "neq" | "contains" | "before" | "after";
export type WorkflowActionType =
  | "create_todo"
  | "set_folder_status"
  | "agent"
  | "run_agent"
  | "write_timeline"
  | "notify"
  | "send_feishu_message"
  | "save_artifact"
  | "router"
  | "join"
  | "approval_gate"
  | "mcp_tool";

export interface WorkflowRouterRule {
  port: string;
  field: string;
  op: "eq" | "neq" | "contains" | "gt" | "lt" | "exists";
  value?: string;
}

export interface WorkflowRouterNodeConfig {
  mode: "expression";
  rules: WorkflowRouterRule[];
  defaultPort: string;
}

export interface WorkflowJoinNodeConfig {
  mode: "all" | "any";
  onBranchError: "fail_fast" | "collect_partial";
}

export interface WorkflowApprovalGateNodeConfig {
  title: string;
  riskTier?: RiskTier;
  previewTemplate?: string;
}

export interface WorkflowMcpToolNodeConfig {
  serverId: string;
  toolName: string;
  argsTemplate?: Record<string, unknown>;
}

export interface WorkflowTrigger {
  type: WorkflowTriggerType;
  label: string;
  intervalMin?: number;
  folderId?: string | null;
}

export interface WorkflowCondition {
  id: string;
  field: WorkflowConditionField;
  op: WorkflowConditionOperator;
  value: string;
}

export interface WorkflowAction {
  id: string;
  type: WorkflowActionType;
  label: string;
  config: {
    title?: string;
    assignee?: Assignee;
    status?: FolderStatus;
    message?: string;
    folderId?: string | null;
    agent?: WorkflowAgentNodeConfig;
    artifactName?: string;
    artifactFormat?: ArtifactFormat;
    integrationId?: string | null;
    integrationTargetId?: string | null;
    messageTemplate?: string;
    router?: WorkflowRouterNodeConfig;
    join?: WorkflowJoinNodeConfig;
    approvalGate?: WorkflowApprovalGateNodeConfig;
    mcpTool?: WorkflowMcpToolNodeConfig;
  };
}

/** 工作流节点通过数据边传递统一 JSON 信封。支持 Graph Schema v1 单链路与 v2 DAG。 */
export interface WorkflowDataEnvelope {
  version: 1;
  data: unknown;
  artifacts?: Array<{
    name: string;
    mediaType: string;
    /** 大内容只保存引用；不得把图片 Base64 写入工作流状态。 */
    ref: string;
  }>;
  meta?: Record<string, unknown>;
}

export type WorkflowGraphNodeType =
  | "trigger"
  | "agent"
  | "run_agent"
  | "create_todo"
  | "set_folder_status"
  | "write_timeline"
  | "notify"
  | "send_feishu_message"
  | "save_artifact"
  | "router"
  | "join"
  | "approval_gate"
  | "mcp_tool";

export interface WorkflowAgentNodeConfig {
  modelProfileId: string | null;
  role: string;
  prompt: string;
  inputSource: "previous" | "trigger_materials" | "folder_images" | "selected_materials";
  materialIds?: string[];
  outputFormat: "json" | "markdown" | "text";
  outputSchema?: Record<string, unknown> | null;
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  retryCount?: number;
}

export interface WorkflowGraphNode {
  id: string;
  type: WorkflowGraphNodeType;
  label: string;
  x: number;
  y: number;
  config: WorkflowAction["config"];
}

/** 数据边：表达流转顺序，并将 sourcePort 输出传给 targetPort 输入（支持 v1 线性与 v2 条件/并行分支）。 */
export interface WorkflowDataEdge {
  id: string;
  sourceNodeId: string;
  sourcePort: "output" | "true" | "false" | (string & {});
  targetNodeId: string;
  targetPort: string;
  label?: string;
  kind?: "data";
}

export interface WorkflowGraph {
  schemaVersion: 1 | 2;
  nodes: WorkflowGraphNode[];
  edges: WorkflowDataEdge[];
}

export interface WorkflowNodeLayout {
  id: string;
  kind: "trigger" | "condition" | "action";
  refId: string;
  x: number;
  y: number;
}

export interface WorkflowRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: WorkflowTrigger;
  conditions: WorkflowCondition[];
  actions: WorkflowAction[];
  layout: WorkflowNodeLayout[];
  graph: WorkflowGraph;
  version: number;
  runs: number;
  lastRun: number | null;
  lastStatus: "success" | "failed" | null;
  lastError: string | null;
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  status: "running" | "success" | "failed" | "skipped" | "interrupted";
  triggerType: WorkflowTriggerType;
  folderId: string | null;
  message: string;
  startedAt: number;
  finishedAt: number;
  planVersion?: number;
  resumedFromRunId?: string | null;
  forkFromStepId?: string | null;
}

export type WorkflowStepStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "needs_review";

export interface WorkflowStepRun {
  runId: string;
  stepId: string;
  status: WorkflowStepStatus;
  idempotencyKey: string;
  inputHash: string | null;
  output: WorkflowDataEnvelope | null;
  outputRef: string | null;
  error: string | null;
  attempts: number;
  startedAt: number | null;
  finishedAt: number | null;
  nodeConfigHash?: string | null;
  reusedFromRunId?: string | null;
  latencyMs?: number | null;
  costUsd?: number;
}

export interface WorkflowCheckpoint {
  runId: string;
  workflowId: string;
  planVersion: number;
  event: Record<string, unknown>;
  context: WorkflowDataEnvelope;
  nextStepId: string | null;
  status: "running" | "paused" | "failed" | "completed" | "needs_review";
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  updatedAt: number;
  stateJson?: string | null;
  leaseEpoch?: number;
}

export interface UpsertWorkflowInput {
  name: string;
  enabled: boolean;
  trigger: WorkflowTrigger;
  conditions: WorkflowCondition[];
  actions: WorkflowAction[];
  layout: WorkflowNodeLayout[];
  /** 新编辑器直接提交 graph；旧调用方缺省时由主进程从 actions/layout 转换。 */
  graph?: WorkflowGraph;
}

export interface AgentActivity {
  id: string;
  folderId: string;
  folderName: string;
  action: string;
  type: "sync" | "create" | "notify" | "update" | "warn";
  timestamp: number;
}

export type NotificationType = "info" | "success" | "warn" | "error";

export interface AgentNotification {
  id: string;
  type: NotificationType;
  title: string;
  body?: string;
  folderId?: string;
  source: "agent" | "integration" | "system";
  read: boolean;
  timestamp: number;
}

export interface CopilotReference {
  kind: "folder" | "todo" | "material" | "integration";
  id: string;
  label: string;
  meta?: string; // 例如 "剩余 6h"、"进度 62%"
}

export interface CopilotAction {
  id: string;
  label: string;
  variant: "primary" | "ghost";
  command: string; // 点击后回传给 store 的指令
  done?: boolean;
}

export interface CopilotThinking {
  summary: string; // 折叠时显示
  steps: string[]; // 展开后的推理步骤
}

export interface CopilotMeta {
  model: string;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
}

export type CopilotMode = "local" | "analysis" | "draft";

export interface CopilotFolderDraft {
  kind: "folder";
  summary: string;
  input: CreateFolderInput;
  todos: Array<Pick<CreateTodoInput, "title" | "assignee">>;
}

export interface CopilotWorkflowDraft {
  kind: "workflow";
  summary: string;
  input: UpsertWorkflowInput;
}

export type CopilotDraft = CopilotFolderDraft | CopilotWorkflowDraft;

export interface CopilotModelResult {
  content: string;
  model: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  draft?: CopilotDraft;
}

export interface CopilotMessage {
  id: string;
  role: "user" | "agent";
  content: string;
  timestamp: number;
  // 以下为 agent 消息可选字段
  streaming?: boolean;
  references?: CopilotReference[];
  actions?: CopilotAction[];
  thinking?: CopilotThinking;
  meta?: CopilotMeta;
  draft?: CopilotDraft;
  draftStatus?: "pending" | "applied" | "cancelled" | "failed";
  draftError?: string;
}

export * from "./runtime";
