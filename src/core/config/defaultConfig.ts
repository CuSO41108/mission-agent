// 应用配置类型与默认值
// 对应 userData/config.yaml 的结构
// 零 electron 依赖，纯类型 + 常量

import type {
  BudgetExceedAction,
  BudgetPolicy,
  ModelPricing,
  ModelRateLimits,
  ModelTier,
} from "../../shared/types/runtime";

export type { BudgetExceedAction, BudgetPolicy, ModelPricing, ModelRateLimits, ModelTier };

/**
 * OpenAI 兼容模型 API 配置。字段名保留 deepseek 以兼容已有 config.yaml。
 * OpenAI 兼容协议，通过 openai npm 包或直接 fetch 调用
 */
export interface DeepSeekConfig {
  /** API key，形如 sk-xxx */
  apiKey: string;
  /** API base URL，默认官方地址 */
  baseUrl: string;
  /** 模型名，默认 deepseek-chat */
  model: string;
  /** 仅供设置页显示；真实 key 永远不返回渲染进程。 */
  apiKeyConfigured?: boolean;
}

export type ModelProvider = "openai_compatible" | "deepseek" | "dashscope";
export type ModelCapability = "text" | "image" | "structured_output" | "reasoning";

/** 可被工作流节点复用的命名模型配置。密钥只在主进程内存中存在。 */
export interface ModelProfile {
  id: string;
  name: string;
  provider: ModelProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  capabilities: ModelCapability[];
  apiKeyConfigured?: boolean;
  /** Phase 2 路由层级：快速 / 均衡 / 推理 */
  tier?: ModelTier;
  /** 上下文窗口大小（tokens） */
  contextWindow?: number;
  /** 每百万 token 计价（USD） */
  pricing?: ModelPricing;
  /** 速率与并发上限 */
  limits?: ModelRateLimits;
  /** 熔断或限流时的有序降级 profile ID 列表 */
  fallbackProfileIds?: string[];
}

export interface ModelsConfig {
  defaultPlannerProfileId: string;
  profiles: ModelProfile[];
}

/**
 * Agent 心跳调度配置
 */
export interface AgentConfig {
  /** 心跳间隔（分钟），默认 60，允许在设置页调整 */
  heartbeatIntervalMin: number;
  /** 全局开关，关闭后所有心跳停止 */
  enabled: boolean;
  /** 同时允许的本地 Agent Run 数；模型调用还会受同一上限保护。 */
  maxConcurrentRuns: number;
}

/**
 * 系统配置
 */
export interface SystemConfig {
  /** 开机自启（默认关闭） */
  autoLaunch: boolean;
  /** 托盘图标（默认开启） */
  trayIcon: boolean;
  /** 全局快捷键 */
  globalShortcut: string;
}

/**
 * 文件存储配置
 */
export interface StorageConfig {
  /** 仓库目录，归档模式文件存放处 */
  vaultDir: string;
}

/**
 * 完整应用配置
 */
export interface AppConfig {
  deepseek: DeepSeekConfig;
  models: ModelsConfig;
  agent: AgentConfig;
  system: SystemConfig;
  storage: StorageConfig;
  budget?: BudgetPolicy;
}

export const DEFAULT_BUDGET_POLICY: BudgetPolicy = {
  dailyUsdCap: 5,
  perRunUsdCap: 0.5,
  perRunTokenCap: 120_000,
  onExceed: "downgrade_fast",
};

const VALID_BUDGET_ACTIONS = new Set<BudgetExceedAction>([
  "downgrade_fast",
  "pause_hitl",
  "abort",
]);

export function normalizeBudgetPolicy(
  policy?: Partial<BudgetPolicy> | null,
  fallback: BudgetPolicy = DEFAULT_BUDGET_POLICY,
): BudgetPolicy {
  const dailyUsdCap =
    typeof policy?.dailyUsdCap === "number" && Number.isFinite(policy.dailyUsdCap) && policy.dailyUsdCap >= 0
      ? policy.dailyUsdCap
      : fallback.dailyUsdCap;
  const perRunUsdCap =
    typeof policy?.perRunUsdCap === "number" && Number.isFinite(policy.perRunUsdCap) && policy.perRunUsdCap >= 0
      ? policy.perRunUsdCap
      : fallback.perRunUsdCap;
  const perRunTokenCap =
    typeof policy?.perRunTokenCap === "number" && Number.isFinite(policy.perRunTokenCap) && policy.perRunTokenCap >= 1000
      ? Math.round(policy.perRunTokenCap)
      : fallback.perRunTokenCap;
  const onExceed =
    policy?.onExceed && VALID_BUDGET_ACTIONS.has(policy.onExceed)
      ? policy.onExceed
      : fallback.onExceed;
  return { dailyUsdCap, perRunUsdCap, perRunTokenCap, onExceed };
}

/** 心跳默认每 60 分钟运行，允许用户在 5 分钟到 24 小时之间调整。 */
export const DEFAULT_HEARTBEAT_INTERVAL_MINUTES = 60;
export const MIN_HEARTBEAT_INTERVAL_MINUTES = 5;
export const MAX_HEARTBEAT_INTERVAL_MINUTES = 24 * 60;
export const DEFAULT_MAX_CONCURRENT_AGENT_RUNS = 2;
export const MIN_MAX_CONCURRENT_AGENT_RUNS = 1;
export const MAX_MAX_CONCURRENT_AGENT_RUNS = 4;

export function normalizeHeartbeatIntervalMin(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_HEARTBEAT_INTERVAL_MINUTES;
  return Math.max(
    MIN_HEARTBEAT_INTERVAL_MINUTES,
    Math.min(MAX_HEARTBEAT_INTERVAL_MINUTES, Math.round(value)),
  );
}

export function normalizeMaxConcurrentAgentRuns(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_CONCURRENT_AGENT_RUNS;
  return Math.max(
    MIN_MAX_CONCURRENT_AGENT_RUNS,
    Math.min(MAX_MAX_CONCURRENT_AGENT_RUNS, Math.round(value)),
  );
}

/**
 * 默认配置
 * 首次启动时写入 userData/config.yaml
 */
export const DEFAULT_CONFIG: AppConfig = {
  deepseek: {
    apiKey: "",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    apiKeyConfigured: false,
  },
  models: {
    defaultPlannerProfileId: "deepseek-default",
    profiles: [{
      id: "deepseek-default",
      name: "DeepSeek 默认模型",
      provider: "deepseek",
      apiKey: "",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      capabilities: ["text", "structured_output"],
      apiKeyConfigured: false,
      tier: "balanced",
      contextWindow: 64_000,
      pricing: {
        inputPer1MUsd: 0.27,
        outputPer1MUsd: 1.1,
        cachedInputPer1MUsd: 0.07,
      },
      fallbackProfileIds: [],
    }],
  },
  agent: {
    heartbeatIntervalMin: DEFAULT_HEARTBEAT_INTERVAL_MINUTES,
    enabled: true,
    maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_AGENT_RUNS,
  },
  system: {
    autoLaunch: false,
    trayIcon: true,
    // Windows 默认 Ctrl+Alt+Space，macOS 用 Option+Space
    globalShortcut: process.platform === "darwin" ? "Option+Space" : "Ctrl+Alt+Space",
  },
  storage: {
    // 默认仓库目录：用户文档下 MissionVault
    // 用户应该在设置页改成自己的路径
    vaultDir: "",
  },
  budget: { ...DEFAULT_BUDGET_POLICY },
};

/**
 * 深度合并：把 partial 配置 merge 到 base 上
 * - 数组直接替换
 * - 对象递归合并
 * - 基本类型直接覆盖
 *
 * 用途：IPC config:set 接收 partial，merge 到当前 config 后写回
 */
export function mergeConfig(base: AppConfig, partial: Partial<AppConfig>): AppConfig {
  const baseBudget = normalizeBudgetPolicy(base.budget, DEFAULT_BUDGET_POLICY);
  return {
    deepseek: { ...base.deepseek, ...partial.deepseek },
    models: {
      ...base.models,
      ...partial.models,
      profiles: partial.models?.profiles ?? base.models.profiles,
    },
    agent: {
      ...base.agent,
      ...partial.agent,
      heartbeatIntervalMin: normalizeHeartbeatIntervalMin(
        partial.agent?.heartbeatIntervalMin ?? base.agent.heartbeatIntervalMin,
      ),
      maxConcurrentRuns: normalizeMaxConcurrentAgentRuns(
        partial.agent?.maxConcurrentRuns ?? base.agent.maxConcurrentRuns,
      ),
    },
    system: { ...base.system, ...partial.system },
    storage: { ...base.storage, ...partial.storage },
    budget: normalizeBudgetPolicy(partial.budget, baseBudget),
  };
}
