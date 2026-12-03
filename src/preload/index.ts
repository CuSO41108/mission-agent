/**
 * Mission Console · Preload 脚本
 * 通过 contextBridge 暴露白名单 API 给渲染进程
 * 渲染进程只能通过 window.missionConsole.xxx() 调用，无法直接访问 Node
 *
 * 类型导出：export type MissionConsoleApi
 * 渲染器通过 import type 复用，类型零重复
 */
import { contextBridge, ipcRenderer, webUtils } from "electron";

// 用 import type 引入业务类型，preload 不在运行时依赖 renderer
import type {
  TaskFolder,
  IntegrationAdapter,
  IntegrationTarget,
  WorkflowRule,
  Material,
  CreateFolderInput,
  CreateTodoInput,
  UpdateTodoAssignmentInput,
  UpdateTodoInput,
  UpdateAgentConfigInput,
  UpsertIntegrationInput,
  FolderStatus,
  UpsertWorkflowInput,
  WorkflowRun,
  WorkflowStepRun,
  WorkflowRunDetail,
  ForkWorkflowRunInput,
  ForkAgentRunInput,
  UsageSummary,
  RouterHealthSnapshot,
  CopilotModelResult,
  CopilotDraft,
  AgentRunRecord,
  AgentRunStepRecord,
  ApprovalRequestRecord,
  ApprovalDecision,
  ApprovalResolveResult,
  MaterialIndexStateRecord,
  ContextSearchHit,
  ContextPackManifest,
  ContextIndexEvent,
  McpServerConfig,
  McpServerRecord,
  RuntimeEvent,
} from "../shared/types";
import type { AppConfig } from "../core/config";
import type { MaterialAvailabilityItem } from "../core/services/materialAvailability";

const api = {
  // ============ 应用信息 ============
  getVersion: () => ipcRenderer.invoke("app:version") as Promise<string>,
  getPlatform: () => ipcRenderer.invoke("app:platform") as Promise<string>,
  checkForAppUpdate: () => ipcRenderer.invoke("app:update:check") as Promise<{
    currentVersion: string;
    updateAvailable: boolean;
    manifest: { version: string; notes?: { features?: string[]; fixes?: string[] } } | null;
    error: string | null;
  }>,
  installAppUpdate: () => ipcRenderer.invoke("app:update:install") as Promise<
    { ok: true } | { ok: false; error: string }
  >,

  // ============ 设置（旧 API，保留兼容） ============
  getSetting: (key: string) => ipcRenderer.invoke("settings:get", key) as Promise<unknown>,
  setSetting: (key: string, value: unknown) =>
    ipcRenderer.invoke("settings:set", key, value) as Promise<boolean>,

  // ============ 配置（Phase 4） ============
  getConfig: () => ipcRenderer.invoke("config:get") as Promise<AppConfig>,
  setConfig: (partial: Partial<AppConfig>) =>
    ipcRenderer.invoke("config:set", partial) as Promise<AppConfig>,
  testDeepSeek: () =>
    ipcRenderer.invoke("deepseek:test") as Promise<
      | { ok: true; content: string; model: string }
      | { ok: false; error: string }
    >,
  testModelProfile: (profileId: string) =>
    ipcRenderer.invoke("model-profile:test", profileId) as Promise<
      | { ok: true; content: string; model: string }
      | { ok: false; error: string }
    >,
  deleteModelProfile: (profileId: string) =>
    ipcRenderer.invoke("model-profile:delete", profileId) as Promise<AppConfig>,
  analyzeCopilot: (prompt: string) => ipcRenderer.invoke("copilot:analyze", prompt) as Promise<
    | { ok: true; result: CopilotModelResult }
    | { ok: false; error: string }
  >,
  draftCopilot: (prompt: string, baseDraft?: CopilotDraft | null) => ipcRenderer.invoke("copilot:draft", prompt, baseDraft) as Promise<
    | { ok: true; result: CopilotModelResult }
    | { ok: false; error: string }
  >,

  // ============ 数据读取（Phase 3） ============
  getFolders: () => ipcRenderer.invoke("folder:list") as Promise<TaskFolder[]>,
  getFolder: (id: string) => ipcRenderer.invoke("folder:get", id) as Promise<TaskFolder | null>,
  createFolder: (input: CreateFolderInput) =>
    ipcRenderer.invoke("folder:create", input) as Promise<TaskFolder>,
  deleteFolder: (folderId: string) =>
    ipcRenderer.invoke("folder:delete", folderId) as Promise<boolean>,
  getIntegrations: () => ipcRenderer.invoke("integration:list") as Promise<IntegrationAdapter[]>,
  createIntegration: (input: UpsertIntegrationInput) =>
    ipcRenderer.invoke("integration:create", input) as Promise<IntegrationAdapter>,
  updateIntegration: (id: string, input: UpsertIntegrationInput) =>
    ipcRenderer.invoke("integration:update", id, input) as Promise<IntegrationAdapter>,
  deleteIntegration: (id: string) =>
    ipcRenderer.invoke("integration:delete", id) as Promise<boolean>,
  getIntegrationTargets: (id: string) =>
    ipcRenderer.invoke("integration:targets", id) as Promise<IntegrationTarget[]>,
  testIntegration: (id: string, targetId: string) =>
    ipcRenderer.invoke("integration:test", id, targetId) as Promise<IntegrationAdapter | null>,
  getWorkflows: () => ipcRenderer.invoke("workflow:list") as Promise<WorkflowRule[]>,
  createWorkflow: (input: UpsertWorkflowInput) =>
    ipcRenderer.invoke("workflow:create", input) as Promise<WorkflowRule>,
  updateWorkflow: (id: string, input: UpsertWorkflowInput) =>
    ipcRenderer.invoke("workflow:update", id, input) as Promise<WorkflowRule>,
  deleteWorkflow: (id: string) =>
    ipcRenderer.invoke("workflow:delete", id) as Promise<boolean>,
  runWorkflow: (id: string, folderId?: string | null) =>
    ipcRenderer.invoke("workflow:run", id, folderId) as Promise<WorkflowRun>,
  resumeWorkflow: (runId: string) =>
    ipcRenderer.invoke("workflow:resume", runId) as Promise<WorkflowRun>,
  getWorkflowRuns: (id: string) =>
    ipcRenderer.invoke("workflow:runs", id) as Promise<WorkflowRun[]>,
  getWorkflowSteps: (runId: string) =>
    ipcRenderer.invoke("workflow:steps", runId) as Promise<WorkflowStepRun[]>,
  getWorkflowRunDetail: (runId: string) =>
    ipcRenderer.invoke("workflow:getRunDetail", runId) as Promise<WorkflowRunDetail | null>,
  forkWorkflowRun: (input: ForkWorkflowRunInput) =>
    ipcRenderer.invoke("workflow:forkRun", input) as Promise<WorkflowRun>,

  // ============ 写操作（Phase 5） ============
  // folder 状态变更
  setFolderStatus: (folderId: string, status: FolderStatus) =>
    ipcRenderer.invoke("folder:updateStatus", folderId, status) as Promise<TaskFolder | null>,
  // todo 切换完成状态
  createTodo: (folderId: string, input: CreateTodoInput) =>
    ipcRenderer.invoke("todo:create", folderId, input) as Promise<TaskFolder>,
  updateTodo: (folderId: string, todoId: string, input: UpdateTodoInput) =>
    ipcRenderer.invoke("todo:update", folderId, todoId, input) as Promise<TaskFolder>,
  toggleTodo: (folderId: string, todoId: string, done: boolean) =>
    ipcRenderer.invoke("todo:toggle", folderId, todoId, done) as Promise<TaskFolder>,
  updateTodoAssignment: (folderId: string, todoId: string, input: UpdateTodoAssignmentInput) =>
    ipcRenderer.invoke("todo:updateAssignment", folderId, todoId, input) as Promise<TaskFolder>,
  // 添加材料
  addMaterial: (
    folderId: string,
    material: Omit<Material, "id" | "folderId" | "addedAt">,
  ) => ipcRenderer.invoke("material:add", folderId, material) as Promise<Material>,
  updateNoteMaterial: (folderId: string, materialId: string, content: string) =>
    ipcRenderer.invoke("material:updateNote", folderId, materialId, content) as Promise<Material>,
  renameNoteMaterial: (folderId: string, materialId: string, name: string) =>
    ipcRenderer.invoke("material:renameNote", folderId, materialId, name) as Promise<Material>,
  deleteMaterial: (folderId: string, materialId: string) =>
    ipcRenderer.invoke("material:delete", folderId, materialId) as Promise<boolean>,
  checkMaterialAvailability: (folderId: string) =>
    ipcRenderer.invoke("material:checkAvailability", folderId) as Promise<MaterialAvailabilityItem[]>,
  pickMaterialFile: () =>
    ipcRenderer.invoke("file:pickMaterial") as Promise<Array<{ path: string; name: string }>>,
  inspectMaterialFile: (filePath: string) =>
    ipcRenderer.invoke("file:inspectMaterial", filePath) as Promise<
      { ok: true; path: string; name: string } | { ok: false; error: string }
    >,
  getPathForDroppedFile: (file: File) => webUtils.getPathForFile(file),
  openMaterial: (folderId: string, materialId: string) =>
    ipcRenderer.invoke("material:open", folderId, materialId) as Promise<
      { ok: true } | { ok: false; error: string }
    >,
  revealMaterial: (folderId: string, materialId: string) =>
    ipcRenderer.invoke("material:reveal", folderId, materialId) as Promise<
      { ok: true } | { ok: false; error: string }
    >,
  // Agent 开关
  toggleAgent: (folderId: string, enabled: boolean) =>
    ipcRenderer.invoke("agent:toggle", folderId, enabled) as Promise<TaskFolder>,
  updateAgentConfig: (folderId: string, input: UpdateAgentConfigInput) =>
    ipcRenderer.invoke("agent:updateConfig", folderId, input) as Promise<TaskFolder>,
  // Workflow 开关
  toggleWorkflow: (workflowId: string, enabled: boolean) =>
    ipcRenderer.invoke("workflow:toggle", workflowId, enabled) as Promise<WorkflowRule>,

  // ============ 心跳（Phase 5） ============
  // 手动触发一次心跳巡检所有 enabled 舱体
  triggerHeartbeat: () =>
    ipcRenderer.invoke("agent:triggerHeartbeat") as Promise<
      | { ok: true; scanned: number; executed: number; succeeded: number; failed: number }
      | { ok: false; error: string }
    >,
  // 手动触发单个舱体的 Agent
  runAgentOnce: (folderId: string) =>
    ipcRenderer.invoke("agent:runOnce", folderId) as Promise<
      | { ok: true; summary: string }
      | { ok: false; error: string }
    >,
  getSchedulerStatus: () =>
    ipcRenderer.invoke("agent:schedulerStatus") as Promise<{
      scheduled: boolean;
      running: boolean;
      state: "idle" | "running" | "succeeded" | "failed" | "timed_out" | "cancelled";
      intervalMin: number;
      activeRunId: string | null;
      activeRunStartedAt: number | null;
      lastRunFinishedAt: number | null;
      lastError: string | null;
      nextRunAt: number | null;
    }>,
  getAgentRuns: (folderId?: string | null, limit = 50) =>
    ipcRenderer.invoke("agent:runs", folderId, limit) as Promise<AgentRunRecord[]>,
  cancelAgentRun: (runId: string) =>
    ipcRenderer.invoke("agent:cancelRun", runId) as Promise<{ ok: boolean }>,
  retryAgentRun: (runId: string) =>
    ipcRenderer.invoke("agent:retryRun", runId) as Promise<
      { ok: true; run: AgentRunRecord } | { ok: false; error: string }
    >,
  forkAgentRun: (input: ForkAgentRunInput) =>
    ipcRenderer.invoke("agent:forkRun", input) as Promise<{
      ok: boolean;
      run?: AgentRunRecord;
      error?: string;
    }>,

  // ============ Phase 2: ModelRouter 遥测与熔断器 ============
  getUsageSummary: (rangeDays?: number) =>
    ipcRenderer.invoke("router:getUsageSummary", rangeDays) as Promise<UsageSummary>,
  getRouterHealth: () =>
    ipcRenderer.invoke("router:getHealth") as Promise<RouterHealthSnapshot>,
  resetModelCircuitBreaker: (profileId: string) =>
    ipcRenderer.invoke("router:resetCircuitBreaker", profileId) as Promise<RouterHealthSnapshot>,

  // ============ Phase 1: HITL 审批 ============
  listPendingApprovals: () =>
    ipcRenderer.invoke("approval:listPending") as Promise<ApprovalRequestRecord[]>,
  resolveApproval: (approvalId: string, decision: ApprovalDecision) =>
    ipcRenderer.invoke("approval:resolve", approvalId, decision) as Promise<ApprovalResolveResult>,

  // ============ Phase 1: Run Trace 与产物切片 ============
  listRunSteps: (runId: string) =>
    ipcRenderer.invoke("agent:listRunSteps", runId) as Promise<AgentRunStepRecord[]>,
  readArtifactSlice: (refPath: string, offset?: number, limit?: number) =>
    ipcRenderer.invoke("trace:readArtifactSlice", refPath, offset, limit) as Promise<{
      content: string;
      truncated: boolean;
      totalBytes: number;
    }>,

  // ============ Phase 1: 混合上下文索引与检索 ============
  searchFolderContext: (
    folderId: string,
    query: string,
    options?: { limit?: number; tokenBudget?: number },
  ) =>
    ipcRenderer.invoke("context:searchFolder", folderId, query, options) as Promise<{
      hits: ContextSearchHit[];
      manifest?: ContextPackManifest;
    }>,
  getFolderIndexState: (folderId: string) =>
    ipcRenderer.invoke("context:getFolderState", folderId) as Promise<MaterialIndexStateRecord[]>,
  reindexFolder: (folderId: string) =>
    ipcRenderer.invoke("context:reindexFolder", folderId) as Promise<{
      indexed: number;
      failed: number;
    }>,

  // ============ Phase 1: MCP Servers ============
  listMcpServers: () =>
    ipcRenderer.invoke("mcp:listServers") as Promise<McpServerRecord[]>,
  upsertMcpServer: (input: McpServerConfig) =>
    ipcRenderer.invoke("mcp:upsertServer", input) as Promise<McpServerRecord>,
  deleteMcpServer: (id: string) =>
    ipcRenderer.invoke("mcp:deleteServer", id) as Promise<boolean>,
  testMcpServer: (id: string) =>
    ipcRenderer.invoke("mcp:testServer", id) as Promise<{
      ok: boolean;
      toolCount?: number;
      error?: string;
    }>,

  // ============ Agent 事件订阅（主进程主动推送） ============
  /**
   * 订阅 Agent 推送的事件（心跳开始/完成、错误等）
   * 返回 unsubscribe 函数，useEffect 里直接 return 即可自动清理
   */
  onAgentEvent: (callback: (payload: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown) => callback(payload);
    ipcRenderer.on("agent:event", listener);
    return () => { ipcRenderer.removeListener("agent:event", listener); };
  },
  onWorkflowEvent: (callback: (payload: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown) => callback(payload);
    ipcRenderer.on("workflow:event", listener);
    return () => { ipcRenderer.removeListener("workflow:event", listener); };
  },
  onRuntimeEvent: (callback: (event: RuntimeEvent) => void) => {
    const listener = (_event: unknown, payload: RuntimeEvent) => callback(payload);
    ipcRenderer.on("runtime:event", listener);
    return () => { ipcRenderer.removeListener("runtime:event", listener); };
  },
  onContextEvent: (callback: (event: ContextIndexEvent) => void) => {
    const listener = (_event: unknown, payload: ContextIndexEvent) => callback(payload);
    ipcRenderer.on("context:event", listener);
    return () => { ipcRenderer.removeListener("context:event", listener); };
  },
};

// 关键：导出类型给渲染器复用，实现类型零重复
export type MissionConsoleApi = typeof api;

contextBridge.exposeInMainWorld("missionConsole", api);
