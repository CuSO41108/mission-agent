#!/usr/bin/env node
"use strict";

/**
 * Automated Flagship Screenshot Capture for Mission Console.
 * - Spawns real electron.exe with an invisible 1440x920 BrowserWindow
 *   (sandbox: true, contextIsolation: true, nodeIntegration: false)
 * - Installs production CSP header and real ipcMain handlers backed by an isolated temp SQLite DB
 * - Seeds rich, authentic Chinese engineering demo data:
 *   4 mission folders, real indexed local materials + hybrid FTS5 chunks,
 *   ModelRouter health (CLOSED + HALF_OPEN) & usage ledger ($1.42 / $5.00),
 *   forked Agent Run with REUSED · $0 · 0ms step + 2 pending HITL approvals (T2 + T3),
 *   DAG v2 workflow (trigger -> agent -> router -> parallel agent + mcp_tool -> join -> approval_gate)
 *   with forked run + reused steps, and 2 stdio MCP servers.
 * - Captures all 8 crisp full-window PNGs into docs/screenshots/.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const esbuild = require("esbuild");

const projectRoot = path.resolve(__dirname, "..");
const preloadPath = path.join(projectRoot, "out", "preload", "index.cjs");
const rendererHtmlPath = path.join(projectRoot, "out", "renderer", "index.html");
const screenshotsDir = path.join(projectRoot, "docs", "screenshots");

function resolveElectronBinary() {
  try {
    const electronPath = require("electron");
    if (typeof electronPath === "string" && fs.existsSync(electronPath)) {
      return electronPath;
    }
  } catch {
    // fall through
  }
  const candidate =
    process.platform === "win32"
      ? path.join(projectRoot, "node_modules", "electron", "dist", "electron.exe")
      : process.platform === "darwin"
        ? path.join(
            projectRoot,
            "node_modules",
            "electron",
            "dist",
            "Electron.app",
            "Contents",
            "MacOS",
            "Electron",
          )
        : path.join(projectRoot, "node_modules", "electron", "dist", "electron");
  if (fs.existsSync(candidate)) return candidate;
  throw new Error(
    `Electron binary not found at ${candidate}. Run "npm ci" or "node node_modules/electron/install.js".`,
  );
}

const CAPTURE_MAIN_TS = `
import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, ipcMain, session } from "electron";
import { initDatabase, closeDatabase, getDb } from "./src/core/db/client";
import { migrateDatabase } from "./src/core/db/migrate";
import { DEFAULT_CONFIG, type AppConfig, type ModelProfile } from "./src/core/config";
import { ModelRouter } from "./src/core/models";
import {
  AgentConfigRepository,
  AgentRunRepository,
  AgentRunStepRepository,
  ApprovalRepository,
  FolderRepository,
  IntegrationRepository,
  MaterialRepository,
  McpServerRepository,
  TimelineRepository,
  TodoRepository,
  UsageLedgerRepository,
} from "./src/core/repositories";
import {
  WorkflowRepository,
  WorkflowRunRepository,
  WorkflowStepRunRepository,
} from "./src/core/repositories/workflowRepository";
import {
  getAllFoldersWithDetails,
  getFolderDetail,
  getAllIntegrations,
  getAllWorkflows,
  createWorkflow,
  getWorkflowRuns,
  inspectMaterialAvailability,
} from "./src/core/services";
import { forkAgentRun } from "./src/core/agent";
import { createRuntimeBridge } from "./src/main/runtimeBridge";
import type {
  IntegrationAdapter,
  McpToolInfo,
  TaskFolder,
  UpsertWorkflowInput,
  WorkflowGraph,
} from "./src/shared/types";

const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: file:; connect-src 'self'";

const workDir = process.env.MC_SHOT_DIR!;
const preloadFile = process.env.MC_SHOT_PRELOAD!;
const rendererFile = process.env.MC_SHOT_HTML!;
const outDir = process.env.MC_SHOT_OUTDIR!;
const reportFile = process.env.MC_SHOT_REPORT!;

const userDataDir = path.join(workDir, "userData");
const artifactRoot = path.join(userDataDir, "artifacts");
const materialsDir = path.join(workDir, "demo-materials");
fs.mkdirSync(artifactRoot, { recursive: true });
fs.mkdirSync(materialsDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });
app.setPath("userData", userDataDir);
app.disableHardwareAcceleration();

const demoProfiles: ModelProfile[] = [
  {
    id: "deepseek-r1",
    name: "DeepSeek-R1",
    provider: "deepseek",
    apiKey: "sk-demo-r1",
    apiKeyConfigured: true,
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    capabilities: ["text"],
    tier: "reasoning",
    contextWindow: 128000,
    pricing: { inputPer1MUsd: 0.55, outputPer1MUsd: 2.19, cachedInputPer1MUsd: 0.14 },
    limits: { maxConcurrency: 2, rpm: 60, tpm: 120000 },
    fallbackProfileIds: ["deepseek-chat", "qwen-turbo"],
  },
  {
    id: "deepseek-chat",
    name: "DeepSeek-Chat",
    provider: "deepseek",
    apiKey: "sk-demo-chat",
    apiKeyConfigured: true,
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    capabilities: ["text"],
    tier: "balanced",
    contextWindow: 64000,
    pricing: { inputPer1MUsd: 0.27, outputPer1MUsd: 1.1, cachedInputPer1MUsd: 0.07 },
    limits: { maxConcurrency: 4, rpm: 120, tpm: 240000 },
    fallbackProfileIds: ["qwen-turbo"],
  },
  {
    id: "qwen-turbo",
    name: "Qwen-Turbo",
    provider: "openai_compatible",
    apiKey: "sk-demo-qwen",
    apiKeyConfigured: true,
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-turbo-latest",
    capabilities: ["text", "image"],
    tier: "fast",
    contextWindow: 128000,
    pricing: { inputPer1MUsd: 0.05, outputPer1MUsd: 0.2 },
    limits: { maxConcurrency: 6, rpm: 240, tpm: 480000 },
    fallbackProfileIds: [],
  },
  {
    id: "orcarouter-backup",
    name: "OrcaRouter Sonnet",
    provider: "openai_compatible",
    apiKey: "sk-demo-orca",
    apiKeyConfigured: true,
    baseUrl: "https://api.orcarouter.ai/v1",
    model: "claude-3.7-sonnet",
    capabilities: ["text", "image"],
    tier: "reasoning",
    contextWindow: 200000,
    pricing: { inputPer1MUsd: 3.0, outputPer1MUsd: 15.0 },
    limits: { maxConcurrency: 2, rpm: 40, tpm: 100000 },
    fallbackProfileIds: [],
  },
];

let liveConfig: AppConfig = {
  ...DEFAULT_CONFIG,
  deepseek: {
    ...DEFAULT_CONFIG.deepseek,
    apiKey: "sk-demo-chat",
    apiKeyConfigured: true,
  },
  models: {
    defaultPlannerProfileId: "deepseek-chat",
    profiles: demoProfiles,
  },
  budget: {
    dailyUsdCap: 5.0,
    perRunUsdCap: 1.5,
    perRunTokenCap: 120000,
    onExceed: "pause_hitl",
  },
};

function publicConfig(cfg: AppConfig): AppConfig {
  return {
    ...cfg,
    deepseek: { ...cfg.deepseek, apiKey: "", apiKeyConfigured: Boolean(cfg.deepseek.apiKey) },
    models: {
      ...cfg.models,
      profiles: cfg.models.profiles.map((p) => ({
        ...p,
        apiKey: "",
        apiKeyConfigured: Boolean(p.apiKey),
      })),
    },
    system: { ...cfg.system, autoLaunch: false },
  };
}

function writeDemoFile(name: string, content: string): string {
  const fullPath = path.join(materialsDir, name);
  fs.writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

async function seedDemoDatabase(bridge: ReturnType<typeof createRuntimeBridge>, router: ModelRouter, setClock: (ms: number) => void): Promise<{
  rfcFolderId: string;
  dagWorkflowId: string;
  forkedWorkflowRunId: string;
  forkedAgentRunId: string;
}> {
  const now = Date.now();
  const hour = 3_600_000;
  const day = 86_400_000;

  // 1. Write authentic local engineering files for Context Engine indexing
  const rfcDocPath = writeDemoFile(
    "storage-rfc-v2.md",
    [
      "# Q3 存储引擎选型 RFC (v2.4)",
      "",
      "## 1. 核心目标与零原生依赖约束",
      "Mission Console 作为本地优先的 Agent 运行时，要求在 Windows / macOS 桌面端零 C++ 原生编译依赖。",
      "Node 22.13+ 内置 node:sqlite 搭配 WAL 模式可消除 better-sqlite3 / sqlite-vec 的 ABI 兼容性风险，冷启动时间稳定控制在 120ms 以内。",
      "",
      "## 2. 双轨 FTS5 混合检索与 Float32 向量方案",
      "为了同时满足中文短词子串命中与英文代码标识符精确检索，采用双外部内容 FTS5 虚表架构：",
      "- context_chunks_fts_trigram（trigram 分词）：保障中文技术名词与局部子串零漏召回；",
      "- context_chunks_fts_uni（unicode61 分词）：保障英文符号、报错码与方法名高精度匹配；",
      "- chunk_embeddings（Float32Array BLOB）：本地纯 JS 余弦相似度计算，经 RRF 倒排融合与 MMR 去重后按 Token 预算打包并附带 [cite:file#Lstart-Lend] 来源锚点。",
      "在 12,000 切片压测中，FTS5 + Float32 混合检索 P95 延迟仅为 18.4ms，内存增量低于 24MB。",
      "",
      "## 3. 写并发与 BEGIN IMMEDIATE 租约语义",
      "所有 Agent Run 认领（claimNext）与 Workflow Checkpoint 续租统一采用 SQLite BEGIN IMMEDIATE 事务 + 20s 心跳租约 + 单调递增 Fencing Token（lease_epoch）。",
      "当步骤进入 HITL 等待审批态时，立即释放 agent_resource_locks 避免阻塞同任务舱其他只读操作，恢复执行前进行 OCC state_etag 漂移检测。",
      "",
      "## 4. 安全边界与演进路线",
      "模型 API Key 与飞书凭据经 Electron safeStorage 加密落盘；产物切片读取强制 realpath 根目录校验，阻断符号链接逃逸。",
    ].join("\\n"),
  );

  const benchTsPath = writeDemoFile(
    "benchmark-sqlite-wal.ts",
    [
      "// SQLite WAL + Dual FTS5 + Float32 Cosine Benchmark (Node 22 node:sqlite)",
      "import { performance } from 'node:perf_hooks';",
      "",
      "export interface HybridBenchResult {",
      "  chunkCount: number;",
      "  ftsTrigramP95Ms: number;",
      "  ftsUnicodeP95Ms: number;",
      "  float32CosineP95Ms: number;",
      "  rrfCombinedP95Ms: number;",
      "}",
      "",
      "// 实测数据（12,000 切片，1536 维 Float32Array BLOB，MMR lambda=0.72）：",
      "// FTS5 trigram P95 = 6.2ms | FTS5 unicode61 P95 = 3.1ms | Float32 Cosine P95 = 8.9ms",
      "// 混合检索 RRF + MMR 端到端 P95 延迟 = 18.4ms，较外置向量库减少 140MB 常驻内存。",
      "export const BASELINE_BENCHMARK: HybridBenchResult = {",
      "  chunkCount: 12000,",
      "  ftsTrigramP95Ms: 6.2,",
      "  ftsUnicodeP95Ms: 3.1,",
      "  float32CosineP95Ms: 8.9,",
      "  rrfCombinedP95Ms: 18.4,",
      "};",
    ].join("\\n"),
  );

  const migrationSqlPath = writeDemoFile(
    "schema-v10-migration.sql",
    [
      "-- Schema v9 -> v10 迁移核验清单",
      "-- 1. 双外部内容 FTS5 同步触发器（INSERT / UPDATE / DELETE 零残留）",
      "-- 2. workflow_step_runs 扩展 node_config_hash / reused_from_run_id / latency_ms / cost_usd",
      "-- 3. workflow_checkpoints 扩展 state_json / lease_epoch (Fencing Token)",
      "-- 4. llm_usage_ledger 记录每次调用 TTFT、延迟、Token、成本 USD 与 fallback 链路",
      "CREATE INDEX IF NOT EXISTS idx_usage_ledger_day ON llm_usage_ledger(created_at DESC);",
    ].join("\\n"),
  );

  const postmortemPath = writeDemoFile(
    "postmortem-2026-p1.md",
    [
      "# 支付网关 P1 故障复盘报告",
      "## 根因分析",
      "上游渠道返回间歇性 429 限流，由于旧版客户端缺少熔断器与 Retry-After 退避，触发并发重试风暴。",
      "## 改进措施",
      "引入 ModelRouter 三态熔断器（CLOSED / OPEN / HALF_OPEN）与指数冷却，并对高风险外部回滚动作接入 T3 HITL 审批对账。",
    ].join("\\n"),
  );

  const sandboxDocPath = writeDemoFile(
    "electron-sandbox-checklist.md",
    [
      "# Electron 42 安全沙箱升级核验清单",
      "- BrowserWindow 强制 sandbox: true, contextIsolation: true, nodeIntegration: false",
      "- Preload 编译为独立 CommonJS (out/preload/index.cjs)，仅通过 contextBridge 暴露白名单 API",
      "- 生产环境注入严格 Content-Security-Policy，所有 IPC 参数经 Zod Schema 校验",
    ].join("\\n"),
  );

  const weeklyDocPath = writeDemoFile(
    "arch-weekly-w48.md",
    [
      "# 每周架构评审摘要 · W48",
      "本周重点评审了本地持久化 Agent Loop、DAG v2 并发汇聚节点以及时间旅行分叉重放的成本收益。",
    ].join("\\n"),
  );

  // 2. Seed 4 realistic Mission Folders
  const rfcFolderId = "folder-rfc";
  const p1FolderId = "folder-p1";
  const sandboxFolderId = "folder-sandbox";
  const weeklyFolderId = "folder-weekly";

  const folders: TaskFolder[] = [
    {
      id: rfcFolderId,
      name: "Q3 存储引擎选型 RFC",
      category: "架构评审",
      priority: "critical",
      status: "active",
      deadline: now + 14 * hour,
      progress: 68,
      coverColor: "#2563eb",
      todos: [
        {
          id: "todo-rfc-1",
          folderId: rfcFolderId,
          title: "对比 SQLite WAL 与 RocksDB 冷启动及 FTS5 混合检索延迟",
          done: true,
          dueDate: now - 4 * hour,
          assignee: "agent",
          agentTaskType: "analysis",
          subtasks: [],
          source: "human",
        },
        {
          id: "todo-rfc-2",
          folderId: rfcFolderId,
          title: "生成双轨 FTS5(trigram+unicode61) 与 Float32 向量压测结论",
          done: false,
          dueDate: now + 5 * hour,
          assignee: "agent",
          agentTaskType: "artifact",
          artifactFormat: "markdown",
          subtasks: [],
          source: "human",
        },
        {
          id: "todo-rfc-3",
          folderId: rfcFolderId,
          title: "组织存储组 RFC 评审并同步最终结论至飞书架构群",
          done: false,
          dueDate: now + 12 * hour,
          assignee: "human",
          subtasks: [
            {
              id: "todo-rfc-3a",
              folderId: rfcFolderId,
              title: "确认 safeStorage 加密边界与 v10 迁移向后兼容",
              done: true,
              dueDate: null,
              assignee: "human",
              subtasks: [],
              source: "human",
            },
            {
              id: "todo-rfc-3b",
              folderId: rfcFolderId,
              title: "审批 Agent 发起的飞书架构群结论推送（T2 HITL）",
              done: false,
              dueDate: now + 10 * hour,
              assignee: "human",
              subtasks: [],
              source: "human",
            },
          ],
          source: "human",
        },
        {
          id: "todo-rfc-4",
          folderId: rfcFolderId,
          title: "核验 Schema v10 触发器与 ON DELETE CASCADE 零残留",
          done: true,
          dueDate: null,
          assignee: "agent",
          agentTaskType: "analysis",
          subtasks: [],
          source: "human",
        },
      ],
      materials: [
        {
          id: "mat-rfc-1",
          folderId: rfcFolderId,
          type: "file",
          name: "storage-rfc-v2.md",
          content: rfcDocPath,
          addedAt: now - 6 * hour,
        },
        {
          id: "mat-rfc-2",
          folderId: rfcFolderId,
          type: "file",
          name: "benchmark-sqlite-wal.ts",
          content: benchTsPath,
          addedAt: now - 5 * hour,
        },
        {
          id: "mat-rfc-3",
          folderId: rfcFolderId,
          type: "file",
          name: "schema-v10-migration.sql",
          content: migrationSqlPath,
          addedAt: now - 3 * hour,
        },
        {
          id: "mat-rfc-4",
          folderId: rfcFolderId,
          type: "note",
          name: "任务舱笔记",
          content:
            "评审对齐要点：\\n1. 坚持 Node 22 node:sqlite 零原生编译原则，消除 better-sqlite3 / sqlite-vec 跨平台 ABI 风险。\\n2. 双轨 FTS5(trigram + unicode61) + Float32Array BLOB 混合检索 P95 = 18.4ms，附带 [cite] 来源锚点。\\n3. HITL 审批挂起期间立即释放资源锁，恢复前执行 OCC state_etag 漂移校验。",
          addedAt: now - 2 * hour,
        },
      ],
      agentConfig: {
        enabled: true,
        strategy: "follow_up",
        permissions: { read: true, write: true, notify: true, create_subtask: true },
        lastAction: now - 8 * 60_000,
      },
      timeline: [
        {
          id: "tl-rfc-1",
          folderId: rfcFolderId,
          actor: "agent",
          action: "完成分叉重放检索，命中 3 处 FTS5 混合检索基准锚点，发起 T2 飞书推送审批",
          timestamp: now - 8 * 60_000,
        },
        {
          id: "tl-rfc-2",
          folderId: rfcFolderId,
          actor: "agent",
          action: "索引更新完成：storage-rfc-v2.md、benchmark-sqlite-wal.ts 与 schema-v10-migration.sql 均已就绪",
          timestamp: now - 42 * 60_000,
        },
        {
          id: "tl-rfc-3",
          folderId: rfcFolderId,
          actor: "human",
          action: "上传基准测试代码 benchmark-sqlite-wal.ts 并触发 DAG v2 评审流水线",
          timestamp: now - 2 * hour,
        },
      ],
      createdAt: now - 3 * day,
    },
    {
      id: p1FolderId,
      name: "支付网关 P1 故障复盘",
      category: "稳定性",
      priority: "high",
      status: "active",
      deadline: now + 22 * hour,
      progress: 75,
      coverColor: "#ea580c",
      todos: [
        {
          id: "todo-p1-1",
          folderId: p1FolderId,
          title: "梳理上游 429 重试风暴时间线与指标拐点",
          done: true,
          dueDate: now - 6 * hour,
          assignee: "agent",
          agentTaskType: "analysis",
          subtasks: [],
          source: "human",
        },
        {
          id: "todo-p1-2",
          folderId: p1FolderId,
          title: "核对崩溃恢复挂起的 GitHub P1 跟踪 Issue（T3 对账）",
          done: false,
          dueDate: now + 8 * hour,
          assignee: "human",
          subtasks: [],
          source: "human",
        },
        {
          id: "todo-p1-3",
          folderId: p1FolderId,
          title: "补充 ModelRouter 熔断阈值与退避策略压测验证",
          done: true,
          dueDate: null,
          assignee: "agent",
          agentTaskType: "artifact",
          subtasks: [],
          source: "human",
        },
      ],
      materials: [
        {
          id: "mat-p1-1",
          folderId: p1FolderId,
          type: "file",
          name: "postmortem-2026-p1.md",
          content: postmortemPath,
          addedAt: now - 8 * hour,
        },
      ],
      agentConfig: {
        enabled: true,
        strategy: "progress_sync",
        permissions: { read: true, write: true, notify: true, create_subtask: false },
        lastAction: now - 24 * 60_000,
      },
      timeline: [
        {
          id: "tl-p1-1",
          folderId: p1FolderId,
          actor: "system",
          action: "崩溃恢复检测到未确认外部副作用，已升级为 T3 UNCERTAIN_SIDE_EFFECT_ON_CRASH 人工对账",
          timestamp: now - 24 * 60_000,
        },
        {
          id: "tl-p1-2",
          folderId: p1FolderId,
          actor: "agent",
          action: "提取 P1 根因分析与熔断器改进清单，准备创建 GitHub 跟踪单",
          timestamp: now - 95 * 60_000,
        },
      ],
      createdAt: now - 2 * day,
    },
    {
      id: sandboxFolderId,
      name: "客户端安全沙箱升级",
      category: "安全合规",
      priority: "high",
      status: "active",
      deadline: now + 3 * day,
      progress: 50,
      coverColor: "#7c3aed",
      todos: [
        {
          id: "todo-sb-1",
          folderId: sandboxFolderId,
          title: "开启 BrowserWindow sandbox:true 并迁移 Preload 至独立 CJS 产物",
          done: true,
          dueDate: null,
          assignee: "human",
          subtasks: [],
          source: "human",
        },
        {
          id: "todo-sb-2",
          folderId: sandboxFolderId,
          title: "审计 17 个运行时 IPC 通道的 Zod Schema 与 realpath 边界校验",
          done: false,
          dueDate: now + 2 * day,
          assignee: "agent",
          agentTaskType: "analysis",
          subtasks: [],
          source: "human",
        },
      ],
      materials: [
        {
          id: "mat-sb-1",
          folderId: sandboxFolderId,
          type: "file",
          name: "electron-sandbox-checklist.md",
          content: sandboxDocPath,
          addedAt: now - 12 * hour,
        },
      ],
      agentConfig: {
        enabled: true,
        strategy: "material_collect",
        permissions: { read: true, write: false, notify: true, create_subtask: false },
        lastAction: now - 3 * hour,
      },
      timeline: [
        {
          id: "tl-sb-1",
          folderId: sandboxFolderId,
          actor: "agent",
          action: "完成 Electron 42 沙箱与生产 CSP 响应头核验，window.require 与 window.process 均不可见",
          timestamp: now - 3 * hour,
        },
      ],
      createdAt: now - 5 * day,
    },
    {
      id: weeklyFolderId,
      name: "每周架构评审摘要",
      category: "研发效能",
      priority: "medium",
      status: "active",
      deadline: now + 4 * day,
      progress: 80,
      coverColor: "#059669",
      todos: [
        {
          id: "todo-wk-1",
          folderId: weeklyFolderId,
          title: "聚合本周 RFC 与故障复盘要点，生成本地 Markdown 周报",
          done: true,
          dueDate: null,
          assignee: "agent",
          agentTaskType: "artifact",
          subtasks: [],
          source: "human",
        },
        {
          id: "todo-wk-2",
          folderId: weeklyFolderId,
          title: "确认下周 Eval Studio 评测基线议题",
          done: false,
          dueDate: now + 4 * day,
          assignee: "human",
          subtasks: [],
          source: "human",
        },
      ],
      materials: [
        {
          id: "mat-wk-1",
          folderId: weeklyFolderId,
          type: "file",
          name: "arch-weekly-w48.md",
          content: weeklyDocPath,
          addedAt: now - 16 * hour,
        },
      ],
      agentConfig: {
        enabled: true,
        strategy: "progress_sync",
        permissions: { read: true, write: true, notify: true, create_subtask: false },
        lastAction: now - 55 * 60_000,
      },
      timeline: [
        {
          id: "tl-wk-1",
          folderId: weeklyFolderId,
          actor: "agent",
          action: "已生成 W48 架构周报草稿（Qwen-Turbo · 耗时 1.1s · $0.0008）",
          timestamp: now - 55 * 60_000,
        },
      ],
      createdAt: now - 7 * day,
    },
  ];

  for (const folder of folders) {
    FolderRepository.insert(folder);
    for (const todo of folder.todos) {
      TodoRepository.insert(todo, null);
      for (const sub of todo.subtasks ?? []) {
        TodoRepository.insert(sub, todo.id);
      }
    }
    for (const mat of folder.materials) {
      MaterialRepository.insert(mat);
    }
    AgentConfigRepository.upsert(folder.id, folder.agentConfig);
    for (const tl of folder.timeline) {
      TimelineRepository.insert(tl);
    }
  }

  // Index all folders using the real Hybrid Context Engine so material_index_state & FTS5 chunks are real!
  await bridge.contextEngine.indexFolder(rfcFolderId, { force: true });
  await bridge.contextEngine.indexFolder(p1FolderId, { force: true });
  await bridge.contextEngine.indexFolder(sandboxFolderId, { force: true });
  await bridge.contextEngine.indexFolder(weeklyFolderId, { force: true });

  // 3. Seed 1 verified Feishu integration adapter + 2 stdio MCP servers
  const feishuAdapter: IntegrationAdapter = {
    id: "int-feishu-arch",
    type: "chat",
    name: "基础架构评审群 · 飞书应用",
    description: "企业自建应用连接器，已授权架构评审群与值班告警群（T2 HITL 门控保护）",
    status: "connected",
    lastSync: now - 18 * 60_000,
    eventsToday: 6,
    config: {
      provider: "Feishu App",
      account: "cli_a8f92e1c4b",
      endpoint: "https://open.feishu.cn/open-apis",
      imapHost: "",
      imapPort: null,
      smtpHost: "",
      smtpPort: null,
      webhookUrl: "",
      authType: "oauth2",
      mode: "feishu_app",
      targets: [
        { id: "oc_arch_review_01", name: "基础架构评审群", targetType: "chat_id" },
        { id: "oc_sre_oncall_02", name: "支付网关 SRE 值班群", targetType: "chat_id" },
      ],
      secretConfigured: {
        apiKey: false,
        clientId: true,
        clientSecret: true,
        username: false,
        password: false,
        token: false,
        webhookUrl: false,
      },
    },
  };
  IntegrationRepository.upsert(feishuAdapter, feishuAdapter.config);

  const fsServer = McpServerRepository.upsert({
    id: "mcp-filesystem-workspace",
    name: "Filesystem Workspace",
    slug: "filesystem-workspace",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "D:/workspace/mission-docs"],
    envAllowlist: ["PATH", "HOME"],
    cwd: "D:/workspace/mission-docs",
    url: null,
    enabled: true,
    trustLevel: "trusted",
  });
  const fsTools: McpToolInfo[] = [
    {
      name: "read_file",
      exposedName: "mcp__filesystem_workspace__read_file",
      description: "读取受控工作区内的 Markdown / 代码文件完整内容（只读 T0）",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    {
      name: "read_multiple_files",
      exposedName: "mcp__filesystem_workspace__read_multiple_files",
      description: "批量读取多个本地文档用于跨文件架构比对",
      inputSchema: { type: "object", properties: { paths: { type: "array" } } },
    },
    {
      name: "list_directory",
      exposedName: "mcp__filesystem_workspace__list_directory",
      description: "列出工作区指定目录下的文档与源码结构",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
    {
      name: "search_files",
      exposedName: "mcp__filesystem_workspace__search_files",
      description: "按文件名 glob 规则快速检索工作区材料",
      inputSchema: { type: "object", properties: { pattern: { type: "string" } } },
    },
    {
      name: "get_file_info",
      exposedName: "mcp__filesystem_workspace__get_file_info",
      description: "查询文件大小、修改时间与只读权限元信息",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
    {
      name: "directory_tree",
      exposedName: "mcp__filesystem_workspace__directory_tree",
      description: "导出目录树 JSON 视图供 Agent 规划检索路径",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
  ];
  McpServerRepository.updateToolCache(fsServer.id, fsTools, "sha256:fs-v1");
  McpServerRepository.updateStatus(fsServer.id, "connected", null);

  const ghServer = McpServerRepository.upsert({
    id: "mcp-github-issues",
    name: "GitHub Issues & PRs",
    slug: "github-issues",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    envAllowlist: ["PATH", "GITHUB_PERSONAL_ACCESS_TOKEN"],
    cwd: null,
    url: null,
    enabled: true,
    trustLevel: "untrusted",
  });
  const ghTools: McpToolInfo[] = [
    {
      name: "list_issues",
      exposedName: "mcp__github_issues__list_issues",
      description: "查询仓库未关闭 Issue 列表与标签（untrusted 默认触发 HITL）",
      inputSchema: { type: "object", properties: { repo: { type: "string" } } },
    },
    {
      name: "get_issue",
      exposedName: "mcp__github_issues__get_issue",
      description: "获取单个 Issue 详情与关联讨论评论",
      inputSchema: { type: "object", properties: { number: { type: "number" } } },
    },
    {
      name: "create_issue",
      exposedName: "mcp__github_issues__create_issue",
      description: "在目标仓库创建故障跟踪 Issue（高风险写副作用 T2/T3）",
      inputSchema: { type: "object", properties: { title: { type: "string" } } },
    },
    {
      name: "add_issue_comment",
      exposedName: "mcp__github_issues__add_issue_comment",
      description: "向指定 Issue 或 PR 追加评审摘要评论",
      inputSchema: { type: "object", properties: { body: { type: "string" } } },
    },
    {
      name: "list_pull_requests",
      exposedName: "mcp__github_issues__list_pull_requests",
      description: "列出关联 PR 状态与 CI 核验结果",
      inputSchema: { type: "object", properties: { state: { type: "string" } } },
    },
    {
      name: "get_pull_request_diff",
      exposedName: "mcp__github_issues__get_pull_request_diff",
      description: "拉取 PR 代码变更 Diff 用于自动化安全复核",
      inputSchema: { type: "object", properties: { pull_number: { type: "number" } } },
    },
    {
      name: "search_code",
      exposedName: "mcp__github_issues__search_code",
      description: "跨仓库搜索关键符号或配置项定义",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
    },
    {
      name: "get_file_contents",
      exposedName: "mcp__github_issues__get_file_contents",
      description: "读取远端分支指定路径文件内容",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
  ];
  McpServerRepository.updateToolCache(ghServer.id, ghTools, "sha256:gh-v1");
  McpServerRepository.updateStatus(ghServer.id, "connected", null);

  // 4. Seed Rich DAG v2 Workflows + Forked Workflow Run with REUSED · $0 steps
  // Clean 3-column diamond layout inside the visible canvas (~700x520) with ZERO overlapping nodes or edge crossings!
  const dagGraph: WorkflowGraph = {
    schemaVersion: 2,
    nodes: [
      {
        id: "trigger",
        type: "trigger",
        label: "材料变更 / 手动触发",
        x: 18,
        y: 16,
        config: { folderId: rfcFolderId },
      },
      {
        id: "agent-triage",
        type: "agent",
        label: "RFC 摘要与风险分级",
        x: 240,
        y: 16,
        config: {
          folderId: rfcFolderId,
          agent: {
            modelProfileId: "deepseek-r1",
            role: "首席存储架构评审 Agent",
            prompt: "检索 RFC 与压测代码，输出风险级别（high/std）与关键性能指标 JSON。",
            inputSource: "trigger",
            outputFormat: "json",
            outputSchema: null,
            temperature: 0.15,
            maxOutputTokens: 2048,
            timeoutMs: 60000,
            retryCount: 1,
          },
        },
      },
      {
        id: "router-risk",
        type: "router",
        label: "风险条件路由",
        x: 18,
        y: 214,
        config: {
          router: {
            mode: "expression",
            defaultPort: "std",
            rules: [{ port: "high", field: "data.riskLevel", op: "eq", value: "high" }],
          },
        },
      },
      {
        id: "branch-agent",
        type: "agent",
        label: "安全与兼容性复核",
        x: 240,
        y: 146,
        config: {
          folderId: rfcFolderId,
          agent: {
            modelProfileId: "deepseek-chat",
            role: "客户端安全审计 Agent",
            prompt: "复核 Schema v10 迁移回滚路径与 Electron 沙箱安全约束。",
            inputSource: "previous",
            outputFormat: "json",
            outputSchema: null,
            temperature: 0.2,
            maxOutputTokens: 1536,
            timeoutMs: 45000,
            retryCount: 1,
          },
        },
      },
      {
        id: "branch-mcp",
        type: "mcp_tool",
        label: "MCP 拉取关联 PR",
        x: 240,
        y: 282,
        config: {
          mcpTool: {
            serverId: ghServer.id,
            toolName: "mcp__github_issues__list_pull_requests",
            argsTemplate: { repo: "mission-platform/core", state: "open" },
          },
        },
      },
      {
        id: "join-merge",
        type: "join",
        label: "并行分支汇合",
        x: 454,
        y: 214,
        config: { join: { mode: "all", onBranchError: "fail_fast" } },
      },
      {
        id: "gate-release",
        type: "approval_gate",
        label: "发布审批门 (T2)",
        x: 454,
        y: 382,
        config: {
          approvalGate: {
            title: "确认冻结 Q3 存储选型 RFC 并通知架构群",
            riskTier: "T2",
            previewTemplate: "汇合安全复核与 PR 检查结果后，向飞书架构群推送最终评审结论。",
          },
        },
      },
    ],
    edges: [
      { id: "e-1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "agent-triage", targetPort: "input", kind: "data" },
      { id: "e-2", sourceNodeId: "agent-triage", sourcePort: "output", targetNodeId: "router-risk", targetPort: "input", kind: "data" },
      { id: "e-3", sourceNodeId: "router-risk", sourcePort: "high", targetNodeId: "branch-agent", targetPort: "input", label: "high", kind: "data" },
      { id: "e-4", sourceNodeId: "router-risk", sourcePort: "high", targetNodeId: "branch-mcp", targetPort: "input", label: "high", kind: "data" },
      { id: "e-5", sourceNodeId: "branch-agent", sourcePort: "output", targetNodeId: "join-merge", targetPort: "input", kind: "data" },
      { id: "e-6", sourceNodeId: "branch-mcp", sourcePort: "output", targetNodeId: "join-merge", targetPort: "input", kind: "data" },
      { id: "e-7", sourceNodeId: "join-merge", sourcePort: "output", targetNodeId: "gate-release", targetPort: "input", kind: "data" },
    ],
  };

  const wfDagInput: UpsertWorkflowInput = {
    name: "RFC 评审与安全发布流水线 (DAG v2)",
    enabled: true,
    trigger: { type: "manual", folderId: rfcFolderId, label: "材料变更 / 手动触发" },
    conditions: [],
    actions: dagGraph.nodes.slice(1).map((n) => ({
      id: n.id,
      type: n.type as UpsertWorkflowInput["actions"][number]["type"],
      label: n.label,
      config: n.config,
    })),
    layout: [
      { id: "node-trigger", kind: "trigger", refId: "trigger", x: 18, y: 16 },
      ...dagGraph.nodes.slice(1).map((n) => ({
        id: \`node-\${n.id}\`,
        kind: "action" as const,
        refId: n.id,
        x: n.x,
        y: n.y,
      })),
    ],
    graph: dagGraph,
  };
  const wfDag = createWorkflow(wfDagInput);
  WorkflowRepository.recordResult(wfDag.id, "success", null);
  WorkflowRepository.recordResult(wfDag.id, "success", null);
  WorkflowRepository.recordResult(wfDag.id, "success", null);

  // Additional realistic workflows for Workflow Overview screenshot
  const p1Graph: WorkflowGraph = {
    schemaVersion: 2,
    nodes: [
      { id: "trigger", type: "trigger", label: "新待办创建触发", x: 32, y: 80, config: { folderId: p1FolderId } },
      { id: "p1-router", type: "router", label: "故障等级路由 (P0/P1)", x: 260, y: 80, config: { router: { mode: "expression", defaultPort: "p2", rules: [{ port: "p1", field: "data.priority", op: "eq", value: "high" }] } } },
      { id: "p1-mcp", type: "mcp_tool", label: "MCP 创建 GitHub 跟踪单", x: 500, y: 40, config: { mcpTool: { serverId: ghServer.id, toolName: "mcp__github_issues__create_issue" } } },
      { id: "p1-gate", type: "approval_gate", label: "值班群通知审批门", x: 740, y: 80, config: { approvalGate: { title: "确认发送 P1 值班通告", riskTier: "T2" } } },
    ],
    edges: [
      { id: "p1e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "p1-router", targetPort: "input", kind: "data" },
      { id: "p1e2", sourceNodeId: "p1-router", sourcePort: "p1", targetNodeId: "p1-mcp", targetPort: "input", kind: "data" },
      { id: "p1e3", sourceNodeId: "p1-mcp", sourcePort: "output", targetNodeId: "p1-gate", targetPort: "input", kind: "data" },
    ],
  };
  const wfP1 = createWorkflow({
    name: "P1 故障值班自动分诊与对账流",
    enabled: true,
    trigger: { type: "todo_created", folderId: p1FolderId, label: "新待办创建触发" },
    conditions: [],
    actions: p1Graph.nodes.slice(1).map((n) => ({
      id: n.id,
      type: n.type as UpsertWorkflowInput["actions"][number]["type"],
      label: n.label,
      config: n.config,
    })),
    layout: [
      { id: "node-trigger", kind: "trigger", refId: "trigger", x: 32, y: 80 },
      ...p1Graph.nodes.slice(1).map((n) => ({ id: \`node-\${n.id}\`, kind: "action" as const, refId: n.id, x: n.x, y: n.y })),
    ],
    graph: p1Graph,
  });
  WorkflowRepository.recordResult(wfP1.id, "success", null);
  WorkflowRepository.recordResult(wfP1.id, "success", null);

  const wfWeekly = createWorkflow({
    name: "每周架构评审摘要归档",
    enabled: true,
    trigger: { type: "schedule", folderId: weeklyFolderId, label: "每周五 17:30 定时汇总", intervalMin: 1440 },
    conditions: [],
    actions: [
      {
        id: "wk-agent",
        type: "agent",
        label: "Qwen-Turbo 汇总本周结论",
        config: {
          folderId: weeklyFolderId,
          agent: {
            modelProfileId: "qwen-turbo",
            role: "研发效能周报整理 Agent",
            prompt: "汇总本周 RFC 与故障复盘要点，输出结构化 Markdown 周报。",
            inputSource: "trigger",
            outputFormat: "markdown",
            outputSchema: null,
            temperature: 0.2,
            maxOutputTokens: 2048,
            timeoutMs: 45000,
            retryCount: 1,
          },
        },
      },
      { id: "wk-art", type: "save_artifact", label: "写入本地 Markdown 周报", config: { artifactName: "arch-weekly-digest", artifactFormat: "markdown" } },
      { id: "wk-feishu", type: "send_feishu_message", label: "推送至飞书架构评审群", config: { integrationId: feishuAdapter.id, integrationTargetId: "oc_arch_review_01" } },
    ],
    layout: [
      { id: "node-trigger", kind: "trigger", refId: "trigger", x: 32, y: 76 },
      { id: "node-wk-agent", kind: "action", refId: "wk-agent", x: 268, y: 76 },
      { id: "node-wk-art", kind: "action", refId: "wk-art", x: 504, y: 76 },
      { id: "node-wk-feishu", kind: "action", refId: "wk-feishu", x: 740, y: 76 },
    ],
  });
  WorkflowRepository.recordResult(wfWeekly.id, "success", null);

  const wfSandbox = createWorkflow({
    name: "客户端沙箱与 CSP 合规夜间巡检",
    enabled: false,
    trigger: { type: "schedule", folderId: sandboxFolderId, label: "每日 02:00 定时巡检", intervalMin: 1440 },
    conditions: [],
    actions: [
      { id: "sb-mcp", type: "mcp_tool", label: "MCP 扫描 Preload 白名单", config: { mcpTool: { serverId: fsServer.id, toolName: "mcp__filesystem_workspace__search_files" } } },
      { id: "sb-tl", type: "write_timeline", label: "记录巡检合规报告", config: { folderId: sandboxFolderId, message: "沙箱巡检完成" } },
    ],
    layout: [
      { id: "node-trigger", kind: "trigger", refId: "trigger", x: 32, y: 76 },
      { id: "node-sb-mcp", kind: "action", refId: "sb-mcp", x: 280, y: 76 },
      { id: "node-sb-tl", kind: "action", refId: "sb-tl", x: 528, y: 76 },
    ],
  });
  void wfSandbox;

  // Seed source + forked workflow runs for wfDag
  const sourceWfRunId = "wfr-rfc-001";
  WorkflowRunRepository.insert({
    id: sourceWfRunId,
    workflowId: wfDag.id,
    status: "success",
    triggerType: "manual",
    folderId: rfcFolderId,
    message: "初次全量执行完成（7 节点全部成功）",
    startedAt: now - 38 * 60_000,
    finishedAt: now - 37 * 60_000,
    planVersion: 1,
    resumedFromRunId: null,
    forkFromStepId: null,
  });
  const dagStepIds = ["trigger", "agent-triage", "router-risk", "branch-agent", "branch-mcp", "join-merge", "gate-release"];
  WorkflowStepRunRepository.initialize(sourceWfRunId, dagStepIds);
  WorkflowStepRunRepository.markSucceeded(sourceWfRunId, "trigger", { data: { folderId: rfcFolderId, event: "manual" } }, null, { latencyMs: 6, costUsd: 0 });
  WorkflowStepRunRepository.markSucceeded(sourceWfRunId, "agent-triage", { data: { riskLevel: "high", p95Ms: 18.4 } }, null, { latencyMs: 1640, costUsd: 0.0054 });
  WorkflowStepRunRepository.markSucceeded(sourceWfRunId, "router-risk", { data: { selectedPort: "high" } }, null, { latencyMs: 11, costUsd: 0 });
  WorkflowStepRunRepository.markSucceeded(sourceWfRunId, "branch-agent", { data: { sandboxOk: true, issues: 0 } }, null, { latencyMs: 1320, costUsd: 0.0038 });
  WorkflowStepRunRepository.markSucceeded(sourceWfRunId, "branch-mcp", { data: { openPrs: 2, checksPassed: true } }, null, { latencyMs: 310, costUsd: 0 });
  WorkflowStepRunRepository.markSucceeded(sourceWfRunId, "join-merge", { data: { mergedBranches: ["branch-agent", "branch-mcp"] } }, null, { latencyMs: 9, costUsd: 0 });
  WorkflowStepRunRepository.markSucceeded(sourceWfRunId, "gate-release", { data: { approvedBy: "operator", verdict: "approved" } }, null, { latencyMs: 420, costUsd: 0 });

  const forkedWorkflowRunId = "wfr-rfc-002";
  WorkflowRunRepository.insert({
    id: forkedWorkflowRunId,
    workflowId: wfDag.id,
    status: "success",
    triggerType: "manual",
    folderId: rfcFolderId,
    message: "从 branch-agent 分叉重放完成（上游 3 节点 $0 零成本复用，并行分支汇总通过）",
    startedAt: now - 9 * 60_000,
    finishedAt: now - 8 * 60_000,
    planVersion: 1,
    resumedFromRunId: sourceWfRunId,
    forkFromStepId: "branch-agent",
  });
  WorkflowStepRunRepository.initialize(forkedWorkflowRunId, dagStepIds);
  const srcSteps = WorkflowStepRunRepository.list(sourceWfRunId);
  const db = getDb();
  for (const reusedId of ["trigger", "agent-triage", "router-risk"]) {
    const src = srcSteps.find((s) => s.stepId === reusedId)!;
    db.prepare(\`
      UPDATE workflow_step_runs
      SET status = 'succeeded',
          output_json = ?,
          reused_from_run_id = ?,
          latency_ms = 0,
          cost_usd = 0,
          attempts = 0,
          started_at = ?,
          finished_at = ?
      WHERE run_id = ? AND step_id = ?;
    \`).run(JSON.stringify(src.output), sourceWfRunId, now - 9 * 60_000, now - 9 * 60_000, forkedWorkflowRunId, reusedId);
  }
  WorkflowStepRunRepository.markSucceeded(
    forkedWorkflowRunId,
    "branch-agent",
    { data: { sandboxOk: true, cspVerified: true, cite: "[cite:storage-rfc-v2.md#L11-L26]" } },
    null,
    { latencyMs: 1180, costUsd: 0.0031 },
  );
  WorkflowStepRunRepository.markSucceeded(
    forkedWorkflowRunId,
    "branch-mcp",
    { data: { server: "github-issues", openPrs: 2, ci: "green" } },
    null,
    { latencyMs: 264, costUsd: 0 },
  );
  WorkflowStepRunRepository.markSucceeded(
    forkedWorkflowRunId,
    "join-merge",
    { data: { mode: "all", readyForRelease: true } },
    null,
    { latencyMs: 8, costUsd: 0 },
  );
  WorkflowStepRunRepository.markSucceeded(
    forkedWorkflowRunId,
    "gate-release",
    { data: { riskTier: "T2", approved: true, target: "基础架构评审群" } },
    null,
    { latencyMs: 540, costUsd: 0 },
  );

  // 5. Seed Agent Runs + Steps (source run + forked run with REUSED · $0 · 0ms + waiting_approval + crash T3 run)
  const { run: sourceAgentRun } = AgentRunRepository.enqueue({
    folderId: rfcFolderId,
    todoId: "todo-rfc-1",
    source: "manual",
    lockKey: "folder:" + rfcFolderId,
    model: "deepseek-reasoner",
  });
  AgentRunRepository.claimNext();
  AgentRunStepRepository.insert({
    runId: sourceAgentRun.id,
    stepIndex: 0,
    subIndex: 0,
    stepType: "llm_turn",
    status: "succeeded",
    modelProfileId: "deepseek-r1",
    model: "deepseek-reasoner",
    outputJson: JSON.stringify({
      content: "已分析任务舱待办与 4 份本地材料，准备调用 builtin__context_search 核实双轨 FTS5 与 Float32 基准延迟指标。",
      toolCalls: ["builtin__context_search"],
      finishReason: "tool_calls",
    }),
    ttftMs: 440,
    latencyMs: 1820,
    promptTokens: 2180,
    completionTokens: 480,
    startedAt: now - 32 * 60_000,
    finishedAt: now - 32 * 60_000 + 1820,
  });
  AgentRunStepRepository.insert({
    runId: sourceAgentRun.id,
    stepIndex: 1,
    subIndex: 0,
    stepType: "tool_call",
    status: "succeeded",
    toolName: "builtin__context_search",
    riskTier: "T0",
    argsJson: JSON.stringify({ folderId: rfcFolderId, query: "FTS5 trigram Float32 延迟", tokenBudget: 3200 }),
    outputJson: JSON.stringify({
      hits: 3,
      topCitation: "[cite:storage-rfc-v2.md#L7-L14]",
      summary: "12,000 切片压测混合检索 P95=18.4ms，内存增量 <24MB",
    }),
    latencyMs: 36,
    startedAt: now - 32 * 60_000 + 1860,
    finishedAt: now - 32 * 60_000 + 1896,
  });
  AgentRunRepository.updateUsage(sourceAgentRun.id, 2180, 480, 0.00225);
  AgentRunRepository.finish(sourceAgentRun.id, "succeeded", {
    summary: "已完成 Q3 存储引擎选型初版比对分析并提取关键基准数据。",
    error: null,
    errorCode: null,
  });

  // Forked run from step 1 -> step 0 automatically marked REUSED · $0 · 0ms!
  const forkedAgentRun = forkAgentRun({
    sourceRunId: sourceAgentRun.id,
    fromStepIndex: 1,
    overrideMessage: "补充安全沙箱约束校验，并草拟飞书架构评审群 Sign-off 通知",
    modelProfileOverride: "deepseek-chat",
    dryRunSideEffects: false,
  });
  AgentRunRepository.claimSpecific(forkedAgentRun.id);

  // Add step 2 (tool_call), step 3 (llm_turn), step 4 (waiting_approval T2 feishu_send)
  const forkBaseTs = now - 14_000;
  AgentRunStepRepository.insert({
    runId: forkedAgentRun.id,
    stepIndex: 2,
    subIndex: 0,
    stepType: "tool_call",
    status: "succeeded",
    toolName: "builtin__context_search",
    riskTier: "T0",
    argsJson: JSON.stringify({
      folderId: rfcFolderId,
      query: "FTS5 trigram BEGIN IMMEDIATE safeStorage",
      tokenBudget: 4000,
    }),
    outputJson: JSON.stringify({
      matchedChunks: 3,
      citations: [
        "[cite:storage-rfc-v2.md#L7-L14]",
        "[cite:benchmark-sqlite-wal.ts#L12-L21]",
        "[cite:storage-rfc-v2.md#L16-L18]",
      ],
      degradedMode: "fts_only",
    }),
    latencyMs: 42,
    startedAt: forkBaseTs + 120,
    finishedAt: forkBaseTs + 162,
  });
  AgentRunStepRepository.insert({
    runId: forkedAgentRun.id,
    stepIndex: 3,
    subIndex: 0,
    stepType: "llm_turn",
    status: "succeeded",
    modelProfileId: "deepseek-chat",
    model: "deepseek-chat",
    outputJson: JSON.stringify({
      content: "已结合 3 处本地材料引用锚点生成 RFC 评审结论，准备通过 builtin__feishu_send 发送至「基础架构评审群」，因属于 T2 外部副作用已暂停等待人工审批。",
      toolCalls: ["builtin__feishu_send"],
      finishReason: "tool_calls",
    }),
    ttftMs: 360,
    latencyMs: 1290,
    promptTokens: 2840,
    completionTokens: 540,
    startedAt: forkBaseTs + 210,
    finishedAt: forkBaseTs + 1500,
  });
  const feishuStep = AgentRunStepRepository.insert({
    runId: forkedAgentRun.id,
    stepIndex: 4,
    subIndex: 0,
    stepType: "tool_call",
    status: "waiting_approval",
    toolName: "builtin__feishu_send",
    riskTier: "T2",
    argsJson: JSON.stringify({
      adapterId: feishuAdapter.id,
      targetChat: "基础架构评审群",
      messageType: "text",
      content:
        "【Q3 存储引擎选型 RFC】双轨 FTS5(trigram+unicode61)+Float32 混合检索 P95=18.4ms，零原生依赖与 BEGIN IMMEDIATE 租约均已通过验证，请于今日 18:00 前完成 Sign-off。",
    }),
    latencyMs: 18,
    startedAt: forkBaseTs + 1540,
    finishedAt: null,
  });
  AgentRunRepository.updateUsage(forkedAgentRun.id, 2840, 540, 0.00136);
  AgentRunRepository.pauseForApproval(
    forkedAgentRun.id,
    4,
    "已复用步骤 #0（$0/0ms），检索 3 处证据后挂起等待 T2 飞书推送审批",
  );
  // Adjust timestamps on forked run so waterfall timeline spans cleanly across 2.2s
  db.prepare("UPDATE agent_runs SET started_at = ?, queued_at = ? WHERE id = ?;").run(
    forkBaseTs,
    forkBaseTs - 500,
    forkedAgentRun.id,
  );
  db.prepare("UPDATE agent_run_steps SET started_at = ?, finished_at = ? WHERE run_id = ? AND step_index <= 1;").run(
    forkBaseTs,
    forkBaseTs + 30,
    forkedAgentRun.id,
  );

  // Crash-recovery T3 Agent Run on folder-p1
  const { run: crashRun } = AgentRunRepository.enqueue({
    folderId: p1FolderId,
    todoId: "todo-p1-2",
    source: "heartbeat",
    lockKey: "folder:" + p1FolderId,
    model: "deepseek-chat",
  });
  AgentRunRepository.claimSpecific(crashRun.id);
  AgentRunStepRepository.insert({
    runId: crashRun.id,
    stepIndex: 0,
    subIndex: 0,
    stepType: "llm_turn",
    status: "succeeded",
    modelProfileId: "deepseek-chat",
    model: "deepseek-chat",
    outputJson: JSON.stringify({ content: "已定位支付网关 429 重试风暴根因，准备调用 GitHub MCP 创建 P1 跟踪 Issue。" }),
    ttftMs: 390,
    latencyMs: 1120,
    promptTokens: 1620,
    completionTokens: 340,
    startedAt: now - 25 * 60_000,
    finishedAt: now - 25 * 60_000 + 1120,
  });
  const crashStep = AgentRunStepRepository.insert({
    runId: crashRun.id,
    stepIndex: 1,
    subIndex: 0,
    stepType: "tool_call",
    status: "waiting_approval",
    toolName: "mcp__github_issues__create_issue",
    riskTier: "T3",
    argsJson: JSON.stringify({
      repo: "mission-platform/payment-gateway",
      title: "[P1 复盘] 熔断阈值漂移导致上游 429 重试风暴",
      labels: ["incident-p1", "circuit-breaker", "action-item"],
      assignees: ["oncall-sre"],
    }),
    error: "应用在外部副作用执行期间中断，需人工核对目标仓库是否已落库",
    startedAt: now - 25 * 60_000 + 1180,
    finishedAt: now - 24 * 60_000,
  });
  AgentRunRepository.updateUsage(crashRun.id, 1620, 340, 0.00081);
  AgentRunRepository.pauseForApproval(
    crashRun.id,
    1,
    "支付网关 P1 跟踪 Issue 在崩溃恢复时挂起，等待 T3 人工对账",
  );
  db.prepare("UPDATE agent_runs SET error_code = 'UNCERTAIN_SIDE_EFFECT_ON_CRASH', queued_at = ? WHERE id = ?;").run(
    now - 25 * 60_000,
    crashRun.id,
  );

  // Additional completed heartbeat run on folder-weekly
  const { run: weeklyRun } = AgentRunRepository.enqueue({
    folderId: weeklyFolderId,
    todoId: "todo-wk-1",
    source: "heartbeat",
    lockKey: "folder:" + weeklyFolderId,
    model: "qwen-turbo-latest",
  });
  AgentRunRepository.claimSpecific(weeklyRun.id);
  AgentRunStepRepository.insert({
    runId: weeklyRun.id,
    stepIndex: 0,
    subIndex: 0,
    stepType: "llm_turn",
    status: "succeeded",
    modelProfileId: "qwen-turbo",
    model: "qwen-turbo-latest",
    outputJson: JSON.stringify({ content: "已汇总 W48 架构评审要点并输出本地 Markdown 周报产物。" }),
    ttftMs: 260,
    latencyMs: 920,
    promptTokens: 1480,
    completionTokens: 410,
    startedAt: now - 55 * 60_000,
    finishedAt: now - 55 * 60_000 + 920,
  });
  AgentRunRepository.updateUsage(weeklyRun.id, 1480, 410, 0.00016);
  AgentRunRepository.finish(weeklyRun.id, "succeeded", {
    summary: "已汇总本周 4 份架构评审文档并写入本地 Markdown 产物。",
    error: null,
    errorCode: null,
  });
  db.prepare("UPDATE agent_runs SET queued_at = ?, started_at = ?, finished_at = ? WHERE id = ?;").run(
    now - 56 * 60_000,
    now - 56 * 60_000 + 300,
    now - 56 * 60_000 + 1250,
    weeklyRun.id,
  );

  // 6. Seed 2 Pending HITL Approvals (1 T2 builtin__feishu_send + 1 T3 UNCERTAIN_SIDE_EFFECT_ON_CRASH)
  ApprovalRepository.createPending({
    sourceType: "agent_run",
    runId: forkedAgentRun.id,
    stepId: feishuStep.id,
    iteration: 4,
    riskTier: "T2",
    reasonCode: "PRE_EXEC_SIDE_EFFECT",
    toolName: "builtin__feishu_send",
    proposedArgsJson: feishuStep.argsJson!,
    previewText:
      "将向飞书「基础架构评审群」推送「Q3 存储引擎选型 RFC」评审结论与基准测试摘要（引用 3 处本地材料 [cite] 锚点），推送后不可撤回。",
    idempotencyKey: "demo-hitl-feishu-rfc-1",
    expiresAt: now + 2 * hour,
  });

  ApprovalRepository.createPending({
    sourceType: "agent_run",
    runId: crashRun.id,
    stepId: crashStep.id,
    iteration: 1,
    riskTier: "T3",
    reasonCode: "UNCERTAIN_SIDE_EFFECT_ON_CRASH",
    toolName: "mcp__github_issues__create_issue",
    proposedArgsJson: crashStep.argsJson!,
    previewText:
      "上次运行在调用 mcp__github_issues__create_issue 创建 P1 故障复盘 Issue 期间中断。请先核查 mission-platform/payment-gateway 仓库：若已生成请点「标记外部已完成」，未生成再批准重试。",
    idempotencyKey: "demo-hitl-crash-github-2",
  });

  // 7. Seed ModelRouter HALF_OPEN breaker state cleanly via public routeChat() API + rich Usage Ledger ($1.42 / $5.00 today)
  setClock(now - 45_000);
  for (let i = 0; i < 3; i += 1) {
    try {
      await router.routeChat(
        { profileId: "orcarouter-backup", runKind: "agent", folderId: p1FolderId, estimatedInputTokens: 800 },
        [{ role: "user", content: "health probe" }],
        {},
        async () => {
          const err = new Error("HTTP 429 rate_limit_exceeded: upstream quota throttled") as Error & { status: number };
          err.status = 429;
          throw err;
        },
      );
    } catch {
      // expected retryable failure to trip breaker -> open (cooldown 30s) -> half_open at now
    }
  }
  // Remove synthetic probe ledger noise and write crisp, exact telemetry rows
  db.prepare("DELETE FROM llm_usage_ledger;").run();
  setClock(now);

  // Today entries totaling exactly $1.4200 across 3 active models + 1 fallback recorded!
  // DeepSeek-R1: 9 calls, $0.8420 | DeepSeek-Chat: 18 calls, $0.4680 (1 fallback) | Qwen-Turbo: 16 calls, $0.1100
  const todayBase = now - 3 * hour;
  const r1Calls = 9;
  for (let i = 0; i < r1Calls; i += 1) {
    UsageLedgerRepository.insert({
      id: \`ul-r1-\${i}\`,
      runId: sourceAgentRun.id,
      runKind: i % 3 === 0 ? "workflow" : "agent",
      stepId: \`step-r1-\${i}\`,
      folderId: i % 2 === 0 ? rfcFolderId : sandboxFolderId,
      modelProfileId: "deepseek-r1",
      modelResolved: "deepseek-reasoner",
      fallbackFromProfileId: null,
      ttftMs: 480 + (i % 3) * 45,
      latencyMs: 1720 + (i % 4) * 160,
      promptTokens: 3200,
      completionTokens: 820,
      cachedTokens: 640,
      costUsd: i === r1Calls - 1 ? 0.842 - 0.0935 * (r1Calls - 1) : 0.0935,
      status: "ok",
      errorCode: null,
      createdAt: todayBase + i * 11 * 60_000,
    });
  }
  const chatCalls = 18;
  for (let i = 0; i < chatCalls; i += 1) {
    UsageLedgerRepository.insert({
      id: \`ul-chat-\${i}\`,
      runId: forkedAgentRun.id,
      runKind: i % 4 === 0 ? "workflow" : "agent",
      stepId: \`step-chat-\${i}\`,
      folderId: i % 2 === 0 ? rfcFolderId : p1FolderId,
      modelProfileId: "deepseek-chat",
      modelResolved: "deepseek-chat",
      fallbackFromProfileId: i === 5 ? "orcarouter-backup" : null,
      ttftMs: 370 + (i % 4) * 30,
      latencyMs: 1180 + (i % 5) * 140,
      promptTokens: 2400,
      completionTokens: 610,
      cachedTokens: 480,
      costUsd: i === chatCalls - 1 ? 0.468 - 0.026 * (chatCalls - 1) : 0.026,
      status: "ok",
      errorCode: null,
      createdAt: todayBase + i * 7 * 60_000,
    });
  }
  const qwenCalls = 16;
  for (let i = 0; i < qwenCalls; i += 1) {
    UsageLedgerRepository.insert({
      id: \`ul-qwen-\${i}\`,
      runId: weeklyRun.id,
      runKind: i % 3 === 0 ? "copilot" : "agent",
      stepId: \`step-qwen-\${i}\`,
      folderId: weeklyFolderId,
      modelProfileId: "qwen-turbo",
      modelResolved: "qwen-turbo-latest",
      fallbackFromProfileId: null,
      ttftMs: 290 + (i % 3) * 28,
      latencyMs: 820 + (i % 4) * 90,
      promptTokens: 1850,
      completionTokens: 420,
      cachedTokens: 320,
      costUsd: i === qwenCalls - 1 ? 0.11 - 0.0068 * (qwenCalls - 1) : 0.0068,
      status: "ok",
      errorCode: null,
      createdAt: todayBase + i * 8 * 60_000,
    });
  }
  // 1 error ledger entry on orcarouter-backup matching the fallback
  UsageLedgerRepository.insert({
    id: "ul-orca-err-1",
    runId: crashRun.id,
    runKind: "agent",
    stepId: "step-orca-err",
    folderId: p1FolderId,
    modelProfileId: "orcarouter-backup",
    modelResolved: "claude-3.7-sonnet",
    fallbackFromProfileId: null,
    ttftMs: null,
    latencyMs: 640,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    status: "error",
    errorCode: "HTTP_429",
    createdAt: now - 45_000,
  });
  // Historical 7D entries (2-5 days ago) so 7D spend is realistically > today spend
  for (let d = 1; d <= 4; d += 1) {
    UsageLedgerRepository.insert({
      id: \`ul-hist-\${d}\`,
      runId: null,
      runKind: "agent",
      stepId: null,
      folderId: rfcFolderId,
      modelProfileId: "deepseek-chat",
      modelResolved: "deepseek-chat",
      fallbackFromProfileId: null,
      ttftMs: 410,
      latencyMs: 1320,
      promptTokens: 18000,
      completionTokens: 5400,
      cachedTokens: 3200,
      costUsd: 1.24,
      status: "ok",
      errorCode: null,
      createdAt: now - d * day - 2 * hour,
    });
  }

  return {
    rfcFolderId,
    dagWorkflowId: wfDag.id,
    forkedWorkflowRunId,
    forkedAgentRunId: forkedAgentRun.id,
  };
}

function registerCoreIpc(): void {
  ipcMain.handle("app:version", () => "0.1.0");
  ipcMain.handle("app:platform", () => process.platform);
  ipcMain.handle("app:update:check", () => ({
    currentVersion: "0.1.0",
    updateAvailable: false,
    manifest: null,
    error: null,
  }));
  ipcMain.handle("folder:list", () => getAllFoldersWithDetails());
  ipcMain.handle("folder:get", (_e, id: string) => getFolderDetail(id));
  ipcMain.handle("integration:list", () => getAllIntegrations());
  ipcMain.handle("workflow:list", () => getAllWorkflows());
  ipcMain.handle("workflow:runs", (_e, id: string) => getWorkflowRuns(id));
  ipcMain.handle("workflow:steps", (_e, runId: string) => WorkflowStepRunRepository.list(runId));
  ipcMain.handle("config:get", () => publicConfig(liveConfig));
  ipcMain.handle("config:set", (_e, partial: Partial<AppConfig>) => {
    liveConfig = { ...liveConfig, ...partial };
    return publicConfig(liveConfig);
  });
  ipcMain.handle("agent:schedulerStatus", () => ({
    scheduled: true,
    running: false,
    state: "idle",
    intervalMin: 30,
    activeRunId: null,
    activeRunStartedAt: null,
    lastRunFinishedAt: Date.now() - 8 * 60_000,
    lastError: null,
    nextRunAt: Date.now() + 22 * 60_000,
  }));
  ipcMain.handle("agent:runs", (_e, folderId?: string | null, limit = 50) =>
    folderId
      ? AgentRunRepository.listRecentByFolder(folderId, Math.min(Math.max(limit, 1), 100))
      : AgentRunRepository.listRecent(Math.min(Math.max(limit, 1), 100)),
  );
  ipcMain.handle("material:checkAvailability", (_e, folderId: string) => {
    const folder = getFolderDetail(folderId);
    return folder ? inspectMaterialAvailability(folder.materials) : [];
  });
  ipcMain.handle("settings:get", (_e, key: string) => {
    if (key === "globalShortcut") return liveConfig.system.globalShortcut;
    if (key === "openAtLogin") return false;
    if (key === "heartbeatInterval") return liveConfig.agent.heartbeatIntervalMin;
    return null;
  });
  ipcMain.handle("settings:set", () => true);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function captureToFile(win: BrowserWindow, filename: string): Promise<{ filename: string; bytes: number }> {
  await sleep(180);
  const image = await win.webContents.capturePage();
  const png = image.toPNG();
  const fullPath = path.join(outDir, filename);
  fs.writeFileSync(fullPath, png);
  return { filename, bytes: png.length };
}

async function waitForStableDom(win: BrowserWindow, ms = 700): Promise<void> {
  await sleep(ms);
  await win.webContents.executeJavaScript(\`
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  \`);
}

async function runCapture(): Promise<void> {
  const report: {
    passed: boolean;
    captured: Array<{ filename: string; bytes: number }>;
    consoleErrors: string[];
    uncaughtErrors: string[];
    fatalError: string | null;
  } = {
    passed: false,
    captured: [],
    consoleErrors: [],
    uncaughtErrors: [],
    fatalError: null,
  };

  let bridge: ReturnType<typeof createRuntimeBridge> | null = null;
  let win: BrowserWindow | null = null;
  let clockMs = Date.now();
  const demoRouter = new ModelRouter({
    getConfig: () => liveConfig,
    now: () => clockMs,
  });

  try {
    initDatabase({ dbPath: path.join(userDataDir, "mission.db") });
    migrateDatabase();

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders: Record<string, string[]> = {};
      if (details.responseHeaders) {
        for (const [k, v] of Object.entries(details.responseHeaders)) {
          if (k.toLowerCase() !== "content-security-policy") {
            responseHeaders[k] = v;
          }
        }
      }
      responseHeaders["Content-Security-Policy"] = [PROD_CSP];
      callback({ responseHeaders });
    });

    bridge = createRuntimeBridge({
      ipcMain,
      getConfig: () => liveConfig,
      getUserDataDir: () => userDataDir,
      getArtifactRoot: () => artifactRoot,
      modelRouter: demoRouter,
      sendToMainWindow: (channel, payload) => {
        if (win && !win.isDestroyed()) {
          win.webContents.send(channel, payload);
        }
      },
    });
    registerCoreIpc();

    const seeded = await seedDemoDatabase(bridge, demoRouter, (ms) => {
      clockMs = ms;
    });

    win = new BrowserWindow({
      width: 1440,
      height: 920,
      show: false,
      backgroundColor: "#f8fafc",
      webPreferences: {
        preload: preloadFile,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    win.webContents.on("console-message", (...args: unknown[]) => {
      let level = 0;
      let message = "";
      if (typeof args[1] === "number") {
        level = args[1];
        message = String(args[2] ?? "");
      } else if (args[0] && typeof args[0] === "object" && "level" in args[0]) {
        const ev = args[0] as { level: string | number; message?: string };
        level = ev.level === "error" ? 3 : Number(ev.level) || 0;
        message = String(ev.message ?? "");
      }
      if (level >= 3) report.consoleErrors.push(message);
    });

    win.webContents.on("render-process-gone", (_e, details) => {
      report.uncaughtErrors.push("render-process-gone: " + JSON.stringify(details));
    });
    win.webContents.on("did-fail-load", (_e, code, desc, url) => {
      report.uncaughtErrors.push(\`did-fail-load (\${code}): \${desc} @ \${url}\`);
    });

    await win.loadFile(rendererFile);
    await win.webContents.executeJavaScript(\`
      window.__mcShotErrors = [];
      window.addEventListener("error", (ev) => window.__mcShotErrors.push(String(ev.message || ev.error)));
      window.addEventListener("unhandledrejection", (ev) => window.__mcShotErrors.push(String(ev.reason)));
      localStorage.setItem("mission-console:locale", "zh-CN");
      localStorage.setItem("mission-console:theme:v2", "light");
    \`);
    await waitForStableDom(win, 900);

    // Ensure Copilot right panel is closed so main workspace uses full crisp 1440px width
    await win.webContents.executeJavaScript(\`
      (() => {
        const copilotBtn = document.querySelector('button[title*="副驾"], button[title*="copilot" i]');
        const hasCopilotPanel = document.body.innerText.includes("AI 副驾") && document.body.innerText.includes("下达指令");
        if (hasCopilotPanel && copilotBtn) copilotBtn.click();
      })()
    \`);
    await waitForStableDom(win, 500);

    // Helper: pump hidden-window BeginFrame & wait until predicate returns true
    async function waitForCondition(expr: string, timeoutMs = 8000): Promise<boolean> {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        await win!.webContents.capturePage();
        const ok = await win!.webContents.executeJavaScript(\`Boolean(\${expr})\`);
        if (ok) return true;
        await sleep(100);
      }
      return false;
    }

    // Helper: wait until AnimatePresence outlet wrapper & all visible motion blocks have opacity >= 0.99
    async function waitForAnimationsSettled(timeoutMs = 5000): Promise<void> {
      await waitForCondition(\`(() => {
        const mainOutlet = document.querySelector("main .overflow-y-auto");
        if (!mainOutlet) return false;
        const outletOpacity = parseFloat(getComputedStyle(mainOutlet).opacity || "1");
        if (outletOpacity < 0.98) return false;
        const nodes = Array.from(mainOutlet.querySelectorAll("div, article, section"));
        return nodes.every((el) => {
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") return true;
          const op = parseFloat(style.opacity || "1");
          return op === 0 ? true : op >= 0.95 || el.className.includes("opacity-");
        });
      })()\`, timeoutMs);
      await win!.webContents.capturePage();
      await sleep(180);
    }

    // 1. Dashboard
    await win.webContents.executeJavaScript('window.location.hash = "#/";');
    await waitForCondition('document.body.innerText.includes("模型路由健康与预算遥测") && document.body.innerText.includes("HALF_OPEN")');
    await waitForAnimationsSettled();
    await win.webContents.executeJavaScript(\`
      (() => {
        const main = document.querySelector("main .overflow-y-auto");
        if (main) main.scrollTop = 0;
      })()
    \`);
    report.captured.push(await captureToFile(win, "dashboard.png"));

    // 2. Folders Grid — wait specifically for Folders page heading & all 4 cards at full opacity
    await win.webContents.executeJavaScript('window.location.hash = "#/folders";');
    await waitForCondition(\`(() => {
      const h1 = document.querySelector("main h1");
      const cards = document.querySelectorAll('main a[href*="#/folders/"]');
      if (!h1 || !(h1.textContent || "").includes("任务舱") || cards.length < 4) return false;
      const wrapper = document.querySelector("main .overflow-y-auto");
      return wrapper && parseFloat(getComputedStyle(wrapper).opacity || "0") > 0.98 &&
        Array.from(cards).every((c) => parseFloat(getComputedStyle(c.parentElement || c).opacity || "0") > 0.98);
    })()\`);
    await waitForAnimationsSettled();
    report.captured.push(await captureToFile(win, "folders.png"));

    // 3. Folder Detail + Live Hybrid Context Search with [cite:...] AND MaterialList visible below
    await win.webContents.executeJavaScript(\`window.location.hash = "#/folders/\${seeded.rfcFolderId}";\`);
    await waitForCondition('document.body.innerText.includes("上下文索引与混合检索") && document.body.innerText.includes("就绪") && document.body.innerText.includes("storage-rfc-v2.md")');
    await waitForAnimationsSettled();
    await win.webContents.executeJavaScript(\`
      (async () => {
        const input = document.querySelector('input[placeholder*="混合语义"], input[placeholder*="Hybrid"]');
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
          setter?.call(input, "12,000 切片压测");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          await new Promise((r) => setTimeout(r, 120));
          const form = input.closest("form");
          const submitBtn = form?.querySelector('button[type="submit"]');
          if (submitBtn) submitBtn.click();
        }
      })()
    \`);
    await waitForCondition('document.body.innerText.includes("[cite:")');
    await waitForAnimationsSettled();
    report.captured.push(await captureToFile(win, "folder-detail.png"));

    // 4. Agents + RunTraceWaterfall with REUSED · $0 · 0ms + expanded step #2 + Fork & Replay button
    await win.webContents.executeJavaScript(\`window.location.hash = "#/agents?runId=\${seeded.forkedAgentRunId}";\`);
    await waitForCondition('document.body.innerText.includes("REUSED · $0 · 0ms") && document.body.innerText.includes("builtin__context_search")');
    await waitForAnimationsSettled();
    // Click step #2 button until its expanded argsJson/outputJson appears
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const expanded = await win.webContents.executeJavaScript(\`
        (() => {
          if (document.body.innerText.includes("argsJson") || document.body.innerText.includes("matchedChunks")) return true;
          const buttons = Array.from(document.querySelectorAll("button"));
          const target = buttons.find((b) => (b.textContent || "").includes("builtin__context_search"));
          if (target) target.click();
          return false;
        })()
      \`);
      if (expanded) break;
      await win.webContents.capturePage();
      await sleep(250);
    }
    await waitForCondition('document.body.innerText.includes("argsJson") || document.body.innerText.includes("matchedChunks")', 3000);
    await waitForAnimationsSettled();
    report.captured.push(await captureToFile(win, "agents.png"));

    // 5. Global HITL Approval Drawer slid open completely over Agents
    await win.webContents.executeJavaScript(\`
      (() => {
        const btn = document.querySelector('button[title*="HITL"]');
        if (btn) btn.click();
      })()
    \`);
    await waitForCondition(\`(() => {
      const aside = document.querySelector('aside[role="dialog"]');
      if (!aside) return false;
      const rect = aside.getBoundingClientRect();
      return rect.width > 400 && Math.abs(rect.right - window.innerWidth) < 4 && (aside.innerText || "").includes("builtin__feishu_send");
    })()\`, 6000);
    await win.webContents.capturePage();
    await sleep(220);
    report.captured.push(await captureToFile(win, "hitl-approval.png"));
    // Close drawer cleanly via Escape and wait for exit animation
    await win.webContents.executeJavaScript(\`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    \`);
    await waitForCondition('!document.querySelector(\\'aside[role="dialog"]\\')', 4000);

    // 6. Workflow Overview List — wait for Workflow h1 + all 4 cards at full opacity
    await win.webContents.executeJavaScript('window.location.hash = "#/workflow";');
    await waitForCondition(\`(() => {
      const h1 = document.querySelector("main h1");
      const cards = document.querySelectorAll("main article");
      if (!h1 || !(h1.textContent || "").includes("工作流") || cards.length < 3) return false;
      const wrapper = document.querySelector("main .overflow-y-auto");
      return wrapper && parseFloat(getComputedStyle(wrapper).opacity || "0") > 0.98 &&
        Array.from(cards).every((c) => parseFloat(getComputedStyle(c).opacity || "0") > 0.95);
    })()\`);
    await waitForAnimationsSettled();
    report.captured.push(await captureToFile(win, "workflow.png"));

    // 7. Workflow Detail — DAG v2 Canvas + Forked Run Overlay + Run Inspector
    await win.webContents.executeJavaScript(\`window.location.hash = "#/workflow?edit=\${seeded.dagWorkflowId}";\`);
    await waitForCondition('document.body.innerText.includes("SCHEMA v2") && document.body.innerText.includes("FORK @ branch-agent")');
    await waitForAnimationsSettled();
    // Click the exact clickable card for forked run (wfr-rfc-002) in Run History sidebar
    await win.webContents.executeJavaScript(\`
      (() => {
        const cards = Array.from(document.querySelectorAll("aside div.cursor-pointer"));
        const target = cards.find((el) => (el.textContent || "").includes("FORK @ branch-agent"));
        if (target) target.click();
      })()
    \`);
    await waitForCondition('document.body.innerText.includes("REUSED · $0") && document.body.innerText.includes("FORKED @ branch-agent")');
    await waitForAnimationsSettled();
    // Scroll main viewport gently so the full DAG canvas + Run Inspector header & steps are cleanly framed
    await win.webContents.executeJavaScript(\`
      (() => {
        const mainOutlet = document.querySelector("main .overflow-y-auto");
        if (mainOutlet) mainOutlet.scrollTop = 185;
      })()
    \`);
    await win.webContents.capturePage();
    await sleep(250);
    report.captured.push(await captureToFile(win, "workflow-detail.png"));

    // 8. Integrations — MCP Servers (stdio) Management Panel with tools expanded on BOTH cards
    await win.webContents.executeJavaScript('window.location.hash = "#/integrations?tab=mcp";');
    await waitForCondition('document.body.innerText.includes("Filesystem Workspace") && document.body.innerText.includes("GitHub Issues & PRs")');
    await waitForAnimationsSettled();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const expanded = await win.webContents.executeJavaScript(\`
        (() => {
          const text = document.body.innerText || "";
          if (text.includes("mcp__filesystem_workspace__read_file") && text.includes("mcp__github_issues__create_issue")) {
            return true;
          }
          const buttons = Array.from(document.querySelectorAll("button"));
          for (const btn of buttons) {
            const label = btn.textContent || "";
            if (label.includes("已发现工具") || label.includes("Discovered tools")) {
              const card = btn.closest("article");
              if (card && !card.innerText.includes("mcp__")) {
                btn.click();
              }
            }
          }
          return false;
        })()
      \`);
      if (expanded) break;
      await win.webContents.capturePage();
      await sleep(250);
    }
    await waitForCondition('document.body.innerText.includes("mcp__filesystem_workspace__read_file") && document.body.innerText.includes("mcp__github_issues__create_issue")', 3000);
    await waitForAnimationsSettled();
    report.captured.push(await captureToFile(win, "integrations.png"));

    const rendererErrors: string[] = await win.webContents.executeJavaScript(
      "Array.isArray(window.__mcShotErrors) ? window.__mcShotErrors : []",
    );
    report.uncaughtErrors.push(...rendererErrors);
    report.passed =
      report.captured.length === 8 &&
      report.captured.every((c) => c.bytes > 10_000) &&
      report.consoleErrors.length === 0 &&
      report.uncaughtErrors.length === 0;
  } catch (err) {
    report.fatalError = err instanceof Error ? err.stack || err.message : String(err);
    report.passed = false;
  } finally {
    try {
      fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), "utf8");
    } catch {
      // ignore
    }
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {
      // ignore
    }
    try {
      bridge?.dispose();
    } catch {
      // ignore
    }
    try {
      closeDatabase();
    } catch {
      // ignore
    }
    app.exit(report.passed ? 0 : 1);
  }
}

process.on("uncaughtException", (err) => {
  try {
    fs.writeFileSync(
      reportFile,
      JSON.stringify({ passed: false, fatalError: err.stack || err.message }, null, 2),
      "utf8",
    );
  } catch {
    // ignore
  }
  app.exit(1);
});

app.whenReady().then(() => {
  void runCapture();
});
`;

async function main() {
  if (!fs.existsSync(preloadPath) || !fs.existsSync(rendererHtmlPath)) {
    console.error(
      `[capture-screenshots] Build artifacts missing (${preloadPath} / ${rendererHtmlPath}). Run "npm run build" first.`,
    );
    process.exit(1);
  }

  const electronBin = resolveElectronBinary();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-screenshots-"));
  const mainBundlePath = path.join(tmpDir, "capture-main.cjs");
  const reportPath = path.join(tmpDir, "capture-report.json");

  try {
    esbuild.buildSync({
      stdin: {
        contents: CAPTURE_MAIN_TS,
        resolveDir: projectRoot,
        loader: "ts",
        sourcefile: "capture-screenshots-harness.ts",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      external: ["electron"],
      outfile: mainBundlePath,
    });

    const childEnv = {
      ...process.env,
      MC_SHOT_DIR: tmpDir,
      MC_SHOT_PRELOAD: preloadPath,
      MC_SHOT_HTML: rendererHtmlPath,
      MC_SHOT_OUTDIR: screenshotsDir,
      MC_SHOT_REPORT: reportPath,
    };
    delete childEnv.ELECTRON_RUN_AS_NODE;

    const child = spawn(electronBin, [mainBundlePath], {
      cwd: projectRoot,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderrBuf = "";
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    const timeoutMs = 60_000;
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`Screenshot capture timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code ?? 1);
      });
    });

    if (!fs.existsSync(reportPath)) {
      console.error("[capture-screenshots] FAIL: Electron exited without writing report.");
      if (stderrBuf.trim()) console.error(stderrBuf.trim());
      process.exit(1);
    }

    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    console.log("========================================");
    console.log(`[capture-screenshots] ${report.passed ? "PASS" : "FAIL"}`);
    for (const item of report.captured || []) {
      console.log(`  ${item.filename.padEnd(24)} ${(item.bytes / 1024).toFixed(1)} KB`);
    }
    if (report.consoleErrors?.length) {
      console.error("Console errors:", report.consoleErrors);
    }
    if (report.uncaughtErrors?.length) {
      console.error("Uncaught errors:", report.uncaughtErrors);
    }
    if (report.fatalError) {
      console.error("Fatal error:", report.fatalError);
    }
    console.log("========================================");
    process.exit(report.passed && exitCode === 0 ? 0 : 1);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Windows SQLite file handles may linger briefly
    }
  }
}

main().catch((err) => {
  console.error("[capture-screenshots] ERROR:", err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
