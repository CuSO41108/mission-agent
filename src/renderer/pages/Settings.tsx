import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { Link } from "react-router-dom";
import {
  KeyRound,
  FolderOpen,
  HeartPulse,
  Monitor,
  Plug,
  Settings2,
  CheckCircle2,
  Loader2,
  AlertCircle,
  Eye,
  EyeOff,
  Languages,
  Moon,
  Sun,
  Download,
  Plus,
  Trash2,
  ShieldAlert,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/i18n";
import { useMissionStore } from "@/store/useMissionStore";
import type {
  AppConfig,
  BudgetExceedAction,
  BudgetPolicy,
  ModelCapability,
  ModelProfile,
  ModelTier,
} from "@core/config";

const DEFAULT_BUDGET_DRAFT: BudgetPolicy = {
  dailyUsdCap: 5,
  perRunUsdCap: 0.5,
  perRunTokenCap: 120_000,
  onExceed: "downgrade_fast",
};

type TestStatus = "idle" | "testing" | "success" | "error";
type UpdateStatus = "idle" | "checking" | "available" | "latest" | "error";
type AppConfigPatch = Omit<Partial<AppConfig>, "system"> & {
  system?: Partial<AppConfig["system"]>;
};

export default function Settings() {
  const { locale, setLocale, theme, setTheme, text: t } = usePreferences();
  const integrations = useMissionStore((state) => state.integrations);
  const [config, setConfigState] = useState<AppConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [testStatus, setTestStatus] = useState<TestStatus>("idle");
  const [testMessage, setTestMessage] = useState("");
  const [profileDrafts, setProfileDrafts] = useState<ModelProfile[]>([]);
  const [profileKeys, setProfileKeys] = useState<Record<string, string>>({});
  const [profileTest, setProfileTest] = useState<Record<string, { status: TestStatus; message: string }>>({});
  // 用于模型连接测试与受控草稿编辑，避免每次按键写盘 config.yaml
  const [draftApiKey, setDraftApiKey] = useState("");
  const [draftModel, setDraftModel] = useState("deepseek-chat");
  const [draftBaseUrl, setDraftBaseUrl] = useState("https://api.deepseek.com");
  const [draftVaultDir, setDraftVaultDir] = useState("");
  const [draftHeartbeatInterval, setDraftHeartbeatInterval] = useState(60);
  const [draftMaxConcurrentRuns, setDraftMaxConcurrentRuns] = useState(2);
  const [draftShortcut, setDraftShortcut] = useState("");
  const [draftBudget, setDraftBudget] = useState<BudgetPolicy>(DEFAULT_BUDGET_DRAFT);
  const [budgetSavedMessage, setBudgetSavedMessage] = useState("");
  const [saveError, setSaveError] = useState("");
  const [appVersion, setAppVersion] = useState("");
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle");
  const [updateMessage, setUpdateMessage] = useState("");

  // 加载配置
  useEffect(() => {
    void window.missionConsole.getConfig().then((cfg) => {
      setConfigState(cfg);
      setDraftApiKey("");
      setDraftModel(cfg.deepseek.model);
      setDraftBaseUrl(cfg.deepseek.baseUrl);
      setDraftVaultDir(cfg.storage.vaultDir);
      setProfileDrafts(cfg.models.profiles.filter((profile) => profile.id !== "deepseek-default"));
      setDraftHeartbeatInterval(cfg.agent.heartbeatIntervalMin);
      setDraftMaxConcurrentRuns(cfg.agent.maxConcurrentRuns);
      setDraftShortcut(cfg.system.globalShortcut);
      setDraftBudget({
        dailyUsdCap: cfg.budget?.dailyUsdCap ?? DEFAULT_BUDGET_DRAFT.dailyUsdCap,
        perRunUsdCap: cfg.budget?.perRunUsdCap ?? DEFAULT_BUDGET_DRAFT.perRunUsdCap,
        perRunTokenCap: cfg.budget?.perRunTokenCap ?? DEFAULT_BUDGET_DRAFT.perRunTokenCap,
        onExceed: cfg.budget?.onExceed ?? DEFAULT_BUDGET_DRAFT.onExceed,
      });
      setLoading(false);
    });
    void window.missionConsole.getVersion().then(setAppVersion);
  }, []);

  async function checkForUpdate() {
    setUpdateStatus("checking");
    setUpdateMessage("");
    const result = await window.missionConsole.checkForAppUpdate();
    if (result.error) {
      setUpdateStatus("error");
      setUpdateMessage(result.error);
    } else if (result.updateAvailable && result.manifest) {
      setUpdateStatus("available");
      const notes = [...(result.manifest.notes?.features ?? []), ...(result.manifest.notes?.fixes ?? [])];
      setUpdateMessage(`${t("发现新版本", "New version available")} v${result.manifest.version}${notes.length ? ` · ${notes.join("；")}` : ""}`);
    } else {
      setUpdateStatus("latest");
      setUpdateMessage(t("当前已是最新版本", "You are up to date"));
    }
  }

  async function installUpdate() {
    const result = await window.missionConsole.installAppUpdate();
    if (!result.ok) {
      setUpdateStatus("error");
      setUpdateMessage(result.error);
    }
  }

  // 保存局部配置
  async function savePartial(partial: AppConfigPatch) {
    if (!config) return null;
    setSaving(true);
    setSaveError("");
    try {
      const merged = await window.missionConsole.setConfig(partial);
      setConfigState(merged);
      return merged;
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function saveHeartbeatInterval() {
    const merged = await savePartial({
      agent: {
        ...config!.agent,
        heartbeatIntervalMin: draftHeartbeatInterval,
      },
    });
    if (merged) setDraftHeartbeatInterval(merged.agent.heartbeatIntervalMin);
  }

  async function saveMaxConcurrentRuns() {
    const merged = await savePartial({
      agent: {
        ...config!.agent,
        maxConcurrentRuns: draftMaxConcurrentRuns,
      },
    });
    if (merged) setDraftMaxConcurrentRuns(merged.agent.maxConcurrentRuns);
  }

  function patchProfile(profileId: string, patch: Partial<ModelProfile>) {
    setProfileDrafts((profiles) => profiles.map((profile) => profile.id === profileId ? { ...profile, ...patch } : profile));
  }

  function toggleCapability(profile: ModelProfile, capability: ModelCapability) {
    const capabilities = profile.capabilities.includes(capability)
      ? profile.capabilities.filter((item) => item !== capability)
      : [...profile.capabilities, capability];
    patchProfile(profile.id, { capabilities });
  }

  function toggleFallbackProfile(profile: ModelProfile, candidateId: string) {
    if (candidateId === profile.id) return;
    const current = profile.fallbackProfileIds ?? [];
    const next = current.includes(candidateId)
      ? current.filter((item) => item !== candidateId)
      : [...current, candidateId];
    patchProfile(profile.id, { fallbackProfileIds: next });
  }

  async function saveBudgetPolicy() {
    if (!config) return;
    setBudgetSavedMessage("");
    const sanitized: BudgetPolicy = {
      dailyUsdCap: Math.max(0, Number.isFinite(draftBudget.dailyUsdCap) ? draftBudget.dailyUsdCap : 0),
      perRunUsdCap: Math.max(0, Number.isFinite(draftBudget.perRunUsdCap) ? draftBudget.perRunUsdCap : 0),
      perRunTokenCap: Math.max(
        1000,
        Math.round(Number.isFinite(draftBudget.perRunTokenCap) ? draftBudget.perRunTokenCap : 120_000),
      ),
      onExceed: draftBudget.onExceed,
    };
    const merged = await savePartial({ budget: sanitized });
    if (merged?.budget) {
      setDraftBudget({ ...merged.budget });
      setBudgetSavedMessage(t("预算与熔断策略已保存", "Budget & circuit-breaker policy saved"));
    }
  }

  async function saveModelProfiles() {
    if (!config) return null;
    const profiles = [
      ...config.models.profiles.filter((profile) => profile.id === "deepseek-default"),
      ...profileDrafts.map((profile) => ({ ...profile, apiKey: profileKeys[profile.id] ?? "" })),
    ];
    const merged = await savePartial({ models: { ...config.models, profiles } });
    if (merged) {
      setProfileDrafts(merged.models.profiles.filter((profile) => profile.id !== "deepseek-default"));
      setProfileKeys({});
    }
    return merged;
  }

  async function testModelProfile(profileId: string) {
    setProfileTest((current) => ({ ...current, [profileId]: { status: "testing", message: "" } }));
    try {
      const saved = await saveModelProfiles();
      if (!saved) {
        setProfileTest((current) => ({ ...current, [profileId]: { status: "error", message: t("模型配置保存失败", "Could not save model profile") } }));
        return;
      }
      const result = await window.missionConsole.testModelProfile(profileId);
      setProfileTest((current) => ({
        ...current,
        [profileId]: result.ok
          ? { status: "success", message: `${t("连接成功", "Connected")} · ${result.model}` }
          : { status: "error", message: result.error },
      }));
    } catch (error) {
      setProfileTest((current) => ({
        ...current,
        [profileId]: { status: "error", message: error instanceof Error ? error.message : String(error) },
      }));
    }
  }

  async function deleteModelProfile(profile: ModelProfile) {
    const persisted = config?.models.profiles.some((item) => item.id === profile.id) ?? false;
    if (persisted && !window.confirm(`永久删除模型配置“${profile.name}”？对应 API Key 也会从安全存储中清除。`)) return;
    if (!persisted) {
      setProfileDrafts((profiles) => profiles.filter((item) => item.id !== profile.id));
      setProfileKeys((keys) => { const next = { ...keys }; delete next[profile.id]; return next; });
      setProfileTest((tests) => { const next = { ...tests }; delete next[profile.id]; return next; });
      return;
    }
    try {
      const merged = await window.missionConsole.deleteModelProfile(profile.id);
      setConfigState(merged);
      setProfileDrafts(merged.models.profiles.filter((item) => item.id !== "deepseek-default"));
      setProfileKeys((keys) => { const next = { ...keys }; delete next[profile.id]; return next; });
      setProfileTest((tests) => { const next = { ...tests }; delete next[profile.id]; return next; });
    } catch (error) {
      setProfileTest((current) => ({
        ...current,
        [profile.id]: { status: "error", message: error instanceof Error ? error.message : String(error) },
      }));
    }
  }

  async function saveBaseUrlIfChanged() {
    if (!config || draftBaseUrl === config.deepseek.baseUrl) return;
    const merged = await savePartial({
      deepseek: { ...config.deepseek, baseUrl: draftBaseUrl },
    });
    if (merged) setDraftBaseUrl(merged.deepseek.baseUrl);
  }

  async function saveVaultDir() {
    if (!config) return;
    const merged = await savePartial({
      storage: { ...config.storage, vaultDir: draftVaultDir },
    });
    if (merged) setDraftVaultDir(merged.storage.vaultDir);
  }

  // 测试 OpenAI 兼容模型连接
  async function testConnection() {
    setTestStatus("testing");
    setTestMessage("");
    // 先保存当前 draft，再触发测试（测试用的是落盘后的 config）
    const saved = await savePartial({
      deepseek: {
        ...config!.deepseek,
        apiKey: draftApiKey,
        model: draftModel,
        baseUrl: draftBaseUrl,
      },
    });
    if (!saved) {
      setTestStatus("error");
      setTestMessage(t("模型配置保存失败，未发起测试请求", "Model settings could not be saved; no test request was sent"));
      return;
    }
    const result = await window.missionConsole.testDeepSeek();
    if (result.ok) {
      setTestStatus("success");
      setTestMessage(`${t("连接成功 · 模型", "Connected · Model")} ${result.model}: ${result.content.slice(0, 60)}`);
    } else {
      setTestStatus("error");
      setTestMessage(result.error);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="w-5 h-5 text-phosphor-400 animate-spin" />
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-6 py-6 space-y-5">
        {/* 页头 */}
        <header className="flex items-center justify-between">
          <div>
            <h1 className="font-display font-bold text-2xl tracking-wide text-ink">{t("设置", "Settings")}</h1>
            <p className="text-[11px] text-ink-faint mt-1 data-mono">
              CONFIG · userData/config.yaml + safeStorage
            </p>
          </div>
          {saving && (
            <div className="flex items-center gap-2 text-[11px] text-phosphor-400">
              <Loader2 className="w-3 h-3 animate-spin" />
              {t("保存中...", "Saving...")}
            </div>
          )}
        </header>

        <Section
          icon={Languages}
          title={t("外观与语言", "Appearance & language")}
          desc={t("界面显示偏好", "Interface display preferences")}
          code="UI"
        >
          <Field label={t("界面语言", "Display language")}>
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => setLocale("zh-CN")}
                className={cn(
                  "flex items-center justify-between border px-3 py-2 text-left transition-colors",
                  locale === "zh-CN"
                    ? "border-phosphor-400/60 bg-phosphor-400/10 text-phosphor-100"
                    : "border-white/10 text-ink-muted hover:border-phosphor-400/30",
                )}
              >
                <span className="text-[12px] font-medium">简体中文</span>
                <span className="text-[10px] data-mono text-ink-faint">ZH</span>
              </button>
              <button
                onClick={() => setLocale("en-US")}
                className={cn(
                  "flex items-center justify-between border px-3 py-2 text-left transition-colors",
                  locale === "en-US"
                    ? "border-phosphor-400/60 bg-phosphor-400/10 text-phosphor-100"
                    : "border-white/10 text-ink-muted hover:border-phosphor-400/30",
                )}
              >
                <span className="text-[12px] font-medium">English</span>
                <span className="text-[10px] data-mono text-ink-faint">EN</span>
              </button>
            </div>
          </Field>
          <Field label={t("界面主题", "Color theme")}>
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => setTheme("dark")}
                className={cn(
                  "flex items-center gap-2 border px-3 py-2 text-left transition-colors",
                  theme === "dark"
                    ? "border-phosphor-400/60 bg-phosphor-400/10 text-phosphor-100"
                    : "border-white/10 text-ink-muted hover:border-phosphor-400/30",
                )}
              >
                <Moon className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span className="text-[12px] font-medium">{t("暗色", "Dark")}</span>
              </button>
              <button
                onClick={() => setTheme("light")}
                className={cn(
                  "flex items-center gap-2 border px-3 py-2 text-left transition-colors",
                  theme === "light"
                    ? "border-phosphor-400/60 bg-phosphor-400/10 text-phosphor-100"
                    : "border-white/10 text-ink-muted hover:border-phosphor-400/30",
                )}
              >
                <Sun className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span className="text-[12px] font-medium">{t("亮色", "Light")}</span>
              </button>
            </div>
          </Field>
        </Section>

        {/* 1. OpenAI 兼容模型配置 */}
        <Section
          icon={KeyRound}
          title={t("模型配置", "Model configuration")}
          desc={t("OpenAI 兼容协议 · DeepSeek 仅为默认示例", "OpenAI-compatible API · DeepSeek is only the default example")}
          code="LLM"
        >
          <Field label="API Key">
            <div className="flex items-center gap-2">
              <input
                type={showApiKey ? "text" : "password"}
                value={draftApiKey}
                onChange={(e) => setDraftApiKey(e.target.value)}
                placeholder={config?.deepseek.apiKeyConfigured ? t("已安全保存；留空表示不更换", "Saved securely; leave blank to keep it") : "sk-xxxxxxxxxxxx"}
                className="flex-1 input"
              />
              <button
                onClick={() => setShowApiKey((v) => !v)}
                className="btn-icon"
                title={showApiKey ? t("隐藏", "Hide") : t("显示", "Show")}
              >
                {showApiKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </Field>

          <Field label={t("模型", "Model")}>
            <input
              type="text"
              value={draftModel}
              onChange={(e) => setDraftModel(e.target.value)}
              placeholder="deepseek-chat / gpt-4.1-mini / ..."
              className="input"
            />
          </Field>

          <Field label="Base URL">
            <input
              type="text"
              value={draftBaseUrl}
              onChange={(e) => setDraftBaseUrl(e.target.value)}
              onBlur={() => void saveBaseUrlIfChanged()}
              placeholder="https://api.deepseek.com"
              className="input"
            />
          </Field>

          <div className="flex items-center gap-3 pt-2">
            <button
              onClick={testConnection}
              disabled={testStatus === "testing" || (!draftApiKey && !config?.deepseek.apiKeyConfigured)}
              className="btn-phosphor"
            >
              {testStatus === "testing" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
              ) : null}
              {t("测试连接", "Test connection")}
            </button>
            <button
              onClick={() =>
                savePartial({
                  deepseek: {
                    ...config!.deepseek,
                    apiKey: draftApiKey,
                    model: draftModel,
                    baseUrl: draftBaseUrl,
                  },
                })
              }
              className="btn-ghost"
            >
              {t("保存", "Save")}
            </button>
            {testStatus === "success" && (
              <span className="flex items-center gap-1.5 text-[11px] text-jade">
                <CheckCircle2 className="w-3.5 h-3.5" />
                {t("连接成功", "Connected")}
              </span>
            )}
            {testStatus === "error" && (
              <span className="flex items-center gap-1.5 text-[11px] text-rose-400">
                <AlertCircle className="w-3.5 h-3.5" />
                {t("连接失败", "Connection failed")}
              </span>
            )}
          </div>

          {testMessage && (
            <div
              className={cn(
                "mt-2 p-2.5 border text-[11px] data-mono break-all",
                testStatus === "success"
                  ? "border-jade/30 bg-jade/5 text-jade"
                  : "border-rose-400/30 bg-rose-400/5 text-rose-300",
              )}
            >
              {testMessage}
            </div>
          )}

          <div className="pt-4 mt-4 border-t border-white/5 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-[12px] font-medium text-ink">{t("工作流模型配置", "Workflow model profiles")}</p>
                <p className="text-[10px] text-ink-faint mt-1">{t("每个 Agent 节点引用一个命名配置；密钥只保存在系统安全存储。", "Each Agent node references a named profile; keys stay in secure storage.")}</p>
              </div>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  const id = `model-${Date.now().toString(36)}`;
                  setProfileDrafts((profiles) => [...profiles, {
                    id,
                    name: "多模态图片识别",
                    provider: "openai_compatible",
                    apiKey: "",
                    baseUrl: "",
                    model: "",
                    capabilities: ["text", "image", "structured_output"],
                    apiKeyConfigured: false,
                    tier: "balanced",
                    contextWindow: 64_000,
                    pricing: { inputPer1MUsd: 0.5, outputPer1MUsd: 1.5 },
                    limits: { rpm: 60, tpm: 120_000 },
                    fallbackProfileIds: [],
                  }]);
                }}
              >
                <Plus className="w-3 h-3" />{t("添加模型", "Add model")}
              </button>
            </div>

            {profileDrafts.map((profile) => {
              const testing = profileTest[profile.id];
              const defaultProfile = config?.models.profiles.find((p) => p.id === "deepseek-default");
              const fallbackCandidates = [
                ...(defaultProfile ? [defaultProfile] : []),
                ...profileDrafts,
              ].filter((candidate) => candidate.id !== profile.id);
              const selectedFallbacks = profile.fallbackProfileIds ?? [];

              return (
                <div key={profile.id} className="border border-white/8 bg-obsidian-850/50 p-3 space-y-3 rounded">
                  <div className="grid grid-cols-2 gap-2">
                    <Field label={t("配置名称", "Profile name")}>
                      <input className="input" value={profile.name} onChange={(event) => patchProfile(profile.id, { name: event.target.value })} />
                    </Field>
                    <Field label={t("服务商", "Provider")}>
                      <select className="input" value={profile.provider} onChange={(event) => patchProfile(profile.id, { provider: event.target.value as ModelProfile["provider"] })}>
                        <option value="dashscope">通义千问 / DashScope</option>
                        <option value="deepseek">DeepSeek</option>
                        <option value="openai_compatible">OpenAI Compatible</option>
                      </select>
                    </Field>
                    <Field label={t("模型", "Model")}>
                      <input className="input" value={profile.model} onChange={(event) => patchProfile(profile.id, { model: event.target.value })} placeholder="例如 gpt-4.1-mini / gemini-2.5-flash / qwen-vl-max" />
                    </Field>
                    <Field label="Base URL">
                      <input className="input" value={profile.baseUrl} onChange={(event) => patchProfile(profile.id, { baseUrl: event.target.value })} />
                    </Field>
                  </div>
                  <Field label="API Key">
                    <input
                      type="password"
                      className="input"
                      value={profileKeys[profile.id] ?? ""}
                      onChange={(event) => setProfileKeys((keys) => ({ ...keys, [profile.id]: event.target.value }))}
                      placeholder={profile.apiKeyConfigured ? t("已安全保存；留空表示不更换", "Saved securely; leave blank to keep it") : "sk-xxxxxxxxxxxx"}
                    />
                  </Field>

                  {/* Phase 2: Routing Tier, Context Window, Pricing & Rate Limits */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1 border-t border-white/5">
                    <Field label={t("路由层级 (Tier)", "Routing tier")}>
                      <select
                        className="input"
                        value={profile.tier ?? "balanced"}
                        onChange={(event) =>
                          patchProfile(profile.id, { tier: event.target.value as ModelTier })
                        }
                      >
                        <option value="fast">fast · 快速 / 低成本</option>
                        <option value="balanced">balanced · 均衡</option>
                        <option value="reasoning">reasoning · 深度推理</option>
                      </select>
                    </Field>
                    <Field label={t("上下文窗口 (Tokens)", "Context window")}>
                      <input
                        type="number"
                        min={1024}
                        step={1024}
                        className="input data-mono"
                        value={profile.contextWindow ?? 64_000}
                        onChange={(event) =>
                          patchProfile(profile.id, {
                            contextWindow: Math.max(1024, Number(event.target.value) || 0),
                          })
                        }
                      />
                    </Field>
                    <Field label={t("输入价格 ($/1M)", "Input ($/1M tok)")}>
                      <input
                        type="number"
                        min={0}
                        step={0.01}
                        className="input data-mono"
                        value={profile.pricing?.inputPer1MUsd ?? 0}
                        onChange={(event) =>
                          patchProfile(profile.id, {
                            pricing: {
                              inputPer1MUsd: Math.max(0, Number(event.target.value) || 0),
                              outputPer1MUsd: profile.pricing?.outputPer1MUsd ?? 0,
                              ...(profile.pricing?.cachedInputPer1MUsd !== undefined
                                ? { cachedInputPer1MUsd: profile.pricing.cachedInputPer1MUsd }
                                : {}),
                            },
                          })
                        }
                      />
                    </Field>
                    <Field label={t("输出价格 ($/1M)", "Output ($/1M tok)")}>
                      <input
                        type="number"
                        min={0}
                        step={0.01}
                        className="input data-mono"
                        value={profile.pricing?.outputPer1MUsd ?? 0}
                        onChange={(event) =>
                          patchProfile(profile.id, {
                            pricing: {
                              inputPer1MUsd: profile.pricing?.inputPer1MUsd ?? 0,
                              outputPer1MUsd: Math.max(0, Number(event.target.value) || 0),
                              ...(profile.pricing?.cachedInputPer1MUsd !== undefined
                                ? { cachedInputPer1MUsd: profile.pricing.cachedInputPer1MUsd }
                                : {}),
                            },
                          })
                        }
                      />
                    </Field>
                    <Field label={t("限流 RPM", "Rate limit RPM")}>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        className="input data-mono"
                        value={profile.limits?.rpm ?? ""}
                        placeholder="60"
                        onChange={(event) => {
                          const raw = event.target.value;
                          patchProfile(profile.id, {
                            limits: {
                              ...profile.limits,
                              rpm: raw === "" ? undefined : Math.max(0, Number(raw) || 0),
                            },
                          });
                        }}
                      />
                    </Field>
                    <Field label={t("限流 TPM", "Rate limit TPM")}>
                      <input
                        type="number"
                        min={0}
                        step={1000}
                        className="input data-mono"
                        value={profile.limits?.tpm ?? ""}
                        placeholder="120000"
                        onChange={(event) => {
                          const raw = event.target.value;
                          patchProfile(profile.id, {
                            limits: {
                              ...profile.limits,
                              tpm: raw === "" ? undefined : Math.max(0, Number(raw) || 0),
                            },
                          });
                        }}
                      />
                    </Field>
                  </div>

                  {/* Phase 2: Ordered Fallback Profile Chain (excluding self) */}
                  <Field label={t("熔断/限流降级链路 (fallbackProfileIds)", "Fallback profiles (ordered)")}>
                    {fallbackCandidates.length === 0 ? (
                      <p className="text-[10px] text-ink-faint">
                        {t("暂无其他可选模型配置。", "No other model profiles available.")}
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {fallbackCandidates.map((candidate) => {
                          const orderIdx = selectedFallbacks.indexOf(candidate.id);
                          const selected = orderIdx >= 0;
                          return (
                            <button
                              key={candidate.id}
                              type="button"
                              onClick={() => toggleFallbackProfile(profile, candidate.id)}
                              className={cn(
                                "inline-flex items-center gap-1.5 px-2 py-1 rounded border text-[10px] transition-colors",
                                selected
                                  ? "border-phosphor-400/55 bg-phosphor-400/12 text-phosphor-500 font-medium"
                                  : "border-white/10 text-ink-muted hover:border-phosphor-400/35",
                              )}
                            >
                              {selected && (
                                <span className="data-mono font-semibold">#{orderIdx + 1}</span>
                              )}
                              <span>{candidate.name}</span>
                              <span className="text-[9px] data-mono text-ink-faint">
                                ({candidate.tier ?? "balanced"})
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </Field>

                  <Field label={t("模型能力", "Capabilities")}>
                    <div className="flex flex-wrap gap-2">
                      {(["text", "image", "structured_output", "reasoning"] as ModelCapability[]).map((capability) => (
                        <label key={capability} className="flex items-center gap-1.5 text-[10px] text-ink-muted border border-white/8 px-2 py-1">
                          <input type="checkbox" checked={profile.capabilities.includes(capability)} onChange={() => toggleCapability(profile, capability)} />
                          {capability}
                        </label>
                      ))}
                    </div>
                  </Field>
                  <div className="flex items-center gap-2">
                    <button className="btn-ghost" onClick={() => void testModelProfile(profile.id)} disabled={testing?.status === "testing"}>
                      {testing?.status === "testing" && <Loader2 className="w-3 h-3 animate-spin" />}{t("保存并测试", "Save & test")}
                    </button>
                    <button className="btn-ghost text-rose-300" onClick={() => void deleteModelProfile(profile)} disabled={testing?.status === "testing"}>
                      <Trash2 className="w-3 h-3" />{t("删除模型", "Delete model")}
                    </button>
                    {testing?.message && <span className={cn("text-[10px]", testing.status === "success" ? "text-jade" : "text-rose-300")}>{testing.message}</span>}
                  </div>
                  <p className="text-[9px] text-ink-faint">连接测试最长等待 15 秒。识图节点可使用任意支持 OpenAI 兼容图片输入的模型，并勾选 image 能力。</p>
                </div>
              );
            })}
            {profileDrafts.length > 0 && <button className="btn-phosphor" onClick={() => void saveModelProfiles()}>{t("保存工作流模型", "Save workflow models")}</button>}
          </div>
        </Section>

        {/* Phase 2: 预算与熔断策略 */}
        <Section
          icon={ShieldAlert}
          title={t("预算与熔断策略", "Budget & Circuit-Breaker Policy")}
          desc={t(
            "控制每日/单次 LLM 消费与 Token 上限，并配置超限自动动作（点击保存后生效）",
            "Control daily & per-run USD/token caps and choose the automatic action on exceed",
          )}
          code="BUDGET"
        >
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Field label={t("每日消费上限 (USD)", "Daily USD cap")}>
              <input
                type="number"
                min={0}
                step={0.5}
                className="input data-mono"
                value={draftBudget.dailyUsdCap}
                onChange={(e) => {
                  setBudgetSavedMessage("");
                  setDraftBudget((prev) => ({
                    ...prev,
                    dailyUsdCap: Number(e.target.value),
                  }));
                }}
              />
            </Field>
            <Field label={t("单次 Run 消费上限 (USD)", "Per-run USD cap")}>
              <input
                type="number"
                min={0}
                step={0.1}
                className="input data-mono"
                value={draftBudget.perRunUsdCap}
                onChange={(e) => {
                  setBudgetSavedMessage("");
                  setDraftBudget((prev) => ({
                    ...prev,
                    perRunUsdCap: Number(e.target.value),
                  }));
                }}
              />
            </Field>
            <Field label={t("单次 Run Token 上限", "Per-run token cap")}>
              <input
                type="number"
                min={1000}
                step={10000}
                className="input data-mono"
                value={draftBudget.perRunTokenCap}
                onChange={(e) => {
                  setBudgetSavedMessage("");
                  setDraftBudget((prev) => ({
                    ...prev,
                    perRunTokenCap: Number(e.target.value),
                  }));
                }}
              />
            </Field>
          </div>

          <Field label={t("超限处理动作 (onExceed)", "Action on budget exceed")}>
            <select
              className="input"
              value={draftBudget.onExceed}
              onChange={(e) => {
                setBudgetSavedMessage("");
                setDraftBudget((prev) => ({
                  ...prev,
                  onExceed: e.target.value as BudgetExceedAction,
                }));
              }}
            >
              <option value="downgrade_fast">
                {t(
                  "downgrade_fast · 自动降级到 fast 层级模型继续执行",
                  "downgrade_fast · Automatically downgrade to fast tier model",
                )}
              </option>
              <option value="pause_hitl">
                {t(
                  "pause_hitl · 暂停并进入 HITL 人工审批确认",
                  "pause_hitl · Pause run and request HITL human approval",
                )}
              </option>
              <option value="abort">
                {t(
                  "abort · 立即中止当前执行并记录 budget_blocked",
                  "abort · Immediately abort execution as budget_blocked",
                )}
              </option>
            </select>
          </Field>

          <div className="flex items-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => void saveBudgetPolicy()}
              disabled={saving}
              className="btn-phosphor"
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {t("保存预算策略", "Save budget policy")}
            </button>
            {budgetSavedMessage && (
              <span className="flex items-center gap-1.5 text-[11px] text-jade">
                <CheckCircle2 className="w-3.5 h-3.5" />
                {budgetSavedMessage}
              </span>
            )}
          </div>
          <p className="text-[10px] text-ink-faint leading-relaxed">
            {t(
              "仅在点击“保存预算策略”时写入本地 config.yaml；熔断器实时状态可在总览页查看并手动重置。",
              "Writes to local config.yaml only when you click Save; inspect live circuit breakers and reset them on the Dashboard.",
            )}
          </p>
        </Section>

        {/* 2. 仓库目录 */}
        <Section icon={FolderOpen} title={t("仓库目录", "Vault directory")} desc={t("归档文件存储位置", "Location for archived files")} code="FS">
          <Field label={t("路径", "Path")}>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={draftVaultDir}
                onChange={(e) => setDraftVaultDir(e.target.value)}
                onBlur={() => {
                  if (config && draftVaultDir !== config.storage.vaultDir) {
                    void saveVaultDir();
                  }
                }}
                placeholder="C:\Users\you\Documents\MissionVault"
                className="input flex-1"
              />
              <button
                type="button"
                onClick={() => void saveVaultDir()}
                className="btn-ghost"
              >
                {t("应用", "Apply")}
              </button>
            </div>
          </Field>
          <p className="text-[11px] text-ink-faint">
            {t("留空则使用引用模式：只记录文件原路径，不复制。归档模式下文件会复制到此目录的子文件夹。", "Leave empty to retain source paths without copying files. Archive mode copies files into subfolders here.")}
          </p>
        </Section>

        {/* 3. 心跳调度 */}
        <Section icon={HeartPulse} title={t("心跳调度", "Heartbeat schedule")} desc={t("Agent 自动巡检间隔", "Automatic Agent check interval")} code="HB">
          <Field label={t("执行频率", "Frequency")}>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={5}
                max={1440}
                step={5}
                value={draftHeartbeatInterval}
                onChange={(e) => setDraftHeartbeatInterval(Number(e.target.value))}
                className="input flex-1"
              />
              <span className="text-[11px] text-ink-muted">{t("分钟", "minutes")}</span>
              <button onClick={saveHeartbeatInterval} className="btn-ghost">
                {t("应用", "Apply")}
              </button>
            </div>
            <p className="text-[10px] text-ink-faint mt-1.5">
              {t("默认 60 分钟，可设置 5–1440 分钟；修改后从当前时间重新计时。", "Defaults to 60 minutes. Allowed range: 5–1440; changing it restarts the countdown.")}
            </p>
          </Field>
          <Field label={t("最大并发 Agent Run", "Max concurrent Agent Runs")}>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={1}
                max={4}
                step={1}
                value={draftMaxConcurrentRuns}
                onChange={(e) => setDraftMaxConcurrentRuns(Number(e.target.value))}
                className="input flex-1"
              />
              <span className="text-[11px] text-ink-muted">{t("个", "runs")}</span>
              <button onClick={saveMaxConcurrentRuns} className="btn-ghost">
                {t("应用", "Apply")}
              </button>
            </div>
            <p className="text-[10px] text-ink-faint mt-1.5">
              {t("默认 2，可设为 1–4。任务 Agent 与智能分析共用当前模型配置的并发额度；同一任务舱仍会串行。", "Defaults to 2; choose 1–4. Agent Runs and smart analysis share the current model capacity; one folder still runs serially.")}
            </p>
          </Field>
          <Toggle
            label={t("心跳开关", "Heartbeat")}
            desc={t("关闭后所有 Agent 停止自动巡检", "Turn off to stop automatic Agent checks")}
            checked={config?.agent.enabled ?? false}
            onChange={(v) => savePartial({ agent: { ...config!.agent, enabled: v } })}
          />
        </Section>

        {/* 4. 系统选项 */}
        <Section icon={Monitor} title={t("系统选项", "System options")} desc={t("桌面应用行为", "Desktop app behavior")} code="SYS">
          <Toggle
            label={t("开机自启", "Launch at startup")}
            desc={t("当前版本暂未启用，默认关闭", "Temporarily unavailable and kept off")}
            checked={false}
            disabled
            onChange={() => undefined}
          />
          <Toggle
            label={t("托盘图标", "Tray icon")}
            desc={t("开启时关闭窗口会隐藏到托盘；关闭时退出应用", "When enabled, closing hides to tray; when disabled, it quits the app")}
            checked={config?.system.trayIcon ?? true}
            onChange={(v) => savePartial({ system: { trayIcon: v } })}
          />
          <Field label={t("全局快捷键", "Global shortcut")}>
            <input
              type="text"
              value={draftShortcut}
              onChange={(e) => setDraftShortcut(e.target.value)}
              placeholder="Ctrl+Alt+Space"
              className="input"
            />
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                className="btn-ghost"
                onClick={async () => {
                  const merged = await savePartial({ system: { ...config!.system, globalShortcut: draftShortcut } });
                  if (merged) setDraftShortcut(merged.system.globalShortcut);
                }}
              >
                {t("应用快捷键", "Apply shortcut")}
              </button>
              <span className="text-[10px] text-ink-faint">{t("输入完成后手动应用；失败时保留旧快捷键。", "Apply after typing; failures keep the previous shortcut.")}</span>
            </div>
          </Field>
        </Section>

        <Section icon={Download} title={t("应用更新", "App updates")} desc={t("从 GitHub Release 安装已校验的最新版本", "Install verified releases from GitHub")} code="UPD">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-[12px] text-ink">Mission Console {appVersion ? `v${appVersion}` : ""}</p>
              <p className="text-[10px] text-ink-faint mt-0.5">{t("检查更新不会发送任务或配置数据。", "Update checks do not send task or configuration data.")}</p>
            </div>
            <div className="flex gap-2 shrink-0">
              <button onClick={() => void checkForUpdate()} disabled={updateStatus === "checking"} className="btn-ghost">
                {updateStatus === "checking" && <Loader2 className="w-3 h-3 animate-spin" />}
                {t("检查更新", "Check for updates")}
              </button>
              {updateStatus === "available" && <button onClick={() => void installUpdate()} className="btn-phosphor">{t("立即更新", "Update now")}</button>}
            </div>
          </div>
          {updateStatus !== "idle" && updateStatus !== "checking" && (
            <p className={cn("text-[11px]", updateStatus === "error" ? "text-rose-300" : updateStatus === "available" ? "text-phosphor-300" : "text-jade")}>{updateMessage}</p>
          )}
        </Section>

        {saveError && (
          <div className="border border-rose-400/30 bg-rose-400/5 px-3 py-2 text-[11px] text-rose-300">
            {saveError}
          </div>
        )}

        {/* 5. 适配器配置入口 */}
        <Section
          icon={Plug}
          title={t("适配器配置", "Adapter configuration")}
          desc={t("地址、认证方式与系统安全凭据", "Endpoints, authentication, and system-secured credentials")}
          code="EXT"
        >
          <div className="grid grid-cols-2 gap-3">
            <div className="border border-white/8 px-3 py-2.5">
              <p className="text-[9px] data-mono text-ink-faint uppercase">{t("已注册", "Registered")}</p>
              <p className="mt-1 font-display text-lg text-ink">{integrations.length}</p>
            </div>
            <div className="border border-white/8 px-3 py-2.5">
              <p className="text-[9px] data-mono text-ink-faint uppercase">{t("运行状态", "Runtime")}</p>
              <p className="mt-1 text-[11px] text-amber-400">NOT CONNECTED</p>
            </div>
          </div>
          <div className="flex items-center justify-between gap-4 pt-1">
            <p className="text-[11px] text-ink-faint leading-relaxed">
              {t("每个适配器独立保存配置；真实连接与同步运行时尚未启用。", "Each adapter keeps its own configuration; connection and sync runtimes are not enabled yet.")}
            </p>
            <Link to="/integrations" className="btn-ghost shrink-0">
              <Settings2 className="w-3 h-3" /> {t("管理适配器", "Manage adapters")}
            </Link>
          </div>
        </Section>

        <div className="h-8" />
      </div>
    </div>
  );
}

// ============ 子组件 ============

function Section({
  icon: Icon,
  title,
  desc,
  code,
  children,
}: {
  icon: LucideIcon;
  title: string;
  desc: string;
  code: string;
  children: React.ReactNode;
}) {
  return (
    <motion.section
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className="border border-phosphor-400/15 bg-obsidian-800/40 backdrop-blur-sm"
    >
      <header className="px-4 py-3 border-b border-phosphor-400/10 flex items-center gap-3">
        <div className="w-7 h-7 flex items-center justify-center border border-phosphor-400/30 bg-phosphor-400/5">
          <Icon className="w-3.5 h-3.5 text-phosphor-400" strokeWidth={1.5} />
        </div>
        <div className="flex-1">
          <h2 className="text-[13px] font-semibold text-ink">{title}</h2>
          <p className="text-[10px] text-ink-faint">{desc}</p>
        </div>
        <span className="text-[9px] data-mono text-ink-faint border border-white/5 px-1.5 py-0.5">
          {code}
        </span>
      </header>
      <div className="px-4 py-3 space-y-3">{children}</div>
    </motion.section>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-[11px] text-ink-muted mb-1.5">{label}</label>
      {children}
    </div>
  );
}

function Toggle({
  label,
  desc,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  desc?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center justify-between py-1">
      <div>
        <div className="text-[12px] text-ink">{label}</div>
        {desc && <div className="text-[10px] text-ink-faint mt-0.5">{desc}</div>}
      </div>
      <button
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          "relative w-9 h-5 rounded-full transition-colors",
          disabled && "opacity-40 cursor-not-allowed",
          checked ? "bg-phosphor-400/80" : "bg-white/10",
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-obsidian-900 transition-transform",
            checked && "translate-x-4",
          )}
        />
      </button>
    </div>
  );
}
