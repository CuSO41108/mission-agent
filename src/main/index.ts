/**
 * Mission Console · 主进程入口
 * 负责：窗口/托盘/全局快捷键/生命周期/IPC 注册
 * 业务逻辑全部下沉到 src/core/
 */
import { recoverDecidedAgentApprovals } from "../core/agent/AgentRunQueue";
import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  dialog,
  globalShortcut,
  nativeImage,
  safeStorage,
  session,
  shell,
  ipcMain,
} from "electron";
import path from "node:path";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import type { CopilotDraft, TaskFolder, UpsertIntegrationInput, UpsertWorkflowInput, WorkflowRule } from "../shared/types";
import { initDatabase, closeDatabase } from "../core/db/client";
import { migrateDatabase, getSchemaVersion } from "../core/db/migrate";
import { seedDatabase } from "../core/db/seed";
// 关键：用 ES import 而非函数内 require
// electron-vite 只会把 import 依赖打包进 out/main/index.js
// 动态 require 在 ESM 项目里不会被 bundler 处理，运行时找不到模块
import {
  getAllFoldersWithDetails,
  getFolderDetail,
  getAllIntegrations,
  createIntegration,
  updateIntegration,
  deleteIntegration,
  getAllWorkflows,
  getWorkflowById,
  createFolder,
  createTodo,
  updateTodo,
  deleteFolder,
  setFolderStatus,
  toggleTodo,
  updateTodoAssignment,
  addMaterial,
  updateNoteMaterial,
  renameNoteMaterial,
  deleteMaterial,
  toggleAgent,
  updateAgentConfig,
  toggleWorkflow,
  createWorkflow,
  updateWorkflow,
  deleteWorkflow,
  getWorkflowRuns,
  getMaterialAvailability,
  inspectMaterialAvailability,
  configureIntegrationSecretStore,
  migrateLegacyIntegrationSecrets,
} from "../core/services";
import {
  initConfigFile,
  loadConfig,
  saveConfig,
  mergeConfig,
  testDeepSeek,
  testModelProfileConnection,
  type AppConfig,
  type ModelProfile,
} from "../core/config";
import {
  getSchedulerStatus,
  runFolderOnce,
  runTickOnce,
  startScheduler,
  stopScheduler,
  configureAgentRuntime,
} from "./scheduler";
import { DEEPSEEK_REQUEST_TIMEOUT_MS } from "./schedulerPolicy";
import {
  createWorkflowModelRuntime,
  findWorkflowModelProfileReferences,
  registerWorkflowRuntime,
  resumeWorkflowRun,
  resumeCompletedAgentParents,
  runDueScheduledWorkflows,
  runWorkflow,
} from "../core/workflow";
import { analyzeWithCopilot, draftWithCopilot } from "../core/copilot/copilotService";
import { AgentRunRepository } from "../core/repositories/agentRunRepository";
import { WorkflowStepRunRepository } from "../core/repositories/workflowRepository";
import { agentRunQueue } from "../core/agent";
import { mcpClientManager } from "../core/mcp/McpClientManager";
import { createIntegrationSecretVault } from "./integrationSecretVault";
import { createRuntimeBridge, type RuntimeBridge } from "./runtimeBridge";
import {
  listFeishuTargets,
  renderIntegrationTemplate,
  sendFeishuText,
  testFeishuConnection,
} from "../core/integrations/feishuConnector";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// 主进程位于 <应用目录>/out/main；不要使用 app.getAppPath()，它在通过
// `mission-console` 从任意工作目录启动时会指向调用方的当前目录。
const appRoot = path.resolve(__dirname, "../..");

const PRODUCT_NAME = "Mission Console";
const APP_ID = "com.mission-console.app";
const DEFAULT_SHORTCUT = process.platform === "darwin" ? "Option+Space" : "Ctrl+Alt+Space";
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".msi",
  ".com",
  ".scr",
]);

let mainWindow: BrowserWindow | null = null;

function sendToMainWindow(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}
let tray: Tray | null = null;
let registeredShortcut: string | null = null;
let isQuitting = false;
// 应用配置（启动时加载，IPC 更新时同步到内存 + 磁盘）
let appConfig: AppConfig | null = null;
let runtimeBridge: RuntimeBridge | null = null;
let disposeWorkflowRuntime: (() => void) | null = null;
let workflowTimer: ReturnType<typeof setInterval> | null = null;
let workflowTickRunning = false;

function getAgentArtifactRoot(): string {
  return getConfig().storage.vaultDir
    ? path.join(getConfig().storage.vaultDir, "agent-artifacts")
    : path.join(app.getPath("userData"), "artifacts");
}

function configPath(): string {
  return path.join(app.getPath("userData"), "config.yaml");
}

function modelSecretPath(): string {
  return path.join(app.getPath("userData"), "model-api-key.secret");
}

function saveModelApiKey(apiKey: string): void {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("系统安全存储暂不可用，API Key 未保存");
  }
  fs.writeFileSync(modelSecretPath(), safeStorage.encryptString(apiKey).toString("base64"), "utf8");
}

function loadModelApiKey(): string {
  const secretPath = modelSecretPath();
  if (!fs.existsSync(secretPath)) return "";
  if (!safeStorage.isEncryptionAvailable()) return "";
  try {
    return safeStorage.decryptString(Buffer.from(fs.readFileSync(secretPath, "utf8"), "base64"));
  } catch (error) {
    console.error("[config] 模型 API Key 解密失败：", error);
    return "";
  }
}

function modelProfileSecretsPath(): string {
  return path.join(app.getPath("userData"), "model-profile-secrets.secret");
}

function loadModelProfileSecrets(): Record<string, string> {
  const secretPath = modelProfileSecretsPath();
  if (!fs.existsSync(secretPath) || !safeStorage.isEncryptionAvailable()) return {};
  try {
    const raw = safeStorage.decryptString(Buffer.from(fs.readFileSync(secretPath, "utf8"), "base64"));
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch (error) {
    console.error("[config] 模型配置密钥解密失败：", error);
    return {};
  }
}

function saveModelProfileSecrets(secrets: Record<string, string>): void {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("系统安全存储暂不可用，API Key 未保存");
  const encrypted = safeStorage.encryptString(JSON.stringify(secrets)).toString("base64");
  fs.writeFileSync(modelProfileSecretsPath(), encrypted, "utf8");
}

function hydrateModelProfiles(config: AppConfig): AppConfig {
  const secrets = loadModelProfileSecrets();
  const profiles = config.models.profiles.map((profile): ModelProfile => {
    if (profile.id === "deepseek-default") {
      return {
        ...profile,
        provider: "deepseek",
        apiKey: config.deepseek.apiKey,
        baseUrl: config.deepseek.baseUrl,
        model: config.deepseek.model,
        apiKeyConfigured: Boolean(config.deepseek.apiKey),
      };
    }
    const apiKey = secrets[profile.id] || profile.apiKey || "";
    return { ...profile, apiKey, apiKeyConfigured: Boolean(apiKey) };
  });
  return { ...config, models: { ...config.models, profiles } };
}

function publicConfig(config: AppConfig): AppConfig {
  return {
    ...config,
    deepseek: {
      ...config.deepseek,
      apiKey: "",
      apiKeyConfigured: Boolean(config.deepseek.apiKey),
    },
    models: {
      ...config.models,
      profiles: config.models.profiles.map((profile) => ({
        ...profile,
        apiKey: "",
        apiKeyConfigured: Boolean(profile.apiKey),
      })),
    },
    system: { ...config.system, autoLaunch: false },
  };
}

function persistConfig(config: AppConfig): void {
  saveConfig(configPath(), publicConfig(config));
}

function deleteModelProfile(profileId: string): AppConfig {
  if (profileId === "deepseek-default") throw new Error("默认模型配置不能删除");
  const config = getConfig();
  const profile = config.models.profiles.find((item) => item.id === profileId);
  if (!profile) throw new Error("模型配置不存在或已被删除");
  if (config.models.defaultPlannerProfileId === profileId) {
    throw new Error("该模型正作为默认规划模型使用，请先更换默认模型");
  }
  const references = findWorkflowModelProfileReferences(getAllWorkflows(), profileId);
  if (references.length > 0) {
    throw new Error(`模型“${profile.name}”仍被以下工作流引用：${references.join("、")}。请先更换这些节点的模型`);
  }

  if (profile.apiKey) {
    const secrets = loadModelProfileSecrets();
    delete secrets[profileId];
    saveModelProfileSecrets(secrets);
  }
  appConfig = {
    ...config,
    models: { ...config.models, profiles: config.models.profiles.filter((item) => item.id !== profileId) },
  };
  persistConfig(appConfig);
  runtimeBridge?.refreshEmbeddingProvider();
  return publicConfig(appConfig);
}

// ============ 应用标识 ============
app.setName(PRODUCT_NAME);
app.setAppUserModelId(APP_ID);

// ============ 单实例锁 ============
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: file:; connect-src 'self'";
const DEV_CSP =
  "default-src 'self' http://localhost:* http://127.0.0.1:*; script-src 'self' 'unsafe-inline' 'unsafe-eval' http://localhost:* http://127.0.0.1:*; style-src 'self' 'unsafe-inline' http://localhost:* http://127.0.0.1:*; img-src 'self' data: blob: file: http://localhost:* http://127.0.0.1:*; connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*";

function installContentSecurityPolicy(): void {
  const csp = process.env.ELECTRON_RENDERER_URL ? DEV_CSP : PROD_CSP;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders: Record<string, string[]> = {};
    if (details.responseHeaders) {
      for (const [key, value] of Object.entries(details.responseHeaders)) {
        if (key.toLowerCase() !== "content-security-policy") {
          responseHeaders[key] = value;
        }
      }
    }
    responseHeaders["Content-Security-Policy"] = [csp];
    callback({ responseHeaders });
  });
}

// ============ 窗口创建 ============
function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 860,
    minHeight: 560,
    title: PRODUCT_NAME,
    show: false, // 防首屏白屏，ready-to-show 后再 show
    backgroundColor: "#0a0b0d",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.on("ready-to-show", () => {
    mainWindow?.show();
    void checkForAutomaticAppUpdate();
  });

  // 点击关闭按钮时隐藏而非退出（托盘常驻）
  mainWindow.on("close", (event) => {
    if (!isQuitting && hasUsableTray()) {
      event.preventDefault();
      mainWindow?.hide();
      return;
    }
    if (!isQuitting) {
      isQuitting = true;
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  // 外部链接仅允许 http/https 协议用系统浏览器打开，阻断 file:// 等危险协议
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    } else {
      console.warn(`[security] 已拦截非 HTTP(S) 外部链接：${url}`);
    }
    return { action: "deny" };
  });

  // dev/prod 分流
  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
    // DevTools 不自动打开，需要时按 F12 / Ctrl+Shift+I 手动唤起
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
}

// ============ 托盘 ============
function hasUsableTray(): boolean {
  return getConfig().system.trayIcon && tray !== null && !tray.isDestroyed();
}

function createTray(): void {
  tray?.destroy();
  tray = null;
  const iconPath = path.join(appRoot, "assets", "tray-icon.png");
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    console.error(`[tray] 无法加载图标：${iconPath}`);
    return;
  }
  try {
    tray = new Tray(icon);
  } catch (error) {
    console.error(`[tray] 创建托盘图标失败：${iconPath}`, error);
    tray = null;
    return;
  }
  tray.setToolTip(PRODUCT_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `打开 ${PRODUCT_NAME}`, click: showWindow },
      { type: "separator" },
      {
        label: "立即执行心跳",
        click: () => {
          void runTickOnce(getConfig, () => mainWindow).catch((err) => {
            console.error("[scheduler] 托盘手动心跳失败：", err);
          });
        },
      },
      { type: "separator" },
      {
        label: "退出",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on("click", showWindow);
}

// ============ 窗口显示/隐藏 ============
function showWindow(): void {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function toggleWindow(): void {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    showWindow();
  }
}

// ============ 全局快捷键 ============
function registerShortcut(accelerator: string): boolean {
  if (registeredShortcut === accelerator) return true;
  if (!accelerator) {
    if (registeredShortcut) globalShortcut.unregister(registeredShortcut);
    registeredShortcut = null;
    return true;
  }
  let ok = false;
  try {
    ok = globalShortcut.register(accelerator, toggleWindow);
  } catch {
    ok = false;
  }
  if (ok) {
    if (registeredShortcut) globalShortcut.unregister(registeredShortcut);
    registeredShortcut = accelerator;
    console.log(`[shortcut] registered: ${accelerator}`);
  } else {
    console.error(`[shortcut] failed to register: ${accelerator}`);
  }
  return ok;
}

// ============ 配置初始化 ============
// 由 main 进程负责：读取 userData/config.yaml，不存在则创建默认
function initAppConfig(): void {
  const loaded = initConfigFile(configPath());
  let apiKey = loadModelApiKey();
  const legacyKey = loaded.deepseek.apiKey.trim();
  if (!apiKey && legacyKey) {
    saveModelApiKey(legacyKey);
    apiKey = legacyKey;
    console.log("[config] 已将 YAML 中的模型 API Key 迁移到系统安全存储");
  }
  appConfig = {
    ...loaded,
    deepseek: { ...loaded.deepseek, apiKey, apiKeyConfigured: Boolean(apiKey) },
    system: { ...loaded.system, autoLaunch: false },
  };
  appConfig = hydrateModelProfiles(appConfig);
  persistConfig(appConfig);
  console.log(`[config] 已加载 ${configPath()}`);
}

// 获取当前配置（IPC handler 用）
function getConfig(): AppConfig {
  if (!appConfig) {
    // 理论上不会走到这里，whenReady 时已 init
    const loaded = loadConfig(configPath());
    const apiKey = loadModelApiKey() || loaded.deepseek.apiKey;
    appConfig = hydrateModelProfiles({ ...loaded, deepseek: { ...loaded.deepseek, apiKey, apiKeyConfigured: Boolean(apiKey) } });
  }
  return appConfig;
}

// 更新配置（partial merge → 内存 + 磁盘）
function updateConfig(partial: Partial<AppConfig>): AppConfig {
  const current = getConfig();
  const requestedShortcut = partial.system?.globalShortcut;
  if (requestedShortcut !== undefined && requestedShortcut !== registeredShortcut) {
    if (!registerShortcut(requestedShortcut)) {
      throw new Error("快捷键格式无效或已被其他应用占用，原快捷键保持不变");
    }
  }
  const incomingKey = partial.deepseek?.apiKey?.trim();
  if (incomingKey) saveModelApiKey(incomingKey);
  let profileSecretsChanged = false;
  const profileSecrets = loadModelProfileSecrets();
  const currentProfiles = new Map(current.models.profiles.map((profile) => [profile.id, profile]));
  const incomingProfiles = partial.models?.profiles?.map((profile): ModelProfile => {
    const submittedKey = profile.apiKey.trim();
    const apiKey = submittedKey || currentProfiles.get(profile.id)?.apiKey || profileSecrets[profile.id] || "";
    if (submittedKey) {
      profileSecrets[profile.id] = submittedKey;
      profileSecretsChanged = true;
    }
    return { ...profile, apiKey, apiKeyConfigured: Boolean(apiKey) };
  });
  if (profileSecretsChanged) saveModelProfileSecrets(profileSecrets);
  const merged = mergeConfig(current, {
    ...partial,
    deepseek: partial.deepseek
      ? { ...partial.deepseek, apiKey: incomingKey || current.deepseek.apiKey, apiKeyConfigured: Boolean(incomingKey || current.deepseek.apiKey) }
      : undefined,
    models: partial.models
      ? { ...partial.models, profiles: incomingProfiles ?? current.models.profiles }
      : undefined,
    system: partial.system ? { ...partial.system, autoLaunch: false } : undefined,
  });
  appConfig = hydrateModelProfiles(merged);
  persistConfig(appConfig);
  runtimeBridge?.refreshEmbeddingProvider();

  // 同步运行时状态：快捷键变了就重注册
  // 同步运行时状态：开关变化时启动/停止调度器（不要求窗口处于打开状态）
  if (partial.agent) {
    startScheduler(getConfig, () => mainWindow);
    agentRunQueue.notifyRuntimeChanged();
  }
  if (partial.system?.trayIcon !== undefined) {
    if (merged.system.trayIcon) createTray();
    else {
      tray?.destroy();
      tray = null;
    }
  }

  return publicConfig(appConfig);
}

function assertWorkflowModelsReady(workflow: UpsertWorkflowInput | WorkflowRule): void {
  const nodes = [
    ...workflow.actions.filter((action) => action.type === "agent").map((action) => ({ id: action.id, label: action.label, agent: action.config.agent })),
    ...(workflow.graph?.nodes ?? []).filter((node) => node.type === "agent").map((node) => ({ id: node.id, label: node.label, agent: node.config.agent })),
  ];
  const seen = new Set<string>();
  for (const node of nodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    const profileId = node.agent?.modelProfileId;
    if (!profileId) throw new Error(`Agent 节点“${node.label}”尚未选择模型，请先配置`);
    const profile = getConfig().models.profiles.find((item) => item.id === profileId);
    if (!profile) throw new Error(`Agent 节点“${node.label}”引用的模型配置已失效，请重新选择`);
    if (!profile.apiKey) throw new Error(`模型“${profile.name}”缺少 API Key，请先到设置中配置`);
    if (node.agent?.inputSource !== "previous" && !profile.capabilities.includes("image")) {
      throw new Error(`模型“${profile.name}”不支持图片输入，请更换模型配置`);
    }
  }

  const integrationNodes = [
    ...workflow.actions.filter((action) => action.type === "send_feishu_message").map((action) => ({ id: action.id, label: action.label, config: action.config })),
    ...(workflow.graph?.nodes ?? []).filter((node) => node.type === "send_feishu_message").map((node) => ({ id: node.id, label: node.label, config: node.config })),
  ];
  const integrations = new Map(getAllIntegrations().map((integration) => [integration.id, integration]));
  const seenIntegrationNodes = new Set<string>();
  for (const node of integrationNodes) {
    if (seenIntegrationNodes.has(node.id)) continue;
    seenIntegrationNodes.add(node.id);
    const integrationId = node.config.integrationId;
    const targetId = node.config.integrationTargetId;
    const integration = integrationId ? integrations.get(integrationId) : null;
    if (!integration) throw new Error(`飞书节点“${node.label}”尚未选择有效适配器`);
    if (integration.status !== "connected") throw new Error(`飞书适配器“${integration.name}”尚未通过测试连接`);
    if (!targetId || !integration.config.targets.some((target) => target.id === targetId)) {
      throw new Error(`飞书节点“${node.label}”尚未选择授权目标群`);
    }
    if (!node.config.messageTemplate?.trim()) throw new Error(`飞书节点“${node.label}”缺少消息模板`);
  }
}

type UpdateCheck = {
  currentVersion: string;
  updateAvailable: boolean;
  manifest: { version: string; notes?: { features?: string[]; fixes?: string[] } } | null;
  error: string | null;
};

function updateClient(): {
  checkForUpdate: (options: { currentVersion: string }) => Promise<UpdateCheck>;
} {
  return require(path.join(appRoot, "bin", "update-client.cjs"));
}

async function checkForAppUpdate(): Promise<UpdateCheck> {
  return updateClient().checkForUpdate({ currentVersion: app.getVersion() });
}

function startAppUpdate(): { ok: true } | { ok: false; error: string } {
  const nodePath = process.env.MISSION_CONSOLE_NODE_PATH;
  if (!nodePath) return { ok: false, error: "自动更新仅适用于通过 mission-console 全局安装的正式版。" };
  const updater = path.join(appRoot, "bin", "apply-update.cjs");
  const child = spawn(nodePath, [updater, "--wait-pid", String(process.pid)], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, MISSION_CONSOLE_NODE_PATH: nodePath },
  });
  child.unref();
  setTimeout(() => {
    isQuitting = true;
    app.quit();
  }, 250);
  return { ok: true };
}

function updateCheckStatePath(): string {
  return path.join(app.getPath("userData"), "update-check.json");
}

function wasRecentlyCheckedForUpdates(): boolean {
  try {
    const value = JSON.parse(fs.readFileSync(updateCheckStatePath(), "utf8")) as { checkedAt?: unknown };
    return typeof value.checkedAt === "number" && Date.now() - value.checkedAt < UPDATE_CHECK_INTERVAL_MS;
  } catch {
    return false;
  }
}

async function checkForAutomaticAppUpdate(): Promise<void> {
  if (process.env.MISSION_CONSOLE_RELEASE_BUILD !== "1" || wasRecentlyCheckedForUpdates()) return;
  const result = await checkForAppUpdate();
  fs.writeFileSync(updateCheckStatePath(), JSON.stringify({ checkedAt: Date.now() }), "utf8");
  if (result.error || !result.updateAvailable || !result.manifest || !mainWindow || mainWindow.isDestroyed()) return;
  const notes = [...(result.manifest.notes?.features ?? []), ...(result.manifest.notes?.fixes ?? [])];
  const choice = await dialog.showMessageBox(mainWindow, {
    type: "info",
    title: `${PRODUCT_NAME} 有新版本`,
    message: `发现 v${result.manifest.version}，是否立即安装？`,
    detail: notes.length ? notes.map((note) => `• ${note}`).join("\n") : "更新会下载经 SHA-256 校验的 GitHub Release，并在重启后生效。",
    buttons: ["立即更新", "稍后"],
    defaultId: 0,
    cancelId: 1,
  });
  if (choice.response === 0) startAppUpdate();
}

// ============ IPC 注册 ============
// IPC handler 路由：渲染进程 invoke 的 channel → 调 core/Service
// Phase 3：读操作；Phase 4：加 config 读写 + 模型连接测试
function registerIpc(): void {
  ipcMain.handle("app:version", () => app.getVersion());
  ipcMain.handle("app:platform", () => process.platform);
  ipcMain.handle("app:update:check", () => checkForAppUpdate());
  ipcMain.handle("app:update:install", () => startAppUpdate());

  // 任务舱
  ipcMain.handle("folder:list", () => getAllFoldersWithDetails());
  ipcMain.handle("folder:get", (_e: unknown, id: string) => getFolderDetail(id));
  ipcMain.handle("folder:create", (_e, input: Parameters<typeof createFolder>[0]) => {
    const created = createFolder(input);
    runtimeBridge?.startWatching(created.id);
    return created;
  });
  ipcMain.handle("folder:delete", (_e, folderId: string) => {
    const deleted = deleteFolder(folderId);
    if (deleted) runtimeBridge?.stopWatching(folderId);
    return deleted;
  });

  // 接口适配器
  ipcMain.handle("integration:list", () => getAllIntegrations());
  ipcMain.handle("integration:create", (_e, input: UpsertIntegrationInput) =>
    createIntegration(input),
  );
  ipcMain.handle("integration:update", (_e, id: string, input: UpsertIntegrationInput) =>
    updateIntegration(id, input),
  );
  ipcMain.handle("integration:delete", (_e, id: string) => deleteIntegration(id));
  ipcMain.handle("integration:targets", (_e, id: string) => listFeishuTargets(id));
  ipcMain.handle("integration:test", async (_e, id: string, targetId: string) => {
    await testFeishuConnection(id, targetId);
    return getAllIntegrations().find((item) => item.id === id) ?? null;
  });

  // 工作流
  ipcMain.handle("workflow:list", () => getAllWorkflows());
  ipcMain.handle("workflow:create", (_e, input: UpsertWorkflowInput) => {
    if (input.enabled) assertWorkflowModelsReady(input);
    return createWorkflow(input);
  });
  ipcMain.handle("workflow:update", (_e, id: string, input: UpsertWorkflowInput) => {
    if (input.enabled) assertWorkflowModelsReady(input);
    return updateWorkflow(id, input);
  });
  ipcMain.handle("workflow:delete", (_e, id: string) => deleteWorkflow(id));
  ipcMain.handle("workflow:runs", (_e, id: string) => getWorkflowRuns(id));
  ipcMain.handle("workflow:steps", (_e, runId: string) => WorkflowStepRunRepository.list(runId));
  ipcMain.handle("workflow:run", async (_e, id: string, folderId?: string | null) => {
    const workflow = getWorkflowById(id);
    if (!workflow) throw new Error("工作流不存在");
    assertWorkflowModelsReady(workflow);
    const run = await runWorkflow(id, {
      type: "manual",
      folderId: folderId ?? null,
      timestamp: Date.now(),
    });
    return run;
  });
  ipcMain.handle("workflow:resume", (_e, runId: string) => resumeWorkflowRun(runId));

  // ============ 配置（Phase 4） ============
  // 渲染层只得到“已配置”状态，不得到可逆的 API Key。
  ipcMain.handle("config:get", () => publicConfig(getConfig()));
  // 更新配置（partial merge），返回合并后的完整 config
  ipcMain.handle("config:set", (_e: unknown, partial: Partial<AppConfig>) =>
    updateConfig(partial),
  );
  // 测试 OpenAI 兼容模型连接：发一个最小请求验证 key
  ipcMain.handle("deepseek:test", async () => {
    try {
      const result = await testDeepSeek(getConfig().deepseek);
      return { ok: true, content: result.content, model: result.model };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  ipcMain.handle("model-profile:test", async (_e, profileId: string) => {
    try {
      const profile = getConfig().models.profiles.find((item) => item.id === profileId);
      if (!profile) throw new Error("模型配置不存在或已被删除");
      const result = await testModelProfileConnection(profile);
      return { ok: true as const, content: result.content, model: result.model };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcMain.handle("model-profile:delete", (_e, profileId: string) => deleteModelProfile(profileId));

  // Copilot：模型只在用户显式选择“智能分析”或“创建草稿”时调用。
  // 上下文由主进程从本地数据库构建，渲染进程无法传入文件路径或凭据。
  ipcMain.handle("copilot:analyze", async (_e, prompt: string) => {
    try {
      const config = getConfig();
      const result = await analyzeWithCopilot(config.deepseek, getAllFoldersWithDetails(), prompt, {
        modelConcurrency: config.agent.maxConcurrentRuns,
        modelCapacityKey: `${config.deepseek.baseUrl}|${config.deepseek.model}`,
      });
      return { ok: true as const, result };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcMain.handle("copilot:draft", async (_e, prompt: string, baseDraft?: CopilotDraft | null) => {
    try {
      const config = getConfig();
      const result = await draftWithCopilot(config.deepseek, getAllFoldersWithDetails(), prompt, {
        modelConcurrency: config.agent.maxConcurrentRuns,
        modelCapacityKey: `${config.deepseek.baseUrl}|${config.deepseek.model}`,
        modelProfiles: config.models.profiles,
        baseDraft: baseDraft ?? null,
      });
      return { ok: true as const, result };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // ============ 写操作（Phase 5） ============
  // folder 状态变更（归档/暂停/恢复/完成）
  ipcMain.handle(
    "folder:updateStatus",
    (_e, folderId: string, status: string) => {
      const updated = setFolderStatus(folderId, status as TaskFolder["status"]);
      if (updated) {
        if (updated.status === "archived") runtimeBridge?.stopWatching(folderId);
        else runtimeBridge?.startWatching(folderId);
      }
      return updated;
    },
  );
  // todo 切换完成状态
  ipcMain.handle(
    "todo:create",
    (_e, folderId: string, input: Parameters<typeof createTodo>[1]) =>
      createTodo(folderId, input),
  );
  ipcMain.handle(
    "todo:toggle",
    (_e, folderId: string, todoId: string, done: boolean) => {
      return toggleTodo(folderId, todoId, done);
    },
  );
  // 添加材料
  ipcMain.handle("material:add", (_e, folderId: string, material: unknown) => {
    const added = addMaterial(folderId, material as Parameters<typeof addMaterial>[1]);
    runtimeBridge?.onMaterialChanged(folderId, added.id);
    return added;
  });
  ipcMain.handle("material:updateNote", (_e, folderId: string, materialId: string, content: string) => {
    const updated = updateNoteMaterial(folderId, materialId, content);
    runtimeBridge?.onMaterialChanged(folderId, updated.id);
    return updated;
  });
  ipcMain.handle(
    "todo:update",
    (_e, folderId: string, todoId: string, input: Parameters<typeof updateTodo>[2]) =>
      updateTodo(folderId, todoId, input),
  );
  ipcMain.handle("material:renameNote", (_e, folderId: string, materialId: string, name: string) => {
    const renamed = renameNoteMaterial(folderId, materialId, name);
    runtimeBridge?.onMaterialChanged(folderId, renamed.id);
    return renamed;
  });
  ipcMain.handle("material:delete", (_e, folderId: string, materialId: string) => {
    const deleted = deleteMaterial(folderId, materialId);
    if (deleted) runtimeBridge?.onMaterialDeleted(folderId);
    return deleted;
  });
  ipcMain.handle(
    "todo:updateAssignment",
    (_e, folderId: string, todoId: string, input: Parameters<typeof updateTodoAssignment>[2]) =>
      updateTodoAssignment(folderId, todoId, input),
  );
  ipcMain.handle("material:checkAvailability", (_e, folderId: string) => {
    const folder = getFolderDetail(folderId);
    if (!folder) throw new Error("任务舱不存在");
    return inspectMaterialAvailability(folder.materials);
  });
  ipcMain.handle("file:pickMaterial", async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: "选择要引用的材料文件",
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled || result.filePaths.length === 0) return [];
    return result.filePaths.map((filePath) => ({
      path: filePath,
      name: path.basename(filePath),
    }));
  });
  ipcMain.handle("file:inspectMaterial", (_e, filePath: string) => {
    const candidate = filePath.trim();
    if (!candidate || !path.isAbsolute(candidate)) {
      return { ok: false as const, error: "请输入完整的本地文件路径" };
    }
    try {
      if (!fs.statSync(candidate).isFile()) {
        return { ok: false as const, error: "所选路径不是文件" };
      }
      const resolvedPath = fs.realpathSync(candidate);
      return { ok: true as const, path: resolvedPath, name: path.basename(resolvedPath) };
    } catch {
      return { ok: false as const, error: "文件不存在或当前不可访问" };
    }
  });
  ipcMain.handle("material:open", async (_e, folderId: string, materialId: string) => {
    const material = getFolderDetail(folderId)?.materials.find((item) => item.id === materialId);
    if (!material) return { ok: false, error: "材料不存在或不属于当前任务舱" };
    const target = material.content.trim();
    if (/^https?:\/\//i.test(target)) {
      await shell.openExternal(target);
      return { ok: true };
    }
    if (!path.isAbsolute(target)) {
      return { ok: false, error: "该材料没有可打开的本地文件或链接" };
    }
    if (getMaterialAvailability(material) === "missing") {
      return { ok: false, error: "源文件已在外部移动或删除；可从材料库移除此失效引用。" };
    }
    const ext = path.extname(target).toLowerCase();
    if (BLOCKED_EXECUTABLE_EXTENSIONS.has(ext)) {
      return {
        ok: false,
        error: `出于安全限制，不允许直接执行 ${ext} 可执行文件，请使用「在文件夹中定位」查看。`,
      };
    }
    const error = await shell.openPath(target);
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle("material:reveal", (_e, folderId: string, materialId: string) => {
    const material = getFolderDetail(folderId)?.materials.find((item) => item.id === materialId);
    if (!material) return { ok: false, error: "材料不存在或不属于当前任务舱" };
    const target = material.content.trim();
    if (!path.isAbsolute(target) || !fs.existsSync(target)) {
      return { ok: false, error: "该材料没有可定位的本地文件" };
    }
    shell.showItemInFolder(target);
    return { ok: true };
  });
  // Agent 开关
  ipcMain.handle(
    "agent:toggle",
    (_e, folderId: string, enabled: boolean) => toggleAgent(folderId, enabled),
  );
  ipcMain.handle(
    "agent:updateConfig",
    (_e, folderId: string, input: Parameters<typeof updateAgentConfig>[1]) =>
      updateAgentConfig(folderId, input),
  );
  // Workflow 开关
  ipcMain.handle(
    "workflow:toggle",
    (_e, workflowId: string, enabled: boolean) => {
      const workflow = getWorkflowById(workflowId);
      if (!workflow) throw new Error("工作流不存在");
      if (enabled) assertWorkflowModelsReady(workflow);
      return toggleWorkflow(workflowId, enabled);
    },
  );

  // ============ 心跳（Phase 5） ============
  // 手动触发一次心跳
  ipcMain.handle("agent:triggerHeartbeat", async () => {
    try {
      const result = await runTickOnce(getConfig, () => mainWindow);
      return {
        ok: true,
        scanned: result.scanned,
        executed: result.executed,
        succeeded: result.succeeded,
        failed: result.failed,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  // 手动触发单个舱体的 Agent
  ipcMain.handle("agent:runOnce", async (_e, folderId: string) => {
    try {
      const result = await runFolderOnce(getConfig, () => mainWindow, folderId);
      return { ok: result.ok, summary: result.summary, error: result.error };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  ipcMain.handle("agent:schedulerStatus", () => getSchedulerStatus());
  ipcMain.handle("agent:runs", (_e, folderId?: string | null, limit = 50) =>
    folderId
      ? AgentRunRepository.listRecentByFolder(folderId, Math.min(Math.max(limit, 1), 100))
      : AgentRunRepository.listRecent(Math.min(Math.max(limit, 1), 100)),
  );
  ipcMain.handle("agent:cancelRun", (_e, runId: string) => ({
    ok: agentRunQueue.cancel(runId),
  }));
  ipcMain.handle("agent:retryRun", (_e, runId: string) => {
    try {
      return { ok: true as const, run: agentRunQueue.retry(runId).run };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // 兼容旧 settings:get（让现有 store 不破，后续逐步迁移到 config:get）
  ipcMain.handle("settings:get", (_event: unknown, key: string) => {
    const cfg = getConfig();
    if (key === "globalShortcut") return cfg.system.globalShortcut;
    if (key === "openAtLogin") return cfg.system.autoLaunch;
    if (key === "heartbeatInterval") return cfg.agent.heartbeatIntervalMin;
    return null;
  });
  ipcMain.handle("settings:set", () => {
    return true;
  });

  // 通知：渲染层订阅 agent:event，主进程通过 webContents.send 主动推送
}

// ============ 数据库初始化 ============
// 由 main 进程负责：判断库文件是否存在 → 决定是否需要 seed
// 之后委托给 core 层执行（core 不 import electron，只接收字符串路径）
function initAppDatabase(): void {
  const userDataDir = app.getPath("userData");
  const dbPath = path.join(userDataDir, "mission.db");
  const isFirstLaunch = !fs.existsSync(dbPath);

  try {
    initDatabase({ dbPath });
    migrateDatabase();
    recoverDecidedAgentApprovals();
    const interruptedRuns = AgentRunRepository.recoverInterruptedRuns();
    if (interruptedRuns > 0) {
      console.warn(`[agent-run] 已将 ${interruptedRuns} 个异常中断的 Run 标记为取消`);
    }
    if (isFirstLaunch) {
      seedDatabase();
      console.log(`[db] 首次启动，种子数据已写入 ${dbPath}`);
    } else {
      console.log(`[db] 已连接 ${dbPath}（schema v${getSchemaVersion()}）`);
    }
  } catch (err) {
    // 数据库初始化失败是致命错误，但不要让窗口也不起来
    // 渲染层会通过 IPC 查询时收到错误，提示用户
    console.error("[db] 初始化失败：", err);
  }
}

// ============ 应用生命周期 ============
app.whenReady().then(() => {
  configureIntegrationSecretStore(createIntegrationSecretVault(
    path.join(app.getPath("userData"), "integration-secrets.secret"),
  ));
  initAppDatabase();
  const migratedIntegrationSecrets = migrateLegacyIntegrationSecrets((value) => {
    try {
      return safeStorage.decryptString(Buffer.from(value, "base64"));
    } catch {
      return value;
    }
  });
  if (migratedIntegrationSecrets > 0) {
    console.log(`[integration] 已将 ${migratedIntegrationSecrets} 个适配器的旧凭据迁入系统安全存储`);
  }
  initAppConfig();
  installContentSecurityPolicy();
  createWindow();
  if (getConfig().system.trayIcon) createTray();
  runtimeBridge = createRuntimeBridge({
    ipcMain,
    getConfig,
    getUserDataDir: () => app.getPath("userData"),
    getArtifactRoot: getAgentArtifactRoot,
    sendToMainWindow,
  });
  runtimeBridge.startWatching();
  registerIpc();
  configureAgentRuntime(() => ({
    modelConcurrency: getConfig().agent.maxConcurrentRuns,
    modelCapacityKey: `${getConfig().deepseek.baseUrl}|${getConfig().deepseek.model}`,
    artifactRoot: getAgentArtifactRoot(),
    modelRouter: runtimeBridge?.modelRouter,
    notify: ({ title, body, folderId }) => {
      sendToMainWindow("agent:event", {
        type: "agent_notification",
        title,
        body,
        folderId,
        timestamp: Date.now(),
      });
    },
    runWorkflow: (workflowId, folderId) => runWorkflow(workflowId, {
      type: "manual",
      folderId,
      timestamp: Date.now(),
    }),
  }));
  agentRunQueue.configure(
    () => ({
      config: getConfig().deepseek,
      options: {
        modelConcurrency: getConfig().agent.maxConcurrentRuns,
        modelCapacityKey: `${getConfig().deepseek.baseUrl}|${getConfig().deepseek.model}`,
        requestTimeoutMs: DEEPSEEK_REQUEST_TIMEOUT_MS,
        artifactRoot: getAgentArtifactRoot(),
        // Phase 2：Agent 流式回合经 ModelRouter（熔断/降级/预算闸门/用量账本）
        modelRouter: runtimeBridge?.modelRouter,
        notify: ({ title, body, folderId }) => {
          sendToMainWindow("agent:event", {
            type: "agent_notification",
            title,
            body,
            folderId,
            timestamp: Date.now(),
          });
        },
        runWorkflow: (workflowId, folderId) => runWorkflow(workflowId, {
          type: "manual",
          folderId,
          timestamp: Date.now(),
        }),
      },
    }),
    (run) => {
      if (run.id.startsWith("workflow-agent:") && !["queued", "running", "waiting_approval"].includes(run.status)) {
        setImmediate(resumeAgentParents);
      }
      sendToMainWindow("agent:event", {
        type: "agent_run_changed",
        run,
        timestamp: Date.now(),
      });
    },
    {
      onRuntimeEvent: (event) => runtimeBridge?.emitRuntimeEvent(event),
      toolRegistry: runtimeBridge.toolRegistry,
      stateRoot: runtimeBridge.stateRoot,
    },
  );
  const workflowModelRuntime = createWorkflowModelRuntime({
    resolveProfile: (profileId) => getConfig().models.profiles.find((profile) => profile.id === profileId) ?? null,
    modelConcurrency: () => getConfig().agent.maxConcurrentRuns,
    stateRoot: path.join(app.getPath("userData"), "workflow-state"),
    artifactRoot: () =>
      getConfig().storage.vaultDir
        ? path.join(getConfig().storage.vaultDir, "workflow-artifacts")
        : path.join(app.getPath("userData"), "workflow-artifacts"),
    // Phase 2：Workflow Agent 节点经 ModelRouter 路由，回传真实 costUsd 写入 workflow_step_runs
    modelRouter: runtimeBridge.modelRouter,
  });
  disposeWorkflowRuntime = registerWorkflowRuntime({
    ...workflowModelRuntime,
    // Phase 2：DAG v2 mcp_tool 节点 → MCP Client Manager（异常收敛为 ok:false，不抛出）
    callMcpTool: async ({ serverId, toolName, args }) => {
      const startedAt = Date.now();
      try {
        const result = await mcpClientManager.callTool(serverId, toolName, args);
        const latencyMs = Date.now() - startedAt;
        if (!result.ok || result.isError) {
          return { ok: false, error: result.text || `MCP 工具“${toolName}”返回错误`, latencyMs };
        }
        return {
          ok: true,
          output: result.structuredContent ?? { text: result.text, content: result.content },
          latencyMs,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          latencyMs: Date.now() - startedAt,
        };
      }
    },
    // Phase 2：工作流运行时事件统一走 32ms 合帧器推送给渲染层
    emitRuntimeEvent: (event) => runtimeBridge?.emitRuntimeEvent(event),
    runAgent: (folderId, childRunId) => agentRunQueue.enqueueAndWait({
      folderId, source: "workflow", workflowStepRunId: childRunId,
    }),
    sendIntegrationMessage: async ({ node, input, idempotencyKey }) => {
      const integrationId = node.config.integrationId?.trim();
      const targetId = node.config.integrationTargetId?.trim();
      const template = node.config.messageTemplate?.trim();
      if (!integrationId) throw new Error("飞书消息节点尚未选择适配器");
      if (!targetId) throw new Error("飞书消息节点尚未选择授权目标群");
      if (!template) throw new Error("飞书消息节点缺少消息模板");
      const message = renderIntegrationTemplate(template, input);
      await sendFeishuText({ integrationId, targetId, text: message, idempotencyKey });
      return {
        integrationId,
        targetId,
        messageLength: message.length,
        messageHash: createHash("sha256").update(message).digest("hex"),
      };
    },
    notify: (payload) => {
      sendToMainWindow("workflow:event", {
        type: "notification",
        ...payload,
        timestamp: Date.now(),
      });
    },
    changed: (folderIds) => {
      sendToMainWindow("workflow:event", {
        type: "changed",
        folderIds,
        timestamp: Date.now(),
      });
    },
  });
  function resumeAgentParents(): void {
    void resumeCompletedAgentParents().catch(error => console.error("[workflow] 恢复 Agent 父节点失败", error));
  }
  resumeAgentParents();
  workflowTimer = setInterval(() => {
    resumeAgentParents();
    if (workflowTickRunning) return;
    workflowTickRunning = true;
    void runDueScheduledWorkflows()
      .then((runs) => {
        if (runs.length) {
          sendToMainWindow("workflow:event", { type: "runs_completed", runs, timestamp: Date.now() });
        }
      })
      .catch((error) => console.error("[workflow] 定时工作流执行失败：", error))
      .finally(() => { workflowTickRunning = false; });
  }, 60_000);
  // 注册配置中的快捷键（用户可能在设置页改过）
  registerShortcut(getConfig().system.globalShortcut || DEFAULT_SHORTCUT);
  // 启动心跳调度器（按配置的间隔与开关，不依赖窗口句柄存活）
  startScheduler(getConfig, () => mainWindow);
});

// 单实例：第二个实例尝试启动时唤起窗口
app.on("second-instance", () => {
  showWindow();
});

// macOS: 点击 dock 图标时显示窗口
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  } else {
    showWindow();
  }
});

// 托盘不可用时，窗口销毁后必须结束整个应用。
app.on("window-all-closed", () => {
  if (!hasUsableTray()) app.quit();
});

// 退出前清理
app.on("before-quit", () => {
  globalShortcut.unregisterAll();
  stopScheduler();
  agentRunQueue.stop();
  disposeWorkflowRuntime?.();
  disposeWorkflowRuntime = null;
  if (workflowTimer) clearInterval(workflowTimer);
  workflowTimer = null;
  runtimeBridge?.dispose();
  runtimeBridge = null;
  closeDatabase();
});

// 防止后台静默崩溃
process.on("uncaughtException", (err) => {
  console.error("[uncaught]", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
