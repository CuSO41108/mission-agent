// Repository 统一出口 · 便于外部一次性 import
//
// 用法：
//   import { FolderRepository, TodoRepository } from "@/core/repositories";
// 而不是：
//   import { FolderRepository } from "@/core/repositories/folderRepository";

export { FolderRepository, mapFolder } from "./folderRepository";
export { TodoRepository, mapTodo } from "./todoRepository";
export { MaterialRepository, mapMaterial } from "./materialRepository";
export { TimelineRepository, mapTimeline } from "./timelineRepository";
export { AgentConfigRepository, mapAgentConfig } from "./agentConfigRepository";
export { IntegrationRepository, mapIntegration } from "./integrationRepository";
export { WorkflowRepository, WorkflowRunRepository, mapWorkflow } from "./workflowRepository";
export { AgentRunRepository, mapAgentRun } from "./agentRunRepository";
export {
  AgentRunStepRepository,
  mapAgentRunStep,
  type InsertAgentRunStepInput,
  type UpdateAgentRunStepPatch,
} from "./agentRunStepRepository";
export {
  ApprovalRepository,
  mapApprovalRequest,
  canonicalJsonStringify,
  computeArgsHash,
  computeFolderStateEtag,
  type CreatePendingApprovalInput,
  type ResolveApprovalOptions,
} from "./approvalRepository";
export {
  McpServerRepository,
  mapMcpServer,
  type UpsertMcpServerInput,
} from "./mcpServerRepository";
export {
  ContextRepository,
  mapMaterialIndexState,
  mapContextChunk,
  buildSafeLexicalQueries,
  type ReplaceChunkInput,
  type ReplaceChunksResult,
  type ChunkEmbeddingUpsertInput,
  type FolderChunkEmbeddingRow,
  type ContextChunkWithMaterial,
  type LexicalSearchHit,
} from "./contextRepository";
export { UsageLedgerRepository, getLocalMidnightMs } from "./usageLedgerRepository";
export { toBool, toNumberOrNull, parseJson } from "./base";
export type { DbRow } from "./base";
