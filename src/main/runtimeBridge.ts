// Runtime Bridge · Phase 1 主进程运行时桥接层
// 负责：Hybrid ContextEngine、ToolRegistry、32ms 流式事件合帧、11 个 Phase 1 IPC Handler 与安全产物切片读取
// 零 Electron 运行时依赖（仅使用 type import），便于单元测试直接导入验证。

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import type { AppConfig, ModelProfile } from "../core/config";
import {
  createContextEngine,
  createEmbeddingClient,
  type ContextEngine,
  type EmbeddingProvider,
} from "../core/context";
import { agentRunQueue, forkAgentRun } from "../core/agent";
import { mcpClientManager, type McpClientManager } from "../core/mcp/McpClientManager";
import { modelRouter as defaultModelRouter, type ModelRouter } from "../core/models";
import {
  AgentRunStepRepository,
  ApprovalRepository,
  McpServerRepository,
  WorkflowRunRepository,
} from "../core/repositories";
import {
  forkWorkflowRun,
  resolveWorkflowApproval,
} from "../core/workflow/WorkflowEngine";
import { createDefaultToolRegistry, type ToolRegistry } from "../core/tools/ToolRegistry";
import type {
  ApprovalDecision,
  ContextIndexEvent,
  ForkAgentRunInput,
  ForkWorkflowRunInput,
  RuntimeEvent,
} from "../shared/types";

export const DEFAULT_COALESCE_WINDOW_MS = 32;
export const DEFAULT_ARTIFACT_SLICE_LIMIT = 65_536;
export const MAX_ARTIFACT_SLICE_LIMIT = 1_048_576;

export interface IpcMainLike {
  handle: (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ) => void;
}

// ============ Zod IPC 输入校验 Schema ============

const NonEmptyIdSchema = z.string().trim().min(1, "ID 不能为空").max(256);

export const ApprovalDecisionSchema = z.object({
  action: z.enum(["approve", "reject", "mark_externally_completed"]),
  editedArgs: z.record(z.string(), z.unknown()).optional(),
  decisionNote: z.string().max(4000).optional(),
  abortRun: z.boolean().optional(),
  forceOverrideEtag: z.boolean().optional(),
});

export const ReadArtifactSliceInputSchema = z.object({
  refPath: z
    .string()
    .trim()
    .min(1, "refPath 不能为空")
    .refine((value) => !value.includes("\0"), "refPath 包含非法空字符"),
  offset: z.number().int().min(0).default(0),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_ARTIFACT_SLICE_LIMIT)
    .default(DEFAULT_ARTIFACT_SLICE_LIMIT),
});

export const ContextSearchOptionsSchema = z
  .object({
    limit: z.number().int().min(1).max(50).optional(),
    tokenBudget: z.number().int().min(64).max(32_000).optional(),
  })
  .optional();

export const McpServerUpsertSchema = z
  .object({
    id: z.string().trim().min(1).max(256).optional(),
    name: z.string().trim().min(1, "名称不能为空").max(120),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Slug 仅支持小写字母、数字、连字符或下划线（最长 32 位）"),
    transport: z.enum(["stdio", "streamable_http"]),
    command: z.string().trim().max(500).nullable().optional(),
    args: z.array(z.string().max(1000)).max(64).optional(),
    envAllowlist: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "环境变量名必须为合法标识符"),
      )
      .max(64)
      .optional(),
    cwd: z.string().trim().max(1000).nullable().optional(),
    url: z.string().trim().max(2000).nullable().optional(),
    enabled: z.boolean(),
    trustLevel: z.enum(["untrusted", "trusted"]),
  })
  .superRefine((val, ctx) => {
    if (val.transport === "stdio" && !val.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["command"],
        message: "stdio 模式必须填写启动命令",
      });
    }
    if (val.transport === "streamable_http" && !val.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["url"],
        message: "streamable_http 模式必须填写 URL",
      });
    }
  });

// ============ Phase 2 IPC 输入 Schema ============

export const GetRunDetailInputSchema = NonEmptyIdSchema;

export const ForkWorkflowRunInputSchema = z.object({
  sourceRunId: NonEmptyIdSchema,
  fromStepId: NonEmptyIdSchema,
  overrideInput: z.unknown().optional(),
  overrideNodeConfig: z.record(z.string(), z.unknown()).optional(),
  modelProfileOverride: z.string().trim().min(1).max(256).nullable().optional(),
  dryRunSideEffects: z.boolean().optional(),
});

export const ForkAgentRunInputSchema = z.object({
  sourceRunId: NonEmptyIdSchema,
  fromStepIndex: z.number().int().min(0),
  overrideMessage: z.string().max(20_000).optional(),
  modelProfileOverride: z.string().trim().min(1).max(256).nullable().optional(),
  dryRunSideEffects: z.boolean().optional(),
});

export const UsageRangeDaysSchema = z.number().int().min(1).max(365).optional();

// ============ 32ms 流式事件合帧器 ============

type DeltaRuntimeEvent = Extract<
  RuntimeEvent,
  { type: "token_delta" | "reasoning_delta" }
>;

function isDeltaRuntimeEvent(event: RuntimeEvent): event is DeltaRuntimeEvent {
  return event.type === "token_delta" || event.type === "reasoning_delta";
}

export interface RuntimeEventCoalescer {
  push(event: RuntimeEvent): void;
  flush(): void;
  dispose(): void;
}

/**
 * 32ms 帧合并器：
 * - 合并同一 runId/stepId/type 的连续 token_delta / reasoning_delta，避免高频 IPC 阻塞渲染层。
 * - 任何非 delta 事件到达前立即同步 flush 待发送 delta，确保严格的全局与单 Run 事件顺序。
 */
export function createRuntimeEventCoalescer(
  emit: (event: RuntimeEvent) => void,
  windowMs = DEFAULT_COALESCE_WINDOW_MS,
): RuntimeEventCoalescer {
  const safeWindowMs = Math.max(1, Math.floor(windowMs));
  const pending: DeltaRuntimeEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearScheduledTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearScheduledTimer();
    if (pending.length === 0) return;
    const batch = pending.splice(0, pending.length);
    for (const item of batch) {
      try {
        emit(item);
      } catch {
        // 监听器错误不中断后续事件派发
      }
    }
  };

  const scheduleFlush = () => {
    if (timer !== null || disposed) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, safeWindowMs);
    timer.unref?.();
  };

  return {
    push(event: RuntimeEvent): void {
      if (disposed) return;

      if (!isDeltaRuntimeEvent(event)) {
        flush();
        try {
          emit(event);
        } catch {
          // 忽略下游发送异常
        }
        return;
      }

      // 仅当该 runId 最近一条待发送 delta 属于同一 type 与 stepId 时合并，保证单 Run 内顺序不翻转
      let merged = false;
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        const candidate = pending[i];
        if (candidate.runId !== event.runId) continue;
        if (candidate.type === event.type && candidate.stepId === event.stepId) {
          pending[i] = {
            ...candidate,
            delta: candidate.delta + event.delta,
            ttftMs: candidate.ttftMs ?? event.ttftMs,
            timestamp: event.timestamp,
          };
          merged = true;
        }
        break;
      }

      if (!merged) {
        pending.push({ ...event });
      }
      scheduleFlush();
    },

    flush,

    dispose(): void {
      flush();
      disposed = true;
      clearScheduledTimer();
    },
  };
}

// ============ 安全产物切片读取 ============

function normalizeForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInsideRoot(targetPath: string, rootDir: string): boolean {
  const target = normalizeForComparison(targetPath);
  const root = normalizeForComparison(rootDir);
  const rel = path.relative(root, target);
  if (!rel) return false;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../")) {
    return false;
  }
  return !path.isAbsolute(rel);
}

function isPathAllowedByRoots(targetPath: string, allowedRoots: string[]): boolean {
  return allowedRoots.some((root) => root.trim().length > 0 && isPathInsideRoot(targetPath, root));
}

export interface ArtifactSliceResult {
  content: string;
  truncated: boolean;
  totalBytes: number;
}

export interface ReadArtifactSliceOptions {
  allowedRoots: string[];
  offset?: number;
  limit?: number;
}

/**
 * 安全读取 Agent 运行产物/溢出文件切片：
 * 1. 强校验 refPath 必须为绝对路径且经 path.resolve 后位于 stateRoot 或 artifactRoot 之内；
 * 2. 校验真实路径（realpath）同样位于允许根目录内，阻断符号链接逃逸与路径遍历攻击；
 * 3. 使用文件句柄按 (offset, limit) 精准区间读取，绝不将超大文件整包读入内存。
 */
export async function readArtifactSlice(
  rawRefPath: string,
  options: ReadArtifactSliceOptions,
): Promise<ArtifactSliceResult> {
  const parsed = ReadArtifactSliceInputSchema.parse({
    refPath: rawRefPath,
    offset: options.offset ?? 0,
    limit: options.limit ?? DEFAULT_ARTIFACT_SLICE_LIMIT,
  });

  const roots = options.allowedRoots
    .map((root) => root.trim())
    .filter(Boolean)
    .map((root) => path.resolve(root));

  if (roots.length === 0) {
    throw new Error("未配置允许访问的产物根目录");
  }

  // 拒绝相对路径与目录遍历，所有合法 outputRef 均为绝对路径
  if (!path.isAbsolute(parsed.refPath)) {
    throw new Error("拒绝访问：产物路径不在允许的目录范围内");
  }

  const resolvedTarget = path.resolve(parsed.refPath);
  if (!isPathAllowedByRoots(resolvedTarget, roots)) {
    throw new Error("拒绝访问：产物路径不在允许的目录范围内");
  }

  let realTarget: string;
  try {
    realTarget = await fsp.realpath(resolvedTarget);
  } catch {
    throw new Error("产物文件不存在或无法访问");
  }

  const realRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await fsp.realpath(root);
      } catch {
        return root;
      }
    }),
  );

  if (!isPathAllowedByRoots(realTarget, realRoots)) {
    throw new Error("拒绝访问：产物真实路径越出允许的目录范围");
  }

  const handle = await fsp.open(realTarget, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error("目标路径不是普通文件");
    }

    const totalBytes = stats.size;
    if (parsed.offset >= totalBytes) {
      return {
        content: "",
        truncated: false,
        totalBytes,
      };
    }

    const bytesToRead = Math.min(parsed.limit, totalBytes - parsed.offset);
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, parsed.offset);
    const content = buffer.subarray(0, bytesRead).toString("utf8");
    const truncated = parsed.offset + bytesRead < totalBytes;

    return {
      content,
      truncated,
      totalBytes,
    };
  } finally {
    await handle.close();
  }
}

// ============ Embedding Profile 动态解析 ============

export function findEmbeddingModelProfile(config: AppConfig): ModelProfile | null {
  const profiles = config.models?.profiles ?? [];
  for (const profile of profiles) {
    const capabilities = Array.isArray(profile.capabilities)
      ? (profile.capabilities as readonly string[])
      : [];
    if (!capabilities.includes("embedding")) continue;
    if (createEmbeddingClient(profile)) {
      return profile;
    }
  }
  return null;
}

export function resolveEmbeddingProviderFromConfig(
  config: AppConfig,
): EmbeddingProvider | null {
  const profile = findEmbeddingModelProfile(config);
  return profile ? createEmbeddingClient(profile) : null;
}

function embeddingProfileSignature(profile: ModelProfile | null): string {
  if (!profile) return "none";
  return `${profile.id}|${profile.baseUrl}|${profile.model}|${profile.apiKey}`;
}

// ============ RuntimeBridge 装配与生命周期 ============

export interface RuntimeBridgeOptions {
  ipcMain: IpcMain | IpcMainLike;
  getConfig: () => AppConfig;
  getUserDataDir: () => string;
  getArtifactRoot: () => string;
  sendToMainWindow: (channel: string, payload: unknown) => void;
  mcpManager?: McpClientManager;
  /** 测试注入；默认使用全局 modelRouter 单例。 */
  modelRouter?: ModelRouter;
  coalesceWindowMs?: number;
}

export interface RuntimeBridge {
  readonly contextEngine: ContextEngine;
  readonly toolRegistry: ToolRegistry;
  readonly modelRouter: ModelRouter;
  readonly stateRoot: string;
  emitRuntimeEvent: (event: RuntimeEvent) => void;
  refreshEmbeddingProvider: () => void;
  startWatching: (folderId?: string) => void;
  stopWatching: (folderId?: string) => void;
  onMaterialChanged: (folderId: string, materialId: string) => void;
  onMaterialDeleted: (folderId: string) => void;
  dispose: () => void;
}

export function createRuntimeBridge(options: RuntimeBridgeOptions): RuntimeBridge {
  const {
    ipcMain,
    getConfig,
    getUserDataDir,
    getArtifactRoot,
    sendToMainWindow,
    mcpManager = mcpClientManager,
    modelRouter: router = defaultModelRouter,
    coalesceWindowMs = DEFAULT_COALESCE_WINDOW_MS,
  } = options;

  const stateRoot = path.join(getUserDataDir(), "runtime-state");
  try {
    fs.mkdirSync(stateRoot, { recursive: true });
  } catch (err) {
    console.warn("[runtime-bridge] 创建 runtime-state 目录失败：", err);
  }

  let currentEmbeddingProfile = findEmbeddingModelProfile(getConfig());
  let currentEmbeddingSig = embeddingProfileSignature(currentEmbeddingProfile);

  const contextEngine = createContextEngine({
    embeddingProvider: currentEmbeddingProfile
      ? createEmbeddingClient(currentEmbeddingProfile)
      : null,
    onEvent: (event: ContextIndexEvent) => {
      sendToMainWindow("context:event", event);
    },
    onWatcherError: (error, ctx) => {
      console.warn(
        `[context-watcher] 监听异常（dir=${ctx.dir ?? ""}, file=${ctx.filePath ?? ""}）：`,
        error.message,
      );
    },
  });

  const toolRegistry = createDefaultToolRegistry({
    contextSearch: async (folderId, query, tokenBudget) =>
      contextEngine.packContext(folderId, query, { tokenBudget }),
    mcpManager,
  });

  const coalescer = createRuntimeEventCoalescer((event) => {
    sendToMainWindow("runtime:event", event);
  }, coalesceWindowMs);

  // ============ Phase 2：ModelRouter 惰性配置（Settings 变更无需重启即可生效） ============
  router.configure({
    getConfig,
    resolveProfile: (profileId) =>
      getConfig().models?.profiles?.find((profile) => profile.id === profileId) ?? null,
    onBudgetPause: ({ approval, request }) => {
      // 预算超限 pause_hitl：把统一 HITL 审批推送给渲染层（Approval Drawer）
      if (!approval) return;
      coalescer.push({
        type: "approval_required",
        runId: approval.runId,
        runKind: approval.sourceType === "workflow_run" ? "workflow" : "agent",
        folderId: request.folderId ?? null,
        stepId: approval.stepId,
        stepIndex: request.iteration ?? 0,
        approval,
        timestamp: Date.now(),
      });
    },
  });

  // ============ 注册 11 个 Phase 1 + 6 个 Phase 2 IPC Handler ============

  // 1. approval:listPending
  ipcMain.handle("approval:listPending", () => ApprovalRepository.listPending());

  // 2. approval:resolve —— 按 sourceType 统一分发（workflow_run → WorkflowEngine，其余 → AgentRunQueue）
  ipcMain.handle(
    "approval:resolve",
    async (_e, rawApprovalId: unknown, rawDecision: unknown) => {
      const approvalId = NonEmptyIdSchema.parse(rawApprovalId);
      const parsed = ApprovalDecisionSchema.parse(rawDecision);
      const decision: ApprovalDecision = {
        action: parsed.action as ApprovalDecision["action"],
        editedArgs: parsed.editedArgs,
        decisionNote: parsed.decisionNote,
        abortRun: parsed.abortRun,
        forceOverrideEtag: parsed.forceOverrideEtag,
      };
      const approval = ApprovalRepository.getById(approvalId);
      if (approval?.sourceType === "workflow_run") {
        return resolveWorkflowApproval(approvalId, decision);
      }
      return agentRunQueue.resolveApproval(approvalId, decision);
    },
  );

  // 3. agent:listRunSteps
  ipcMain.handle("agent:listRunSteps", (_e, rawRunId: unknown) => {
    const runId = NonEmptyIdSchema.parse(rawRunId);
    return AgentRunStepRepository.listByRun(runId);
  });

  // 4. trace:readArtifactSlice（安全边界校验 + 分片读取）
  ipcMain.handle(
    "trace:readArtifactSlice",
    async (
      _e,
      rawRefPath: unknown,
      rawOffset?: unknown,
      rawLimit?: unknown,
    ) => {
      const parsed = ReadArtifactSliceInputSchema.parse({
        refPath: rawRefPath,
        offset: rawOffset === undefined ? 0 : rawOffset,
        limit: rawLimit === undefined ? DEFAULT_ARTIFACT_SLICE_LIMIT : rawLimit,
      });
      return readArtifactSlice(parsed.refPath, {
        allowedRoots: [stateRoot, getArtifactRoot()],
        offset: parsed.offset,
        limit: parsed.limit,
      });
    },
  );

  // 5. context:searchFolder
  ipcMain.handle(
    "context:searchFolder",
    async (
      _e,
      rawFolderId: unknown,
      rawQuery: unknown,
      rawOptions?: unknown,
    ) => {
      const folderId = NonEmptyIdSchema.parse(rawFolderId);
      const query = z.string().parse(rawQuery).trim();
      const opts = ContextSearchOptionsSchema.parse(rawOptions);
      if (!query) {
        return { hits: [] };
      }
      const packed = await contextEngine.packContext(folderId, query, {
        topK: opts?.limit,
        tokenBudget: opts?.tokenBudget,
      });
      return {
        hits: packed.hits,
        manifest: packed.manifest,
      };
    },
  );

  // 6. context:getFolderState
  ipcMain.handle("context:getFolderState", (_e, rawFolderId: unknown) => {
    const folderId = NonEmptyIdSchema.parse(rawFolderId);
    return contextEngine.getFolderIndexState(folderId).states;
  });

  // 7. context:reindexFolder
  ipcMain.handle("context:reindexFolder", async (_e, rawFolderId: unknown) => {
    const folderId = NonEmptyIdSchema.parse(rawFolderId);
    const result = await contextEngine.indexFolder(folderId, { force: true });
    return {
      indexed: result.indexedCount,
      failed: result.failedCount,
    };
  });

  // 8. mcp:listServers
  ipcMain.handle("mcp:listServers", () => McpServerRepository.list());

  // 9. mcp:upsertServer
  ipcMain.handle("mcp:upsertServer", async (_e, rawInput: unknown) => {
    const parsed = McpServerUpsertSchema.parse(rawInput);
    const saved = McpServerRepository.upsert({
      id: parsed.id,
      name: parsed.name,
      slug: parsed.slug,
      transport: parsed.transport,
      command: parsed.command ?? null,
      args: parsed.args ?? [],
      envAllowlist: parsed.envAllowlist ?? [],
      cwd: parsed.cwd ?? null,
      url: parsed.url ?? null,
      enabled: parsed.enabled,
      trustLevel: parsed.trustLevel,
    });
    // 配置变更或禁用时断开旧会话，确保下次使用最新配置连接
    await mcpManager.disconnectServer(saved.id);
    return McpServerRepository.getById(saved.id) ?? saved;
  });

  // 10. mcp:deleteServer
  ipcMain.handle("mcp:deleteServer", async (_e, rawId: unknown) => {
    const id = NonEmptyIdSchema.parse(rawId);
    await mcpManager.disconnectServer(id);
    return McpServerRepository.delete(id);
  });

  // 11. mcp:testServer
  ipcMain.handle("mcp:testServer", async (_e, rawId: unknown) => {
    const id = NonEmptyIdSchema.parse(rawId);
    const res = await mcpManager.testServerConnection(id);
    return {
      ok: res.ok,
      toolCount: res.tools.length,
      ...(res.error ? { error: res.error } : {}),
    };
  });

  // ============ Phase 2：Fork / Run 详情 / Router 遥测（6 个 IPC Handler） ============

  // 12. workflow:getRunDetail
  ipcMain.handle("workflow:getRunDetail", (_e, rawRunId: unknown) => {
    const runId = GetRunDetailInputSchema.parse(rawRunId);
    return WorkflowRunRepository.getRunDetail(runId);
  });

  // 13. workflow:forkRun
  ipcMain.handle("workflow:forkRun", async (_e, rawInput: unknown) => {
    const parsed = ForkWorkflowRunInputSchema.parse(rawInput);
    const input = parsed as ForkWorkflowRunInput;
    return forkWorkflowRun(input);
  });

  // 14. agent:forkRun（错误收敛为 { ok: false, error }，成功后唤醒队列执行分叉 Run）
  ipcMain.handle("agent:forkRun", (_e, rawInput: unknown) => {
    try {
      const parsed = ForkAgentRunInputSchema.parse(rawInput);
      const input = parsed as ForkAgentRunInput;
      const run = forkAgentRun(input);
      agentRunQueue.notifyRuntimeChanged();
      return { ok: true as const, run };
    } catch (error) {
      const message =
        error instanceof z.ZodError
          ? error.issues.map((issue) => issue.message).join("; ")
          : error instanceof Error
            ? error.message
            : String(error);
      return { ok: false as const, error: message };
    }
  });

  // 15. router:getUsageSummary
  ipcMain.handle("router:getUsageSummary", (_e, rawRangeDays?: unknown) => {
    const rangeDays = UsageRangeDaysSchema.parse(rawRangeDays ?? undefined);
    return router.getUsageSummary(rangeDays);
  });

  // 16. router:getHealth
  ipcMain.handle("router:getHealth", () => router.getHealthSnapshot());

  // 17. router:resetCircuitBreaker
  ipcMain.handle("router:resetCircuitBreaker", (_e, rawProfileId: unknown) => {
    const profileId = NonEmptyIdSchema.parse(rawProfileId);
    return router.resetCircuitBreaker(profileId);
  });

  return {
    contextEngine,
    toolRegistry,
    modelRouter: router,
    stateRoot,

    emitRuntimeEvent(event: RuntimeEvent): void {
      coalescer.push(event);
    },

    refreshEmbeddingProvider(): void {
      const nextProfile = findEmbeddingModelProfile(getConfig());
      const nextSig = embeddingProfileSignature(nextProfile);
      if (nextSig === currentEmbeddingSig) return;
      currentEmbeddingProfile = nextProfile;
      currentEmbeddingSig = nextSig;
      contextEngine.setEmbeddingProvider(
        nextProfile ? createEmbeddingClient(nextProfile) : null,
      );
    },

    startWatching(folderId?: string): void {
      try {
        contextEngine.startWatching(folderId);
      } catch (err) {
        console.warn("[context-watcher] 启动文件监听失败：", err);
      }
    },

    stopWatching(folderId?: string): void {
      try {
        contextEngine.stopWatching(folderId);
      } catch (err) {
        console.warn("[context-watcher] 停止文件监听失败：", err);
      }
    },

    onMaterialChanged(folderId: string, materialId: string): void {
      try {
        contextEngine.startWatching(folderId);
      } catch (err) {
        console.warn("[context-watcher] 刷新任务舱监听失败：", err);
      }
      void contextEngine.indexMaterial(materialId).catch((err) => {
        console.warn(`[context-index] 材料 ${materialId} 异步索引失败：`, err);
      });
    },

    onMaterialDeleted(folderId: string): void {
      contextEngine.invalidateFolderCache(folderId);
      try {
        contextEngine.startWatching(folderId);
      } catch (err) {
        console.warn("[context-watcher] 删除材料后刷新监听失败：", err);
      }
    },

    dispose(): void {
      coalescer.dispose();
      try {
        contextEngine.close();
      } catch (err) {
        console.warn("[context-engine] 关闭失败：", err);
      }
      void mcpManager.disposeAll().catch((err) => {
        console.warn("[mcp] 清理子进程失败：", err);
      });
    },
  };
}
