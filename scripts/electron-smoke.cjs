#!/usr/bin/env node
"use strict";

/**
 * Real Electron GUI Smoke Test for Mission Console.
 * - Spawns real electron.exe with an invisible BrowserWindow (sandbox: true, contextIsolation: true, nodeIntegration: false)
 * - Installs production CSP header and real ipcMain handlers backed by an isolated temp SQLite DB
 * - Seeds realistic folder, DAG v2 workflow + run, forked agent run + steps, pending HITL approval, and usage ledger entries
 * - Navigates all 7 routes + opens Approval Drawer and asserts security invariants, zero errors, and non-empty UI
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const esbuild = require("esbuild");

const projectRoot = path.resolve(__dirname, "..");
const preloadPath = path.join(projectRoot, "out", "preload", "index.cjs");
const rendererHtmlPath = path.join(projectRoot, "out", "renderer", "index.html");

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

const SMOKE_MAIN_TS = `
import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, ipcMain, session } from "electron";
import { initDatabase, closeDatabase } from "./src/core/db/client";
import { migrateDatabase } from "./src/core/db/migrate";
import { DEFAULT_CONFIG, type AppConfig, type ModelProfile } from "./src/core/config";
import {
  AgentConfigRepository,
  AgentRunRepository,
  AgentRunStepRepository,
  ApprovalRepository,
  FolderRepository,
  MaterialRepository,
  TimelineRepository,
  TodoRepository,
  UsageLedgerRepository,
} from "./src/core/repositories";
import {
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
import type { TaskFolder, UpsertWorkflowInput, WorkflowGraph } from "./src/shared/types";

const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: file:; connect-src 'self'";

const workDir = process.env.MC_SMOKE_DIR!;
const preloadFile = process.env.MC_SMOKE_PRELOAD!;
const rendererFile = process.env.MC_SMOKE_HTML!;
const reportFile = process.env.MC_SMOKE_REPORT!;

const userDataDir = path.join(workDir, "userData");
const artifactRoot = path.join(userDataDir, "artifacts");
fs.mkdirSync(artifactRoot, { recursive: true });
app.setPath("userData", userDataDir);

// Disable GPU acceleration issues in headless/CI environments while keeping real Chromium rendering
app.disableHardwareAcceleration();

const smokeProfiles: ModelProfile[] = [
  {
    id: "deepseek-default",
    name: "DeepSeek Chat",
    provider: "deepseek",
    apiKey: "sk-smoke-primary",
    apiKeyConfigured: true,
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    capabilities: ["text"],
    tier: "balanced",
    contextWindow: 64000,
    pricing: { inputPer1MUsd: 0.27, outputPer1MUsd: 1.1 },
    limits: { maxConcurrency: 2, rpm: 60, tpm: 120000 },
    fallbackProfileIds: ["smoke-fast"],
  },
  {
    id: "smoke-fast",
    name: "Smoke Fast Fallback",
    provider: "openai_compatible",
    apiKey: "sk-smoke-fast",
    apiKeyConfigured: true,
    baseUrl: "https://example.invalid/v1",
    model: "gpt-4o-mini",
    capabilities: ["text", "image"],
    tier: "fast",
    contextWindow: 128000,
    pricing: { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 },
    limits: { maxConcurrency: 4, rpm: 120, tpm: 240000 },
    fallbackProfileIds: [],
  },
];

let liveConfig: AppConfig = {
  ...DEFAULT_CONFIG,
  deepseek: {
    ...DEFAULT_CONFIG.deepseek,
    apiKey: "sk-smoke-primary",
    apiKeyConfigured: true,
  },
  models: {
    defaultPlannerProfileId: "deepseek-default",
    profiles: smokeProfiles,
  },
  budget: {
    dailyUsdCap: 10,
    perRunUsdCap: 2,
    perRunTokenCap: 100000,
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

function seedSmokeDatabase(): {
  folderId: string;
  workflowId: string;
  workflowRunId: string;
  forkedAgentRunId: string;
  approvalId: string;
} {
  const now = Date.now();
  const folderId = "folder-smoke-1";

  const folder: TaskFolder = {
    id: folderId,
    name: "Q4 Release Mission",
    category: "工程",
    priority: "high",
    status: "active",
    deadline: now + 86_400_000 * 3,
    progress: 45,
    coverColor: "#6366f1",
    todos: [
      {
        id: "todo-smoke-1",
        folderId,
        title: "Verify Phase 2 DAG v2 orchestration",
        done: false,
        dueDate: now + 86_400_000,
        assignee: "agent",
        subtasks: [],
        source: "human",
      },
      {
        id: "todo-smoke-2",
        folderId,
        title: "Review HITL approval drawer UX",
        done: true,
        dueDate: null,
        assignee: "human",
        subtasks: [],
        source: "human",
      },
    ],
    materials: [
      {
        id: "mat-smoke-1",
        folderId,
        type: "note",
        name: "release-notes.md",
        content: "# Release Notes\\nDAG v2, ModelRouter circuit breaker, and Time-Travel Fork ready.",
        addedAt: now - 3600_000,
      },
    ],
    agentConfig: {
      enabled: true,
      strategy: "follow_up",
      permissions: { read: true, write: true, notify: true, create_subtask: true },
      lastAction: now - 120_000,
    },
    timeline: [
      {
        id: "tl-smoke-1",
        folderId,
        actor: "agent",
        action: "Completed smoke seed analysis",
        timestamp: now - 120_000,
      },
    ],
    createdAt: now - 7_200_000,
  };
  FolderRepository.insert(folder);
  for (const todo of folder.todos) {
    TodoRepository.insert(todo, null);
  }
  for (const mat of folder.materials) {
    MaterialRepository.insert(mat);
  }
  AgentConfigRepository.upsert(folderId, folder.agentConfig);
  for (const tl of folder.timeline) {
    TimelineRepository.insert(tl);
  }

  // Seed DAG v2 workflow + run + steps (including reused step)
  const graph: WorkflowGraph = {
    schemaVersion: 2,
    nodes: [
      { id: "trigger", type: "trigger", label: "Manual Trigger", x: 40, y: 140, config: { folderId } },
      {
        id: "router-1",
        type: "router",
        label: "Priority Router",
        x: 260,
        y: 140,
        config: {
          router: {
            mode: "expression",
            defaultPort: "standard",
            rules: [{ port: "urgent", field: "trigger.type", op: "eq", value: "manual" }],
          },
        },
      },
      {
        id: "gate-1",
        type: "approval_gate",
        label: "Release Gate",
        x: 500,
        y: 70,
        config: {
          approvalGate: {
            title: "Approve Production Release",
            riskTier: "T2",
            previewTemplate: "Confirm release push",
          },
        },
      },
      {
        id: "note-1",
        type: "write_timeline",
        label: "Standard Path",
        x: 500,
        y: 230,
        config: { folderId, message: "Standard lane complete" },
      },
      {
        id: "join-1",
        type: "join",
        label: "Merge Branches",
        x: 740,
        y: 140,
        config: { join: { mode: "all", onBranchError: "fail_fast" } },
      },
      {
        id: "final-1",
        type: "write_timeline",
        label: "Finalize",
        x: 960,
        y: 140,
        config: { folderId, message: "Mission accomplished" },
      },
    ],
    edges: [
      { id: "e-1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "router-1", targetPort: "input" },
      { id: "e-2", sourceNodeId: "router-1", sourcePort: "urgent", targetNodeId: "gate-1", targetPort: "input" },
      { id: "e-3", sourceNodeId: "router-1", sourcePort: "standard", targetNodeId: "note-1", targetPort: "input" },
      { id: "e-4", sourceNodeId: "gate-1", sourcePort: "output", targetNodeId: "join-1", targetPort: "input" },
      { id: "e-5", sourceNodeId: "note-1", sourcePort: "output", targetNodeId: "join-1", targetPort: "input" },
      { id: "e-6", sourceNodeId: "join-1", sourcePort: "output", targetNodeId: "final-1", targetPort: "input" },
    ],
  };

  const wfInput: UpsertWorkflowInput = {
    name: "Release Pipeline (DAG v2)",
    enabled: true,
    trigger: { type: "manual", folderId, label: "Manual Trigger" },
    conditions: [],
    actions: graph.nodes.slice(1).map((n) => ({
      id: n.id,
      type: n.type as UpsertWorkflowInput["actions"][number]["type"],
      label: n.label,
      config: n.config,
    })),
    layout: [
      { id: "trigger", kind: "trigger", refId: "trigger", x: 40, y: 140 },
      ...graph.nodes.slice(1).map((n) => ({
        id: n.id,
        kind: "action" as const,
        refId: n.id,
        x: n.x,
        y: n.y,
      })),
    ],
    graph,
  };
  const wf = createWorkflow(wfInput);

  const workflowRunId = "wfr-smoke-1";
  WorkflowRunRepository.insert({
    id: workflowRunId,
    workflowId: wf.id,
    status: "success",
    triggerType: "manual",
    folderId,
    message: "DAG v2 smoke run completed",
    startedAt: now - 90_000,
    finishedAt: now - 85_000,
    planVersion: 1,
    resumedFromRunId: null,
    forkFromStepId: null,
  });
  WorkflowStepRunRepository.initialize(workflowRunId, ["trigger", "router-1", "gate-1", "note-1", "join-1", "final-1"]);
  WorkflowStepRunRepository.markSucceeded(workflowRunId, "trigger", { data: { ok: true } }, null, "h0", { latencyMs: 5, costUsd: 0 });
  WorkflowStepRunRepository.markSucceeded(workflowRunId, "router-1", { branch: "urgent" }, null, "h1", { latencyMs: 12, costUsd: 0 });
  WorkflowStepRunRepository.markSucceeded(workflowRunId, "gate-1", { approved: true }, null, "h2", { latencyMs: 120, costUsd: 0.0012 });
  WorkflowStepRunRepository.markSkipped(workflowRunId, "note-1", "Dead branch skipped");
  WorkflowStepRunRepository.markSucceeded(workflowRunId, "join-1", { merged: true }, null, "h4", { latencyMs: 4, costUsd: 0 });
  WorkflowStepRunRepository.markSucceeded(workflowRunId, "final-1", { done: true }, null, "h5", { latencyMs: 9, costUsd: 0 });

  // Seed source Agent Run + forked Agent Run with reused steps
  const { run: sourceAgentRun } = AgentRunRepository.enqueue({
    folderId,
    todoId: "todo-smoke-1",
    source: "manual",
    lockKey: "folder:" + folderId,
    model: "deepseek-chat",
  });
  AgentRunRepository.claimNext();
  AgentRunStepRepository.insert({
    runId: sourceAgentRun.id,
    stepIndex: 0,
    subIndex: 0,
    stepType: "llm_turn",
    status: "succeeded",
    modelProfileId: "deepseek-default",
    model: "deepseek-chat",
    outputJson: JSON.stringify({ content: "Initial triage complete.", toolCalls: [], finishReason: "stop" }),
    ttftMs: 110,
    latencyMs: 420,
    promptTokens: 640,
    completionTokens: 180,
    startedAt: now - 60_000,
    finishedAt: now - 59_580,
  });
  AgentRunRepository.finish(sourceAgentRun.id, "succeeded", {
    summary: "Initial triage complete.",
    error: null,
    errorCode: null,
  });

  const forkedAgentRun = forkAgentRun({
    sourceRunId: sourceAgentRun.id,
    fromStepIndex: 1,
    overrideMessage: "Re-evaluate with stricter checklist",
    modelProfileOverride: "smoke-fast",
    dryRunSideEffects: true,
  });
  AgentRunRepository.claimNext();
  AgentRunStepRepository.insert({
    runId: forkedAgentRun.id,
    stepIndex: 2,
    subIndex: 0,
    stepType: "llm_turn",
    status: "succeeded",
    modelProfileId: "smoke-fast",
    model: "gpt-4o-mini",
    outputJson: JSON.stringify({ content: "Forked replay verified cleanly.", toolCalls: [], finishReason: "stop" }),
    ttftMs: 85,
    latencyMs: 310,
    promptTokens: 720,
    completionTokens: 190,
    startedAt: now - 30_000,
    finishedAt: now - 29_690,
  });
  AgentRunRepository.finish(forkedAgentRun.id, "succeeded", {
    summary: "Forked replay verified cleanly.",
    error: null,
    errorCode: null,
  });

  // Seed pending HITL approval so Topbar badge & ApprovalDrawer have real content
  const approval = ApprovalRepository.createPending({
    sourceType: "workflow_run",
    runId: workflowRunId,
    stepId: "gate-1",
    iteration: 0,
    riskTier: "T2",
    reasonCode: "EXPLICIT_GATE",
    toolName: "workflow.approval_gate",
    proposedArgsJson: JSON.stringify({ workflow: wf.name, action: "deploy_release" }),
    previewText: "Approve Production Release (Smoke Test HITL Gate)",
    idempotencyKey: "smoke-approval-1",
  });

  // Seed usage ledger entries so Dashboard RouterHealthCard renders telemetry
  UsageLedgerRepository.insert({
    id: "ul-smoke-1",
    runId: sourceAgentRun.id,
    runKind: "agent",
    stepId: "step-0",
    folderId,
    modelProfileId: "deepseek-default",
    modelResolved: "deepseek-chat",
    fallbackFromProfileId: null,
    ttftMs: 110,
    latencyMs: 420,
    promptTokens: 640,
    completionTokens: 180,
    cachedTokens: 0,
    costUsd: 0.00037,
    status: "ok",
    errorCode: null,
    createdAt: now - 59_000,
  });
  UsageLedgerRepository.insert({
    id: "ul-smoke-2",
    runId: forkedAgentRun.id,
    runKind: "agent",
    stepId: "step-2",
    folderId,
    modelProfileId: "smoke-fast",
    modelResolved: "gpt-4o-mini",
    fallbackFromProfileId: "deepseek-default",
    ttftMs: 85,
    latencyMs: 310,
    promptTokens: 720,
    completionTokens: 190,
    cachedTokens: 0,
    costUsd: 0.00022,
    status: "ok",
    errorCode: null,
    createdAt: now - 29_000,
  });

  return {
    folderId,
    workflowId: wf.id,
    workflowRunId,
    forkedAgentRunId: forkedAgentRun.id,
    approvalId: approval.id,
  };
}

function registerSmokeCoreIpc(): void {
  ipcMain.handle("app:version", () => "0.0.1-smoke");
  ipcMain.handle("app:platform", () => process.platform);
  ipcMain.handle("app:update:check", () => ({
    currentVersion: "0.0.1-smoke",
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
    scheduled: false,
    running: false,
    state: "idle",
    intervalMin: 60,
    activeRunId: null,
    activeRunStartedAt: null,
    lastRunFinishedAt: null,
    lastError: null,
    nextRunAt: null,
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

async function runSmoke(): Promise<void> {
  const report: {
    passed: boolean;
    startedAt: number;
    finishedAt: number;
    security: Record<string, unknown>;
    phase2IpcCheck: Record<string, unknown>;
    routes: Array<{
      hash: string;
      ok: boolean;
      textLength: number;
      errorBoundary: boolean;
      detail?: string;
    }>;
    approvalDrawer: { opened: boolean; foundApprovalText: boolean };
    consoleErrors: string[];
    uncaughtErrors: string[];
    fatalError: string | null;
  } = {
    passed: false,
    startedAt: Date.now(),
    finishedAt: 0,
    security: {},
    phase2IpcCheck: {},
    routes: [],
    approvalDrawer: { opened: false, foundApprovalText: false },
    consoleErrors: [],
    uncaughtErrors: [],
    fatalError: null,
  };

  let bridge: ReturnType<typeof createRuntimeBridge> | null = null;
  let win: BrowserWindow | null = null;

  try {
    initDatabase({ dbPath: path.join(userDataDir, "mission.db") });
    migrateDatabase();
    const seeded = seedSmokeDatabase();

    // Production CSP header enforcement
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
      sendToMainWindow: (channel, payload) => {
        if (win && !win.isDestroyed()) {
          win.webContents.send(channel, payload);
        }
      },
    });
    registerSmokeCoreIpc();

    win = new BrowserWindow({
      width: 1440,
      height: 900,
      show: false,
      backgroundColor: "#0a0b0d",
      webPreferences: {
        preload: preloadFile,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    win.webContents.on("console-message", (...args: unknown[]) => {
      // Handle both legacy (event, level, message, line, sourceId) and newer event-object signatures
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
      if (level >= 3) {
        report.consoleErrors.push(message);
      }
    });

    win.webContents.on("render-process-gone", (_e, details) => {
      report.uncaughtErrors.push("render-process-gone: " + JSON.stringify(details));
    });

    win.webContents.on("did-fail-load", (_e, code, desc, url) => {
      report.uncaughtErrors.push(\`did-fail-load (\${code}): \${desc} @ \${url}\`);
    });

    await win.loadFile(rendererFile);

    // Install renderer-side uncaught error / unhandled rejection tracker
    await win.webContents.executeJavaScript(\`
      window.__mcSmokeErrors = [];
      window.addEventListener("error", (ev) => {
        window.__mcSmokeErrors.push("window.error: " + (ev.message || String(ev.error)));
      });
      window.addEventListener("unhandledrejection", (ev) => {
        window.__mcSmokeErrors.push("unhandledrejection: " + String(ev.reason));
      });
    \`);

    await sleep(600);

    // 1. Assert sandbox & contextBridge security invariants
    const security = await win.webContents.executeJavaScript(\`
      (() => {
        const api = window.missionConsole;
        const requiredMethods = [
          "getWorkflowRunDetail",
          "forkWorkflowRun",
          "forkAgentRun",
          "getUsageSummary",
          "getRouterHealth",
          "resetModelCircuitBreaker",
          "listPendingApprovals",
          "resolveApproval",
        ];
        return {
          hasMissionConsole: typeof api === "object" && api !== null,
          missingMethods: api ? requiredMethods.filter((m) => typeof api[m] !== "function") : requiredMethods,
          requireIsUndefined: typeof window.require === "undefined",
          processIsUndefined: typeof window.process === "undefined",
        };
      })()
    \`);
    report.security = security;

    // 2. Exercise real Phase 2 IPC round-trips from sandboxed renderer
    const phase2Ipc = await win.webContents.executeJavaScript(\`
      (async () => {
        const [health, usage, detail, approvals] = await Promise.all([
          window.missionConsole.getRouterHealth(),
          window.missionConsole.getUsageSummary(7),
          window.missionConsole.getWorkflowRunDetail(\${JSON.stringify(seeded.workflowRunId)}),
          window.missionConsole.listPendingApprovals(),
        ]);
        return {
          healthProfiles: health?.profiles?.length ?? 0,
          usageTotalCalls: usage?.totalCalls ?? 0,
          workflowDetailSteps: detail?.steps?.length ?? 0,
          pendingApprovalCount: approvals?.length ?? 0,
        };
      })()
    \`);
    report.phase2IpcCheck = phase2Ipc;

    // 3. Navigate all 7 routes and assert rendered content & zero ErrorBoundary
    const routesToCheck = [
      "#/",
      "#/folders",
      \`#/folders/\${seeded.folderId}\`,
      "#/integrations",
      "#/workflow",
      "#/agents",
      "#/settings",
    ];

    for (const hash of routesToCheck) {
      await win.webContents.executeJavaScript(\`window.location.hash = \${JSON.stringify(hash)};\`);
      await sleep(500);
      const snap = await win.webContents.executeJavaScript(\`
        (() => {
          const root = document.getElementById("root");
          const text = (root?.innerText || "").trim();
          const hasErrorBoundary = text.includes("页面渲染异常") || text.includes("未知渲染错误");
          return {
            currentHash: window.location.hash,
            textLength: text.length,
            hasErrorBoundary,
            snippet: text.slice(0, 120).replace(/\\s+/g, " "),
          };
        })()
      \`);
      const ok = snap.textLength > 20 && !snap.hasErrorBoundary;
      report.routes.push({
        hash,
        ok,
        textLength: snap.textLength,
        errorBoundary: snap.hasErrorBoundary,
        detail: snap.snippet,
      });
    }

    // 4. Open Approval Drawer from Topbar and verify pending approval renders
    await win.webContents.executeJavaScript(\`window.location.hash = "#/";\`);
    await sleep(300);
    const drawerResult = await win.webContents.executeJavaScript(\`
      (async () => {
        const btn = document.querySelector('button[title*="HITL"]');
        if (!btn) return { clicked: false, bodyHasApproval: false };
        btn.click();
        await new Promise((r) => setTimeout(r, 350));
        const bodyText = document.body.innerText || "";
        return {
          clicked: true,
          bodyHasApproval: bodyText.includes("Approve Production Release") || bodyText.includes("workflow.approval_gate"),
        };
      })()
    \`);
    report.approvalDrawer = {
      opened: Boolean(drawerResult.clicked),
      foundApprovalText: Boolean(drawerResult.bodyHasApproval),
    };

    // Collect any renderer-side uncaught errors
    const rendererErrors: string[] = await win.webContents.executeJavaScript(
      "Array.isArray(window.__mcSmokeErrors) ? window.__mcSmokeErrors : []",
    );
    report.uncaughtErrors.push(...rendererErrors);

    const securityOk =
      Boolean(security.hasMissionConsole) &&
      Array.isArray(security.missingMethods) &&
      security.missingMethods.length === 0 &&
      Boolean(security.requireIsUndefined) &&
      Boolean(security.processIsUndefined);
    const ipcOk =
      phase2Ipc.healthProfiles >= 2 &&
      phase2Ipc.usageTotalCalls >= 2 &&
      phase2Ipc.workflowDetailSteps >= 6 &&
      phase2Ipc.pendingApprovalCount >= 1;
    const routesOk = report.routes.length === 7 && report.routes.every((r) => r.ok);
    const drawerOk = report.approvalDrawer.opened && report.approvalDrawer.foundApprovalText;
    const errorsOk = report.consoleErrors.length === 0 && report.uncaughtErrors.length === 0;

    report.passed = securityOk && ipcOk && routesOk && drawerOk && errorsOk;
  } catch (err) {
    report.fatalError = err instanceof Error ? err.stack || err.message : String(err);
    report.passed = false;
  } finally {
    report.finishedAt = Date.now();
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
  void runSmoke();
});
`;

async function main() {
  if (!fs.existsSync(preloadPath) || !fs.existsSync(rendererHtmlPath)) {
    console.error(
      `[electron-smoke] Build artifacts missing (${preloadPath} / ${rendererHtmlPath}). Run "npm run build" first.`,
    );
    process.exit(1);
  }

  const electronBin = resolveElectronBinary();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-electron-smoke-"));
  const mainBundlePath = path.join(tmpDir, "smoke-main.cjs");
  const reportPath = path.join(tmpDir, "smoke-report.json");
  const latestSummaryPath = path.join(os.tmpdir(), "mission-console-smoke-latest.json");

  try {
    esbuild.buildSync({
      stdin: {
        contents: SMOKE_MAIN_TS,
        resolveDir: projectRoot,
        loader: "ts",
        sourcefile: "electron-smoke-harness.ts",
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
      MC_SMOKE_DIR: tmpDir,
      MC_SMOKE_PRELOAD: preloadPath,
      MC_SMOKE_HTML: rendererHtmlPath,
      MC_SMOKE_REPORT: reportPath,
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

    const timeoutMs = 45_000;
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`Electron smoke test timed out after ${timeoutMs}ms`));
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
      console.error("[electron-smoke] FAIL: Electron exited without writing report.");
      if (stderrBuf.trim()) console.error(stderrBuf.trim());
      process.exit(1);
    }

    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    try {
      fs.writeFileSync(latestSummaryPath, JSON.stringify(report, null, 2), "utf8");
    } catch {
      // ignore
    }

    const durationMs =
      typeof report.finishedAt === "number" && typeof report.startedAt === "number"
        ? report.finishedAt - report.startedAt
        : 0;

    console.log("========================================");
    console.log(
      `[electron-smoke] ${report.passed ? "PASS" : "FAIL"} (${durationMs}ms) — report: ${latestSummaryPath}`,
    );
    console.log("Security:", JSON.stringify(report.security));
    console.log("Phase 2 IPC:", JSON.stringify(report.phase2IpcCheck));
    console.log("Approval Drawer:", JSON.stringify(report.approvalDrawer));
    for (const r of report.routes || []) {
      console.log(
        `  Route ${r.hash.padEnd(26)} ${r.ok ? "OK" : "FAIL"}  chars=${r.textLength}  errorBoundary=${r.errorBoundary}`,
      );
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
  console.error("[electron-smoke] ERROR:", err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
