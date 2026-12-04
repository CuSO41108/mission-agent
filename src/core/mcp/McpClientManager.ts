// MCP Client Manager · 基于 @modelcontextprotocol/sdk 的纯 JS stdio MCP 客户端管理
// 安全边界：
// 1. 严格 env 白名单（绝不透传主进程含 API Key/Secret 的 process.env）
// 2. Windows 安全命令映射（npx/npm -> .cmd）
// 3. 限制 cwd 沙箱路径
// 4. 懒连接 + 空闲回收 + 崩溃指数退避（最多 3 次）
// 5. 工具发现结果持久化至 mcp_servers.tool_cache_json

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type {
  McpServerRecord,
  McpToolInfo,
  ToolAnnotations,
} from "../../shared/types";
import { McpServerRepository } from "../repositories/mcpServerRepository";

export const BASE_SAFE_ENV_KEYS = [
  "PATH",
  "SYSTEMROOT",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "TMP",
  "TEMP",
] as const;

const WINDOWS_CMD_SHIMS = new Set(["npx", "npm", "pnpm", "yarn"]);
const MAX_STDERR_LINES = 50;
const MAX_CRASH_RETRIES = 3;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export interface McpClientManagerOptions {
  idleTimeoutMs?: number;
  callTimeoutMs?: number;
  defaultCwd?: string;
  /** 可选目录白名单；配置后 server.cwd 必须位于其内。 */
  allowedCwdRoots?: string[];
  /** 可选自定义连接工厂，便于单元测试注入假 Client。 */
  transportFactory?: (server: McpServerRecord, resolved: ResolvedSpawnConfig) => {
    client: McpClientLike;
    transport: McpTransportLike;
  };
}

export interface ResolvedSpawnConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export interface McpClientLike {
  connect(transport: McpTransportLike): Promise<void>;
  close(): Promise<void>;
  listTools(): Promise<{
    tools: Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      annotations?: Record<string, unknown>;
    }>;
  }>;
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<{
    content?: unknown[];
    structuredContent?: unknown;
    isError?: boolean;
  }>;
}

export interface McpTransportLike {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  stderr?: NodeJS.ReadableStream | null;
  close(): Promise<void>;
}

export interface McpConnectionTestResult {
  ok: boolean;
  serverId: string;
  tools: McpToolInfo[];
  schemaHash: string | null;
  latencyMs: number;
  error?: string;
  stderr?: string;
}

interface ActiveSession {
  serverId: string;
  client: McpClientLike;
  transport: McpTransportLike;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  stderrLines: string[];
}

interface CrashState {
  count: number;
  nextRetryAt: number;
  lastError: string | null;
}

/**
 * 构建严格清洗后的子进程环境变量：
 * 仅保留基础系统变量（PATH/SYSTEMROOT/COMSPEC/HOME/USERPROFILE/TMP/TEMP）
 * 与服务器配置中显式声明的 envAllowlist 键；绝不泄露宿主 process.env 中的其余密钥。
 */
export function buildSanitizedMcpEnv(
  envAllowlist: string[] = [],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const allowedUpper = new Set<string>(BASE_SAFE_ENV_KEYS);
  for (const rawKey of envAllowlist) {
    const key = String(rawKey).trim();
    if (!key) continue;
    // 只允许合法环境变量标识符，防止注入奇怪的键名
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      allowedUpper.add(key.toUpperCase());
    }
  }

  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (allowedUpper.has(key.toUpperCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Windows 兼容命令映射：当 command 为 npx/npm/pnpm/yarn 且未带扩展名时补全 .cmd。
 */
export function resolveSpawnCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error("MCP Server 缺少启动命令（command）");
  }
  if (platform === "win32") {
    const lower = trimmed.toLowerCase();
    if (WINDOWS_CMD_SHIMS.has(lower)) {
      return `${trimmed}.cmd`;
    }
  }
  return trimmed;
}

/**
 * 将 MCP 工具名规范化为 OpenAI function name 合法格式：
 * mcp__<slug>__<tool>，仅包含 [a-zA-Z0-9_-] 且长度 <= 64。
 */
export function normalizeMcpToolName(
  serverSlug: string,
  rawToolName: string,
): string {
  const sanitize = (value: string) =>
    value
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "tool";
  const slugPart = sanitize(serverSlug);
  const toolPart = sanitize(rawToolName);
  const candidate = `mcp__${slugPart}__${toolPart}`;
  if (candidate.length <= 64) {
    return candidate;
  }
  const hash = createHash("sha256")
    .update(`${serverSlug}::${rawToolName}`)
    .digest("hex")
    .slice(0, 8);
  const prefixMax = 64 - 1 - hash.length; // 55
  return `${candidate.slice(0, prefixMax)}_${hash}`;
}

function normalizeAnnotations(
  raw?: Record<string, unknown>,
): ToolAnnotations | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const annotations: ToolAnnotations = {};
  if (typeof raw.readOnlyHint === "boolean") annotations.readOnlyHint = raw.readOnlyHint;
  if (typeof raw.destructiveHint === "boolean") annotations.destructiveHint = raw.destructiveHint;
  if (typeof raw.idempotentHint === "boolean") annotations.idempotentHint = raw.idempotentHint;
  if (typeof raw.openWorldHint === "boolean") annotations.openWorldHint = raw.openWorldHint;
  return Object.keys(annotations).length > 0 ? annotations : undefined;
}

function computeToolsSchemaHash(tools: McpToolInfo[]): string {
  return createHash("sha256")
    .update(JSON.stringify(tools))
    .digest("hex")
    .slice(0, 24);
}

function isPathInsideRoot(target: string, root: string): boolean {
  const resolvedTarget = path.resolve(target);
  const resolvedRoot = path.resolve(root);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export class McpClientManager {
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly connecting = new Map<string, Promise<ActiveSession>>();
  private readonly crashStates = new Map<string, CrashState>();
  private readonly idleTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly defaultCwd: string;
  private readonly allowedCwdRoots?: string[];
  private readonly transportFactory?: McpClientManagerOptions["transportFactory"];

  constructor(options: McpClientManagerOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.defaultCwd = options.defaultCwd ?? process.cwd();
    this.allowedCwdRoots = options.allowedCwdRoots;
    this.transportFactory = options.transportFactory;
  }

  private resolveCwd(server: McpServerRecord): string {
    const candidate = server.cwd?.trim()
      ? path.resolve(server.cwd.trim())
      : path.resolve(this.defaultCwd);

    if (this.allowedCwdRoots && this.allowedCwdRoots.length > 0) {
      const allowed = this.allowedCwdRoots.some((root) =>
        isPathInsideRoot(candidate, root),
      );
      if (!allowed) {
        throw new Error(
          `MCP Server 工作目录越界：${candidate} 不在允许目录范围内`,
        );
      }
    }

    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
      throw new Error(`MCP Server 工作目录不存在或不是目录：${candidate}`);
    }
    return candidate;
  }

  private resolveSpawnConfig(server: McpServerRecord): ResolvedSpawnConfig {
    if (server.transport !== "stdio") {
      throw new Error(
        `暂不支持的 MCP 传输协议：${server.transport}（当前阶段仅支持 stdio）`,
      );
    }
    const command = resolveSpawnCommand(server.command ?? "");
    const args = Array.isArray(server.args) ? server.args.map(String) : [];
    const env = buildSanitizedMcpEnv(server.envAllowlist ?? []);
    const cwd = this.resolveCwd(server);
    return { command, args, env, cwd };
  }

  private scheduleIdleShutdown(session: ActiveSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
    }
    session.lastUsedAt = Date.now();
    session.idleTimer = setTimeout(() => {
      void this.disconnectServer(session.serverId);
    }, this.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  private recordCrash(serverId: string, errorMessage: string): void {
    const prev = this.crashStates.get(serverId) ?? {
      count: 0,
      nextRetryAt: 0,
      lastError: null,
    };
    const nextCount = prev.count + 1;
    const backoffMs = Math.min(30_000, 1000 * 2 ** (nextCount - 1));
    this.crashStates.set(serverId, {
      count: nextCount,
      nextRetryAt: Date.now() + backoffMs,
      lastError: errorMessage,
    });
    try {
      McpServerRepository.updateStatus(serverId, "error", errorMessage);
    } catch {
      // 忽略数据库已关闭时的收尾状态更新
    }
  }

  private async ensureConnected(server: McpServerRecord): Promise<ActiveSession> {
    if (!server.enabled) {
      throw new Error(`MCP Server "${server.name}" 已禁用`);
    }

    const existing = this.sessions.get(server.id);
    if (existing) {
      this.scheduleIdleShutdown(existing);
      return existing;
    }

    const inflight = this.connecting.get(server.id);
    if (inflight) {
      return inflight;
    }

    const crash = this.crashStates.get(server.id);
    if (crash) {
      if (crash.count >= MAX_CRASH_RETRIES) {
        throw new Error(
          `MCP Server "${server.name}" 连续崩溃 ${crash.count} 次已熔断，请在设置页测试连接以重置（最后错误：${crash.lastError ?? "未知"}）`,
        );
      }
      const waitMs = crash.nextRetryAt - Date.now();
      if (waitMs > 0) {
        throw new Error(
          `MCP Server "${server.name}" 正在退避冷却中（剩余 ${Math.ceil(waitMs / 1000)}s）`,
        );
      }
    }

    const connectPromise = (async (): Promise<ActiveSession> => {
      const resolved = this.resolveSpawnConfig(server);
      McpServerRepository.updateStatus(server.id, "connecting", null);

      let client: McpClientLike;
      let transport: McpTransportLike;

      if (this.transportFactory) {
        const created = this.transportFactory(server, resolved);
        client = created.client;
        transport = created.transport;
      } else {
        transport = new StdioClientTransport({
          command: resolved.command,
          args: resolved.args,
          env: resolved.env,
          cwd: resolved.cwd,
          stderr: "pipe",
        }) as unknown as McpTransportLike;
        client = new Client(
          { name: "mission-console", version: "0.0.1" },
          { capabilities: {} },
        ) as unknown as McpClientLike;
      }

      const stderrLines: string[] = [];
      if (transport.stderr) {
        transport.stderr.on("data", (chunk: Buffer | string) => {
          const text = String(chunk);
          for (const line of text.split(/\r?\n/)) {
            if (!line.trim()) continue;
            stderrLines.push(line.slice(0, 500));
            if (stderrLines.length > MAX_STDERR_LINES) {
              stderrLines.shift();
            }
          }
        });
      }

      const session: ActiveSession = {
        serverId: server.id,
        client,
        transport,
        lastUsedAt: Date.now(),
        idleTimer: null,
        stderrLines,
      };

      let closedIntentionally = false;
      const originalClose = client.close.bind(client);
      client.close = async () => {
        closedIntentionally = true;
        return originalClose();
      };

      transport.onerror = (err: Error) => {
        if (!closedIntentionally) {
          this.sessions.delete(server.id);
          if (session.idleTimer) clearTimeout(session.idleTimer);
          this.recordCrash(server.id, err.message);
        }
      };

      transport.onclose = () => {
        if (!closedIntentionally && this.sessions.get(server.id) === session) {
          this.sessions.delete(server.id);
          if (session.idleTimer) clearTimeout(session.idleTimer);
          const tail = stderrLines.slice(-3).join(" | ");
          this.recordCrash(
            server.id,
            tail ? `MCP 子进程意外退出：${tail}` : "MCP 子进程意外退出",
          );
        }
      };

      try {
        await client.connect(transport);
        this.crashStates.delete(server.id);
        this.sessions.set(server.id, session);
        this.scheduleIdleShutdown(session);
        McpServerRepository.updateStatus(server.id, "connected", null);
        return session;
      } catch (err) {
        const tail = stderrLines.slice(-3).join(" | ");
        const baseMsg = err instanceof Error ? err.message : String(err);
        const fullMsg = tail ? `${baseMsg} (stderr: ${tail})` : baseMsg;
        this.recordCrash(server.id, fullMsg);
        try {
          await transport.close();
        } catch {
          // ignore close failure
        }
        throw new Error(`连接 MCP Server "${server.name}" 失败：${fullMsg}`);
      }
    })();

    this.connecting.set(server.id, connectPromise);
    try {
      return await connectPromise;
    } finally {
      this.connecting.delete(server.id);
    }
  }

  /**
   * 发现并刷新指定 MCP Server 的工具清单，持久化至 mcp_servers.tool_cache_json。
   */
  async discoverTools(serverId: string): Promise<{
    tools: McpToolInfo[];
    schemaHash: string;
  }> {
    const server = McpServerRepository.getById(serverId);
    if (!server) {
      throw new Error(`MCP Server 不存在：${serverId}`);
    }
    const session = await this.ensureConnected(server);
    const response = await session.client.listTools();
    this.scheduleIdleShutdown(session);

    const tools: McpToolInfo[] = (response.tools ?? []).map((tool) => ({
      name: tool.name,
      exposedName: normalizeMcpToolName(server.slug, tool.name),
      description: tool.description,
      inputSchema:
        tool.inputSchema && typeof tool.inputSchema === "object"
          ? tool.inputSchema
          : { type: "object", properties: {} },
      annotations: normalizeAnnotations(tool.annotations),
    }));

    const schemaHash = computeToolsSchemaHash(tools);
    McpServerRepository.updateToolCache(server.id, tools, schemaHash);
    return { tools, schemaHash };
  }

  /**
   * 读取所有已启用 MCP Server 的缓存工具（不触发冷启动 spawn）。
   */
  listCachedServerTools(): Array<{
    server: McpServerRecord;
    tools: McpToolInfo[];
  }> {
    return McpServerRepository.listEnabled().map((server) => ({
      server,
      tools: server.tools,
    }));
  }

  /**
   * 调用指定 MCP Server 的工具（懒启动 + 空闲计时 + 超时/取消保护）。
   */
  async callTool(
    serverId: string,
    rawToolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    content: unknown[];
    structuredContent?: unknown;
    text: string;
    isError?: boolean;
  }> {
    const server = McpServerRepository.getById(serverId);
    if (!server) {
      throw new Error(`MCP Server 不存在：${serverId}`);
    }
    if (signal?.aborted) {
      throw new Error("MCP 工具调用已取消");
    }

    const session = await this.ensureConnected(server);
    this.scheduleIdleShutdown(session);

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`MCP 工具 ${rawToolName} 调用超时（${this.callTimeoutMs}ms）`));
      }, this.callTimeoutMs);
      timer.unref?.();
    });

    const abortPromise = signal
      ? new Promise<never>((_resolve, reject) => {
          const onAbort = () => reject(new Error("MCP 工具调用已取消"));
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        })
      : null;

    try {
      const racers: Array<Promise<unknown>> = [
        session.client.callTool({ name: rawToolName, arguments: args }),
        timeoutPromise,
      ];
      if (abortPromise) racers.push(abortPromise);

      const raw = (await Promise.race(racers)) as {
        content?: unknown[];
        structuredContent?: unknown;
        isError?: boolean;
      };
      this.scheduleIdleShutdown(session);

      const content = Array.isArray(raw.content) ? raw.content : [];
      const textParts = content
        .map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object" && "text" in item) {
            return String((item as { text: unknown }).text ?? "");
          }
          return JSON.stringify(item);
        })
        .filter(Boolean);

      const text =
        textParts.join("\n") ||
        (raw.structuredContent !== undefined
          ? JSON.stringify(raw.structuredContent)
          : "");

      return {
        ok: !raw.isError,
        content,
        structuredContent: raw.structuredContent,
        text,
        isError: raw.isError,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 显式测试 MCP Server 连通性：重置退避计数、重连并刷新工具缓存。
   */
  async testServerConnection(serverId: string): Promise<McpConnectionTestResult> {
    const startedAt = Date.now();
    this.crashStates.delete(serverId);
    await this.disconnectServer(serverId);

    const server = McpServerRepository.getById(serverId);
    if (!server) {
      return {
        ok: false,
        serverId,
        tools: [],
        schemaHash: null,
        latencyMs: Date.now() - startedAt,
        error: `MCP Server 不存在：${serverId}`,
      };
    }

    try {
      const { tools, schemaHash } = await this.discoverTools(serverId);
      const session = this.sessions.get(serverId);
      return {
        ok: true,
        serverId,
        tools,
        schemaHash,
        latencyMs: Date.now() - startedAt,
        stderr: session?.stderrLines.join("\n") || undefined,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        serverId,
        tools: [],
        schemaHash: null,
        latencyMs: Date.now() - startedAt,
        error,
      };
    }
  }

  async disconnectServer(serverId: string): Promise<void> {
    const session = this.sessions.get(serverId);
    if (!session) return;
    this.sessions.delete(serverId);
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    try {
      await session.client.close();
    } catch {
      try {
        await session.transport.close();
      } catch {
        // ignore close failure
      }
    }
    try {
      const existing = McpServerRepository.getById(serverId);
      if (existing && existing.enabled && existing.status === "connected") {
        McpServerRepository.updateStatus(serverId, "disconnected", null);
      }
    } catch {
      // ignore if db closed
    }
  }

  async disposeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.allSettled(ids.map((id) => this.disconnectServer(id)));
  }

  getCrashCount(serverId: string): number {
    return this.crashStates.get(serverId)?.count ?? 0;
  }
}

export const mcpClientManager = new McpClientManager();
