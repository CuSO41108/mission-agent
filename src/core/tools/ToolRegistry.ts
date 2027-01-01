// Unified Tool Registry · Built-in + MCP 工具注册、风险分级、AJV 校验与大结果落盘溢出
// 零 Electron 依赖；所有动态 JSON Schema 校验仅在 Node/Main 进程运行。

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";
import type {
  ArtifactFormat,
  McpTrustLevel,
  RiskTier,
  TaskFolder,
  Todo,
  ToolAnnotations,
  ToolDefinition,
  ToolProviderKind,
} from "../../shared/types";
import { getDb } from "../db/client";
import { DEFAULT_TOOL_TIMEOUT_MS, OperationTimeoutError, withDeadline } from "../deadline";
import { sendFeishuText, UncertainIntegrationStateError } from "../integrations/feishuConnector";
import { McpClientManager } from "../mcp/McpClientManager";
import { FolderRepository } from "../repositories/folderRepository";
import { MaterialRepository } from "../repositories/materialRepository";
import { TimelineRepository } from "../repositories/timelineRepository";
import { TodoRepository } from "../repositories/todoRepository";
import { getFolderDetail } from "../services/folderService";
import { emitWorkflowEvent } from "../workflow/events";
import {
  commitStagedArtifact,
  discardStagedArtifact,
  prepareMaterialTask,
  stageArtifact,
} from "../agent/materialTask";

export const MAX_INLINE_TOOL_OUTPUT_BYTES = 32 * 1024;
const SPILLOVER_PREVIEW_CHARS = 4096;

export type ContextSearchCallback = (
  folderId: string,
  query: string,
  tokenBudget: number,
) => Promise<unknown>;

export interface ToolExecutionContext {
  folderId: string;
  runId: string;
  stepId: string;
  stepIndex: number;
  todoId?: string | null;
  artifactRoot?: string;
  stateRoot?: string;
  idempotencyKey: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onExternalDispatch?: () => void;
  notify?: (payload: { title: string; body: string; folderId: string }) => void;
}

export interface ToolExecutionResult {
  ok: boolean;
  output: unknown;
  outputText: string;
  outputRef?: string | null;
  truncated?: boolean;
  error?: string;
  errorCode?: string;
  /** 实际触发超时的时限。MCP 内部时限可能短于外层工具时限。 */
  timeoutMs?: number;
  validationErrors?: string[];
}

export interface ToolProvider {
  readonly kind: ToolProviderKind;
  listTools(context?: { folderId?: string }): Promise<ToolDefinition[]> | ToolDefinition[];
  executeTool(
    toolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult>;
}

export interface BuiltinToolProviderOptions {
  contextSearch?: ContextSearchCallback;
}

export interface ToolValidationResult {
  ok: boolean;
  errors: string[];
}

/**
 * 工具风险分级（T0–T3）：
 * - destructiveHint === true -> 强制 T3。
 * - 未信任 MCP Server（trustLevel !== 'trusted'）无论 readOnlyHint 如何，最低强制 T2。
 * - 已信任 MCP Server：openWorldHint -> T2；readOnlyHint -> T0；其余 T1。
 * - Built-in 工具按声明级别（默认只读 T0 / 写入 T1）。
 */
export function classifyToolRiskTier(input: {
  providerKind: ToolProviderKind;
  declaredTier?: RiskTier;
  trustLevel?: McpTrustLevel;
  annotations?: ToolAnnotations;
}): RiskTier {
  if (input.annotations?.destructiveHint === true) {
    return "T3";
  }

  if (input.providerKind === "mcp") {
    if (input.trustLevel !== "trusted") {
      return "T2";
    }
    if (input.annotations?.openWorldHint === true) {
      return "T2";
    }
    if (input.annotations?.readOnlyHint === true) {
      return "T0";
    }
    return input.declaredTier ?? "T1";
  }

  return (
    input.declaredTier ??
    (input.annotations?.readOnlyHint === true ? "T0" : "T1")
  );
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string[] {
  if (!errors || errors.length === 0) return [];
  return errors.map((err) => {
    const loc = err.instancePath ? err.instancePath : "(root)";
    return `${loc}: ${err.message ?? "invalid value"}`;
  });
}

function createAjvInstance(): Ajv {
  const AjvCtor =
    typeof Ajv === "function"
      ? Ajv
      : (Ajv as unknown as { default: typeof Ajv }).default;
  return new AjvCtor({
    allErrors: true,
    strict: false,
  });
}

function safeFileSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "step";
}

function flattenTodos(todos: Todo[]): Todo[] {
  const result: Todo[] = [];
  const visit = (items: Todo[]) => {
    for (const item of items) {
      result.push(item);
      visit(item.subtasks);
    }
  };
  visit(todos);
  return result;
}

function recalculateFolderProgress(folderId: string): void {
  const todos = TodoRepository.listByFolder(folderId);
  const doneCount = todos.filter((item) => item.done).length;
  FolderRepository.updateProgress(
    folderId,
    Math.round((doneCount / Math.max(todos.length, 1)) * 100),
  );
}

function fallbackFolderContextSearch(
  folder: TaskFolder,
  query: string,
  tokenBudget: number,
): {
  mode: "fallback_scan";
  query: string;
  hits: Array<{
    materialId: string;
    materialName: string;
    type: string;
    snippet: string;
    citation: string;
  }>;
} {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter(Boolean);
  const maxChars = Math.max(1000, tokenBudget * 3);
  let usedChars = 0;
  const hits: Array<{
    materialId: string;
    materialName: string;
    type: string;
    snippet: string;
    citation: string;
  }> = [];

  for (const material of folder.materials) {
    let text = "";
    if (material.type === "note") {
      text = material.content;
    } else if (
      material.content &&
      path.isAbsolute(material.content) &&
      /\.(md|txt|json|csv|yaml|yml)$/i.test(material.content)
    ) {
      try {
        if (fs.existsSync(material.content) && fs.statSync(material.content).isFile()) {
          text = fs.readFileSync(material.content, "utf8").slice(0, 64_000);
        }
      } catch {
        text = "";
      }
    }

    const haystack = `${material.name}\n${text}`.toLowerCase();
    const matched =
      terms.length === 0 || terms.some((term) => haystack.includes(term));
    if (!matched) continue;

    const remaining = maxChars - usedChars;
    if (remaining <= 0) break;
    const snippet = (text || material.content || material.name).slice(
      0,
      Math.min(1200, remaining),
    );
    usedChars += snippet.length;
    hits.push({
      materialId: material.id,
      materialName: material.name,
      type: material.type,
      snippet,
      citation: `[cite:${material.id}#0]`,
    });
  }

  return {
    mode: "fallback_scan",
    query,
    hits,
  };
}

const BUILTIN_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "builtin__folder_overview",
    id: "builtin:folder_overview",
    description:
      "读取当前任务舱的完整概况，包括元数据、待办列表、已挂载材料列表及最近时间线（只读）。",
    inputSchema: {
      type: "object",
      properties: {
        includeTimeline: {
          type: "boolean",
          description: "是否包含最近时间线记录，默认 true",
        },
      },
      additionalProperties: false,
    },
    providerKind: "builtin",
    riskTier: "T0",
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "builtin__context_search",
    id: "builtin:context_search",
    description:
      "在当前任务舱的本地材料与索引切片中按关键词/语义检索相关内容，并返回带 [cite] 引用的命中结果（只读）。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: "检索查询词或问题",
        },
        tokenBudget: {
          type: "integer",
          minimum: 256,
          maximum: 24000,
          description: "召回结果的 Token 预算上限，默认 4000",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    providerKind: "builtin",
    riskTier: "T0",
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "builtin__todo_create",
    id: "builtin:todo_create",
    description: "在当前任务舱创建一条新的待办或子任务。",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "待办标题",
        },
        assignee: {
          type: "string",
          enum: ["human", "agent"],
          description: "负责人，默认 human",
        },
        parentId: {
          type: "string",
          description: "可选父待办 ID",
        },
        dueDate: {
          type: ["integer", "null"],
          description: "可选截止时间戳（毫秒）",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    providerKind: "builtin",
    riskTier: "T1",
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "builtin__todo_complete",
    id: "builtin:todo_complete",
    description: "将当前任务舱内指定的待办标记为已完成并重算任务舱进度。",
    inputSchema: {
      type: "object",
      properties: {
        todoId: {
          type: "string",
          minLength: 1,
          description: "要完成的待办 ID",
        },
        note: {
          type: "string",
          description: "可选完成备注（写入时间线）",
        },
      },
      required: ["todoId"],
      additionalProperties: false,
    },
    providerKind: "builtin",
    riskTier: "T1",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "builtin__artifact_write",
    id: "builtin:artifact_write",
    description:
      "使用原子暂存方式在任务舱产物目录写入文档（Markdown/JSON/纯文本）并登记到任务舱材料库。",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: 120,
          description: "产物标题（用于生成文件名）",
        },
        content: {
          type: "string",
          minLength: 1,
          description: "产物正文内容",
        },
        format: {
          type: "string",
          enum: ["markdown", "text", "json"],
          description: "产物格式，默认 markdown",
        },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
    providerKind: "builtin",
    riskTier: "T1",
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "builtin__feishu_send",
    id: "builtin:feishu_send",
    description:
      "通过已配置的飞书适配器向授权目标群发送文本消息（外部副作用，执行前需人工审批）。",
    inputSchema: {
      type: "object",
      properties: {
        integrationId: {
          type: "string",
          minLength: 1,
          description: "飞书集成适配器 ID",
        },
        targetId: {
          type: "string",
          minLength: 1,
          description: "授权目标群 ID 或 webhook",
        },
        text: {
          type: "string",
          minLength: 1,
          maxLength: 20000,
          description: "要发送的文本消息内容",
        },
      },
      required: ["integrationId", "targetId", "text"],
      additionalProperties: false,
    },
    providerKind: "builtin",
    riskTier: "T2",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
  },
];

export class BuiltinToolProvider implements ToolProvider {
  readonly kind: ToolProviderKind = "builtin";
  private contextSearch?: ContextSearchCallback;

  constructor(options: BuiltinToolProviderOptions = {}) {
    this.contextSearch = options.contextSearch;
  }

  setContextSearch(callback: ContextSearchCallback | undefined): void {
    this.contextSearch = callback;
  }

  listTools(): ToolDefinition[] {
    return BUILTIN_TOOL_DEFINITIONS.map((tool) => ({ ...tool }));
  }

  async executeTool(
    toolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const folder = getFolderDetail(context.folderId);
    if (!folder) {
      return {
        ok: false,
        output: { error: "任务舱不存在" },
        outputText: JSON.stringify({ error: "任务舱不存在" }),
        error: "任务舱不存在",
        errorCode: "FOLDER_NOT_FOUND",
      };
    }

    switch (toolName) {
      case "builtin__folder_overview": {
        if (!folder.agentConfig.permissions.read) {
          return this.denied("Agent 缺少读取权限", "AGENT_READ_PERMISSION_REQUIRED");
        }
        const includeTimeline = args.includeTimeline !== false;
        const todos = flattenTodos(folder.todos).map((t) => ({
          id: t.id,
          title: t.title,
          done: t.done,
          assignee: t.assignee,
          agentTaskType: t.agentTaskType,
          dueDate: t.dueDate,
        }));
        const overview = {
          id: folder.id,
          name: folder.name,
          category: folder.category,
          priority: folder.priority,
          status: folder.status,
          progress: folder.progress,
          deadline: folder.deadline,
          todos,
          materials: folder.materials.map((m) => ({
            id: m.id,
            type: m.type,
            name: m.name,
            addedAt: m.addedAt,
          })),
          ...(includeTimeline
            ? {
                recentTimeline: folder.timeline.slice(0, 15).map((e) => ({
                  actor: e.actor,
                  action: e.action,
                  timestamp: e.timestamp,
                })),
              }
            : {}),
        };
        return {
          ok: true,
          output: overview,
          outputText: JSON.stringify(overview),
        };
      }

      case "builtin__context_search": {
        if (!folder.agentConfig.permissions.read) {
          return this.denied("Agent 缺少读取权限", "AGENT_READ_PERMISSION_REQUIRED");
        }
        const query = String(args.query ?? "").trim();
        const tokenBudget = Number(args.tokenBudget ?? 4000);
        const result = this.contextSearch
          ? await this.contextSearch(context.folderId, query, tokenBudget)
          : fallbackFolderContextSearch(folder, query, tokenBudget);
        const outputText =
          typeof result === "string" ? result : JSON.stringify(result);
        return {
          ok: true,
          output: result,
          outputText,
        };
      }

      case "builtin__todo_create": {
        if (!folder.agentConfig.permissions.write) {
          return this.denied("Agent 缺少写入权限", "AGENT_WRITE_PERMISSION_REQUIRED");
        }
        const title = String(args.title ?? "").trim();
        const assignee = args.assignee === "agent" ? "agent" : "human";
        const parentId =
          typeof args.parentId === "string" && args.parentId.trim()
            ? args.parentId.trim()
            : null;
        const dueDate =
          typeof args.dueDate === "number" ? args.dueDate : null;

        const todo: Todo = {
          id: `todo-agent-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          folderId: folder.id,
          title,
          done: false,
          dueDate,
          assignee,
          subtasks: [],
          source: `agent:${context.runId}`,
        };

        const db = getDb();
        db.exec("BEGIN IMMEDIATE;");
        try {
          TodoRepository.insert(todo, parentId);
          recalculateFolderProgress(folder.id);
          TimelineRepository.insert({
            id: `tl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            folderId: folder.id,
            actor: "agent",
            action: `创建待办：${title}`,
            timestamp: Date.now(),
            meta: { runId: context.runId, todoId: todo.id, parentId },
          });
          db.exec("COMMIT;");
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }

        emitWorkflowEvent({
          type: "todo_created",
          folderId: folder.id,
          todoId: todo.id,
          text: todo.title,
          assignee: todo.assignee,
          timestamp: Date.now(),
        });

        const payload = { created: true, todoId: todo.id, title: todo.title, assignee };
        return {
          ok: true,
          output: payload,
          outputText: JSON.stringify(payload),
        };
      }

      case "builtin__todo_complete": {
        if (!folder.agentConfig.permissions.write) {
          return this.denied("Agent 缺少写入权限", "AGENT_WRITE_PERMISSION_REQUIRED");
        }
        const todoId = String(args.todoId ?? "").trim();
        const note = typeof args.note === "string" ? args.note.trim() : "";
        const existing = flattenTodos(folder.todos).find((t) => t.id === todoId);
        if (!existing) {
          return {
            ok: false,
            output: { error: `待办不存在或不属于当前任务舱：${todoId}` },
            outputText: JSON.stringify({
              error: `待办不存在或不属于当前任务舱：${todoId}`,
            }),
            error: `待办不存在或不属于当前任务舱：${todoId}`,
            errorCode: "TODO_NOT_FOUND",
          };
        }

        const db = getDb();
        db.exec("BEGIN IMMEDIATE;");
        try {
          TodoRepository.toggleDone(folder.id, todoId, true);
          recalculateFolderProgress(folder.id);
          TimelineRepository.insert({
            id: `tl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            folderId: folder.id,
            actor: "agent",
            action: note
              ? `完成待办：${existing.title}（${note.slice(0, 100)}）`
              : `完成待办：${existing.title}`,
            timestamp: Date.now(),
            meta: { runId: context.runId, todoId },
          });
          db.exec("COMMIT;");
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }

        emitWorkflowEvent({
          type: "todo_completed",
          folderId: folder.id,
          todoId,
          text: existing.title,
          assignee: existing.assignee,
          timestamp: Date.now(),
        });

        const payload = { completed: true, todoId, title: existing.title };
        return {
          ok: true,
          output: payload,
          outputText: JSON.stringify(payload),
        };
      }

      case "builtin__artifact_write": {
        if (!folder.agentConfig.permissions.write) {
          return this.denied("Agent 缺少写入权限", "AGENT_WRITE_PERMISSION_REQUIRED");
        }
        if (!context.artifactRoot) {
          return this.denied(
            "Agent 产物目录尚未配置",
            "ARTIFACT_STORAGE_NOT_CONFIGURED",
          );
        }
        const title = String(args.title ?? "").trim();
        const content = String(args.content ?? "");
        const format = (args.format as ArtifactFormat | undefined) ?? "markdown";

        const syntheticTodo: Todo = {
          id: context.todoId ?? `artifact-${context.stepId}`,
          folderId: folder.id,
          title,
          done: false,
          dueDate: null,
          assignee: "agent",
          subtasks: [],
          agentTaskType: "artifact",
          artifactFormat: format,
        };
        const task = prepareMaterialTask(folder, syntheticTodo, context.artifactRoot);
        const staged = stageArtifact(folder, task, content);
        let finalized = false;
        const materialId = `m-agent-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

        const db = getDb();
        db.exec("BEGIN IMMEDIATE;");
        try {
          MaterialRepository.insert({
            id: materialId,
            folderId: folder.id,
            type: "doc",
            name: path.basename(staged.outputPath),
            content: staged.outputPath,
            addedAt: Date.now(),
            sourceIntegration: "agent",
          });
          TimelineRepository.insert({
            id: `tl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            folderId: folder.id,
            actor: "agent",
            action: `生成产物：${path.basename(staged.outputPath)}`,
            timestamp: Date.now(),
            meta: { runId: context.runId, artifactPath: staged.outputPath, materialId },
          });
          commitStagedArtifact(staged);
          finalized = true;
          db.exec("COMMIT;");
        } catch (err) {
          db.exec("ROLLBACK;");
          discardStagedArtifact(staged, finalized);
          throw err;
        }

        emitWorkflowEvent({
          type: "material_added",
          folderId: folder.id,
          text: path.basename(staged.outputPath),
          timestamp: Date.now(),
        });

        const payload = {
          written: true,
          materialId,
          artifactPath: staged.outputPath,
          fileName: path.basename(staged.outputPath),
        };
        return {
          ok: true,
          output: payload,
          outputText: JSON.stringify(payload),
        };
      }

      case "builtin__feishu_send": {
        const integrationId = String(args.integrationId ?? "");
        const targetId = String(args.targetId ?? "");
        const text = String(args.text ?? "");
        const sent = await sendFeishuText({
          integrationId,
          targetId,
          text,
          idempotencyKey: context.idempotencyKey,
          signal: context.signal,
          timeoutMs: context.timeoutMs,
          onExternalDispatch: context.onExternalDispatch,
        });
        const payload = {
          sent: true,
          integrationId,
          targetId,
          messageId: sent.messageId,
          messageLength: text.length,
        };
        return {
          ok: true,
          output: payload,
          outputText: JSON.stringify(payload),
        };
      }

      default:
        return {
          ok: false,
          output: { error: `未知内置工具：${toolName}` },
          outputText: JSON.stringify({ error: `未知内置工具：${toolName}` }),
          error: `未知内置工具：${toolName}`,
          errorCode: "TOOL_NOT_FOUND",
        };
    }
  }

  private denied(error: string, errorCode: string): ToolExecutionResult {
    return {
      ok: false,
      output: { error, errorCode },
      outputText: JSON.stringify({ error, errorCode }),
      error,
      errorCode,
    };
  }
}

export class McpToolProvider implements ToolProvider {
  readonly kind: ToolProviderKind = "mcp";
  private readonly toolMap = new Map<
    string,
    { serverId: string; serverSlug: string; rawToolName: string; trustLevel: McpTrustLevel; trustedRead: boolean }
  >();

  constructor(private readonly manager: McpClientManager) {}

  listTools(): ToolDefinition[] {
    this.toolMap.clear();
    const definitions: ToolDefinition[] = [];
    for (const { server, tools } of this.manager.listCachedServerTools()) {
      for (const tool of tools) {
        this.toolMap.set(tool.exposedName, {
          serverId: server.id,
          serverSlug: server.slug,
          rawToolName: tool.name,
          trustLevel: server.trustLevel,
          trustedRead: server.trustLevel === "trusted" &&
            tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true,
        });
        const riskTier = classifyToolRiskTier({
          providerKind: "mcp",
          trustLevel: server.trustLevel,
          annotations: tool.annotations,
        });
        definitions.push({
          name: tool.exposedName,
          id: `mcp:${server.slug}:${tool.name}`,
          description: tool.description || `MCP tool ${tool.name} from ${server.name}`,
          inputSchema: tool.inputSchema,
          providerKind: "mcp",
          serverId: server.id,
          serverSlug: server.slug,
          riskTier,
          annotations: tool.annotations,
        });
      }
    }
    return definitions;
  }

  async executeTool(
    toolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    if (!this.toolMap.has(toolName)) {
      this.listTools();
    }
    const binding = this.toolMap.get(toolName);
    if (!binding) {
      return {
        ok: false,
        output: { error: `未找到 MCP 工具：${toolName}` },
        outputText: JSON.stringify({ error: `未找到 MCP 工具：${toolName}` }),
        error: `未找到 MCP 工具：${toolName}`,
        errorCode: "MCP_TOOL_NOT_FOUND",
      };
    }

    const res = await this.manager.callTool(
      binding.serverId,
      binding.rawToolName,
      args,
      context.signal,
      binding.trustedRead ? undefined : context.onExternalDispatch,
    );

    const wrapped =
      binding.trustLevel === "untrusted"
        ? `[MCP_UNTRUSTED_OUTPUT server=${binding.serverSlug} tool=${binding.rawToolName}]\n${res.text}\n[/MCP_UNTRUSTED_OUTPUT]`
        : res.text;

    return {
      ok: res.ok,
      output: res.structuredContent ?? res.content,
      outputText: wrapped,
      ...(res.ok ? {} : { error: res.text || "MCP 工具返回错误", errorCode: "MCP_TOOL_ERROR" }),
    };
  }
}

export class ToolRegistry {
  private readonly providers: ToolProvider[] = [];
  private readonly ajv: Ajv;
  private readonly validatorCache = new Map<string, ValidateFunction>();

  constructor(providers: ToolProvider[] = []) {
    this.ajv = createAjvInstance();
    for (const provider of providers) {
      this.registerProvider(provider);
    }
  }

  registerProvider(provider: ToolProvider): void {
    this.providers.push(provider);
  }

  async listTools(context?: { folderId?: string }): Promise<ToolDefinition[]> {
    const all: ToolDefinition[] = [];
    const seen = new Set<string>();
    for (const provider of this.providers) {
      const defs = await provider.listTools(context);
      for (const def of defs) {
        if (seen.has(def.name)) continue;
        seen.add(def.name);
        all.push(def);
      }
    }
    return all;
  }

  async getTool(
    toolName: string,
    context?: { folderId?: string },
  ): Promise<{ definition: ToolDefinition; provider: ToolProvider } | null> {
    for (const provider of this.providers) {
      const defs = await provider.listTools(context);
      const found = defs.find((def) => def.name === toolName);
      if (found) {
        return { definition: found, provider };
      }
    }
    return null;
  }

  async getMcpTool(
    serverId: string,
    toolName: string,
  ): Promise<{ definition: ToolDefinition; provider: ToolProvider } | null> {
    for (const provider of this.providers) {
      if (provider.kind !== "mcp") continue;
      const defs = await provider.listTools();
      const found = defs.find(
        (def) =>
          def.serverId === serverId &&
          (def.name === toolName ||
            def.id === `mcp:${def.serverSlug ?? ""}:${toolName}`),
      );
      if (found) {
        return { definition: found, provider };
      }
    }
    return null;
  }

  validateToolArgs(
    definition: ToolDefinition,
    args: unknown,
  ): ToolValidationResult {
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return {
        ok: false,
        errors: ["(root): tool arguments must be a JSON object"],
      };
    }

    const schemaHash = createHash("sha256")
      .update(JSON.stringify(definition.inputSchema ?? {}))
      .digest("hex")
      .slice(0, 16);
    const cacheKey = `${definition.name}:${schemaHash}`;

    let validator = this.validatorCache.get(cacheKey);
    if (!validator) {
      try {
        validator = this.ajv.compile(
          definition.inputSchema ?? { type: "object" },
        );
        this.validatorCache.set(cacheKey, validator);
      } catch (err) {
        return {
          ok: false,
          errors: [
            `schema compile error: ${err instanceof Error ? err.message : String(err)}`,
          ],
        };
      }
    }

    const valid = validator(args);
    if (valid) {
      return { ok: true, errors: [] };
    }
    return {
      ok: false,
      errors: formatAjvErrors(validator.errors),
    };
  }

  private applyOutputSpillover(
    result: ToolExecutionResult,
    context: ToolExecutionContext,
  ): ToolExecutionResult {
    const byteLength = Buffer.byteLength(result.outputText, "utf8");
    if (byteLength <= MAX_INLINE_TOOL_OUTPUT_BYTES) {
      return result;
    }

    const baseDir = context.stateRoot
      ? path.resolve(context.stateRoot)
      : path.join(os.tmpdir(), "mission-console-tool-outputs");
    const runDir = path.join(baseDir, safeFileSegment(context.runId));
    fs.mkdirSync(runDir, { recursive: true });
    const filePath = path.join(
      runDir,
      `${safeFileSegment(context.stepId)}.json`,
    );

    const payloadToWrite = JSON.stringify(
      {
        runId: context.runId,
        stepId: context.stepId,
        byteLength,
        output: result.output,
        outputText: result.outputText,
      },
      null,
      2,
    );
    fs.writeFileSync(filePath, payloadToWrite, "utf8");

    const preview = result.outputText.slice(0, SPILLOVER_PREVIEW_CHARS);
    const summaryText = JSON.stringify({
      truncated: true,
      originalBytes: byteLength,
      outputRef: filePath,
      preview,
      note: `工具输出超过 32KB 已落盘至 ${filePath}，以上为前 ${SPILLOVER_PREVIEW_CHARS} 字符摘要。`,
    });

    return {
      ...result,
      outputRef: filePath,
      truncated: true,
      outputText: summaryText,
    };
  }

  async executeTool(
    toolName: string,
    rawArgs: unknown,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    let dispatched = false;
    try {
      return await withDeadline(context.signal, context.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS, (signal) =>
        this.executeWithinDeadline(toolName, rawArgs, {
          ...context, signal, onExternalDispatch: () => { dispatched = true; },
        }));
    } catch (err) {
      const timedOut = err instanceof OperationTimeoutError;
      const cancelled = context.signal?.aborted;
      const uncertain = err instanceof UncertainIntegrationStateError || (dispatched && (timedOut || cancelled));
      const reason = cancelled ? "工具调用已取消" : err instanceof Error ? err.message : String(err);
      const error = uncertain && (timedOut || cancelled)
        ? `${reason}，外部请求已发出，请先核对执行结果。` : reason;
      const errorCode = uncertain ? "UNCERTAIN_SIDE_EFFECT" : cancelled ? "RUN_CANCELLED"
        : timedOut ? "TOOL_TIMEOUT" : "TOOL_EXECUTION_ERROR";
      const output = { error, errorCode };
      return {
        ok: false, output, outputText: JSON.stringify(output), error, errorCode,
        ...(timedOut ? { timeoutMs: err.timeoutMs } : {}),
      };
    }
  }

  private async executeWithinDeadline(
    toolName: string,
    rawArgs: unknown,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const resolved = await this.getTool(toolName, { folderId: context.folderId });
    context.signal.throwIfAborted();
    if (!resolved) {
      const error = `工具不存在：${toolName}`;
      return {
        ok: false,
        output: { error, errorCode: "TOOL_NOT_FOUND" },
        outputText: JSON.stringify({ error, errorCode: "TOOL_NOT_FOUND" }),
        error,
        errorCode: "TOOL_NOT_FOUND",
      };
    }

    const validation = this.validateToolArgs(resolved.definition, rawArgs);
    if (!validation.ok) {
      const error = `工具 ${toolName} 参数校验失败：${validation.errors.join("; ")}`;
      return {
        ok: false,
        output: {
          error,
          errorCode: "INVALID_TOOL_ARGS",
          validationErrors: validation.errors,
        },
        outputText: JSON.stringify({
          error,
          errorCode: "INVALID_TOOL_ARGS",
          validationErrors: validation.errors,
          hint: "请根据参数 Schema 修正字段类型与必填项后重试。",
        }),
        error,
        errorCode: "INVALID_TOOL_ARGS",
        validationErrors: validation.errors,
      };
    }

    const { riskTier } = resolved.definition;
    const external = riskTier === "T2" || riskTier === "T3";
    const result = await resolved.provider.executeTool(
      toolName,
      rawArgs as Record<string, unknown>,
      external ? context : { ...context, onExternalDispatch: undefined },
    );
    context.signal.throwIfAborted();
    return this.applyOutputSpillover(result, context);
  }
}

export function createDefaultToolRegistry(options?: {
  contextSearch?: ContextSearchCallback;
  mcpManager?: McpClientManager;
}): ToolRegistry {
  const providers: ToolProvider[] = [
    new BuiltinToolProvider({ contextSearch: options?.contextSearch }),
  ];
  if (options?.mcpManager) {
    providers.push(new McpToolProvider(options.mcpManager));
  }
  return new ToolRegistry(providers);
}
