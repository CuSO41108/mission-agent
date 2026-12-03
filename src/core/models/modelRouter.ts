// ModelRouter · 多模型统一路由、熔断器、自动降级、预算闸门与用量账本（Phase 2）
// 零 Electron 依赖，统一供 AgentLoop / Workflow / Copilot / Eval 复用

import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_CONFIG,
  normalizeBudgetPolicy,
  type AppConfig,
  type ModelCapability,
  type ModelProfile,
} from "../config/defaultConfig";
import {
  chat,
  chatStream,
  type ChatMessage,
  type ChatOptions,
  type ChatResult,
} from "../config/deepseekClient";
import {
  acquireModelRateLimit,
  recordRetryAfter,
  withModelRateLimit,
} from "../agent/modelCapacity";
import {
  ApprovalRepository,
  type CreatePendingApprovalInput,
} from "../repositories/approvalRepository";
import {
  UsageLedgerRepository,
  getLocalMidnightMs,
  type ProfileTodayStats,
  type UsageSummaryReport,
} from "../repositories/usageLedgerRepository";
import type {
  ApprovalRequestRecord,
  ApprovalSourceType,
  BudgetExceedAction,
  CircuitBreakerState,
  LlmUsageLedgerRecord,
  ModelPricing,
  ModelProfileHealth,
  ModelRateLimits,
  ModelTier,
  RouterHealthSnapshot,
  StreamEvent,
  TokenUsage,
  UsageRunKind,
} from "../../shared/types";

const BREAKER_FAILURE_WINDOW_MS = 60_000;
const BREAKER_FAILURE_THRESHOLD = 3;
const BREAKER_BASE_COOLDOWN_MS = 30_000;
const BREAKER_MAX_COOLDOWN_MS = 120_000;
const MAX_RETRY_AFTER_MS = 300_000;

export type ModelChatFn = (
  profile: ModelProfile,
  messages: ChatMessage[],
  options?: ChatOptions,
) => Promise<ChatResult>;

export type ModelStreamFn = (
  profile: ModelProfile,
  messages: ChatMessage[],
  options?: ChatOptions,
) => AsyncGenerator<StreamEvent, ChatResult, void>;

export interface RouteRequest {
  profileId?: string | null;
  preferredTier?: ModelTier;
  requiredCapabilities?: ModelCapability[];
  runId?: string | null;
  runKind: UsageRunKind;
  stepId?: string | null;
  folderId?: string | null;
  estimatedInputTokens?: number;
  retryAfterHint?: number;
  iteration?: number;
  /** 用户已通过 HITL 审批放行预算超限时置 true，跳过预算闸门（仍受熔断器与限速约束）。 */
  bypassBudgetGate?: boolean;
}

export interface RoutedChatResult {
  result: ChatResult;
  profileId: string;
  fallbackFromProfileId: string | null;
  costUsd: number;
}

export interface RoutedStreamResult extends ChatResult {
  profileId: string;
  fallbackFromProfileId: string | null;
  costUsd: number;
}

export interface BudgetExceededDetails {
  reason: "daily_usd_cap" | "per_run_usd_cap" | "per_run_token_cap";
  action: BudgetExceedAction;
  currentDailySpendUsd: number;
  dailyUsdCap: number;
  currentRunSpendUsd: number;
  perRunUsdCap: number;
  currentRunTokens: number;
  perRunTokenCap: number;
  approvalId?: string | null;
}

export class BudgetExceededError extends Error {
  readonly code = "BUDGET_EXCEEDED" as const;
  readonly approvalId: string | null;
  readonly details: BudgetExceededDetails;

  constructor(message: string, details: BudgetExceededDetails) {
    super(message);
    this.name = "BudgetExceededError";
    this.approvalId = details.approvalId ?? null;
    this.details = details;
  }
}

export interface UsageLedgerRepositoryLike {
  insert(record: LlmUsageLedgerRecord): void;
  getSpendSince(sinceMs: number, folderId?: string | null): number;
  getRunSpend(runId: string): { costUsd: number; totalTokens: number };
  getTodayProfileStats(todayStartMs: number): Map<string, ProfileTodayStats>;
  getSummary(rangeDays?: number, dailyUsdCap?: number, nowMs?: number): UsageSummaryReport;
}

export interface ModelRouterConfig {
  getConfig: () => AppConfig;
  resolveProfile?: (profileId: string) => ModelProfile | null;
  onBudgetPause?: (info: {
    approval: ApprovalRequestRecord | null;
    request: RouteRequest;
    details: BudgetExceededDetails;
  }) => void | Promise<void>;
  now?: () => number;
  ledgerRepository?: UsageLedgerRepositoryLike;
  createApproval?: (input: CreatePendingApprovalInput) => ApprovalRequestRecord;
  findPendingApproval?: (
    sourceType: ApprovalSourceType,
    runId: string,
    stepId: string,
    iteration?: number,
  ) => ApprovalRequestRecord | null;
  defaultConcurrency?: () => number;
}

interface BreakerRecord {
  state: CircuitBreakerState;
  failureTimestamps: number[];
  consecutiveFailures: number;
  cooldownStep: number;
  cooldownUntil: number | null;
  lastError: string | null;
  probeInFlight: boolean;
}

/**
 * 计算单次 LLM 调用费用（USD）。
 * - `pricing` 或 `usage` 缺省时返回 0。
 * - `cachedTokens` 视为 `promptTokens` 的子集，优先按 `cachedInputPer1MUsd` 计费。
 */
export function calculateCallCostUsd(
  pricing?: ModelPricing | null,
  usage?: Partial<TokenUsage> | null,
): number {
  if (!pricing || !usage) return 0;

  const inputRate = Number(pricing.inputPer1MUsd);
  const outputRate = Number(pricing.outputPer1MUsd);
  if (!Number.isFinite(inputRate) || !Number.isFinite(outputRate)) return 0;

  const promptTokens = Math.max(0, Number(usage.promptTokens ?? 0) || 0);
  const completionTokens = Math.max(0, Number(usage.completionTokens ?? 0) || 0);
  const rawCached = Math.max(0, Number(usage.cachedTokens ?? 0) || 0);
  const cachedTokens = Math.min(promptTokens, rawCached);
  const uncachedPromptTokens = Math.max(0, promptTokens - cachedTokens);

  const cachedRate =
    typeof pricing.cachedInputPer1MUsd === "number" && Number.isFinite(pricing.cachedInputPer1MUsd)
      ? pricing.cachedInputPer1MUsd
      : inputRate;

  const cost =
    (uncachedPromptTokens * inputRate +
      cachedTokens * cachedRate +
      completionTokens * outputRate) /
    1_000_000;

  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

/** 判断模型错误是否为可重试/可熔断的瞬时故障（429 / 5xx / 超时 / 网络错误）。 */
export function isRetryableModelError(error: unknown): boolean {
  if (error instanceof BudgetExceededError) return false;

  const record = error as {
    name?: string;
    message?: string;
    status?: number;
    statusCode?: number;
    code?: string;
  } | null;

  if (record?.name === "AbortError") return false;

  const status = record?.status ?? record?.statusCode;
  if (typeof status === "number") {
    if (status === 429 || (status >= 500 && status <= 599)) return true;
    if (status >= 400 && status < 500) return false;
  }

  const code = typeof record?.code === "string" ? record.code : "";
  if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_)/i.test(code)) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/模型请求已取消|aborted|cancelled/i.test(message)) return false;
  if (/\b(400|401|403|404|422)\b/.test(message)) return false;

  return /超时|timeout|timed out|\b429\b|\b5\d\d\b|rate.?limit|too many requests|fetch failed|network|socket hang up|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(
    message,
  );
}

/** 解析错误或提示中的 Retry-After 毫秒数。 */
export function parseRetryAfterMs(error: unknown, hintMs?: number): number | null {
  const record = error as {
    retryAfterMs?: number;
    retryAfter?: number | string;
    headers?: { get?: (name: string) => string | null } | Record<string, string | undefined>;
    message?: string;
  } | null;

  if (typeof record?.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs) && record.retryAfterMs > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(record.retryAfterMs));
  }

  const parseHeaderValue = (raw: string | number | undefined | null): number | null => {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.round(raw * 1000));
    }
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const asNumber = Number(trimmed);
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.round(asNumber * 1000));
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      const diff = parsedDate - Date.now();
      if (diff > 0) return Math.min(MAX_RETRY_AFTER_MS, diff);
    }
    return null;
  };

  const fromField = parseHeaderValue(record?.retryAfter);
  if (fromField !== null) return fromField;

  if (record?.headers) {
    const headerVal =
      typeof (record.headers as { get?: (k: string) => string | null }).get === "function"
        ? (record.headers as { get: (k: string) => string | null }).get("retry-after")
        : (record.headers as Record<string, string | undefined>)["retry-after"] ??
          (record.headers as Record<string, string | undefined>)["Retry-After"];
    const fromHeader = parseHeaderValue(headerVal);
    if (fromHeader !== null) return fromHeader;
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  const match = /retry[-_\s]?after\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)\s*(ms|s|sec|seconds)?/i.exec(
    message,
  );
  if (match) {
    const amount = Number(match[1]);
    const unit = (match[2] ?? "s").toLowerCase();
    if (Number.isFinite(amount) && amount > 0) {
      const ms = unit === "ms" ? amount : amount * 1000;
      return Math.min(MAX_RETRY_AFTER_MS, Math.round(ms));
    }
  }

  if (typeof hintMs === "number" && Number.isFinite(hintMs) && hintMs > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(hintMs));
  }

  return null;
}

function classifyError(error: unknown): { status: "error" | "timeout"; errorCode: string } {
  const record = error as { status?: number; statusCode?: number; code?: string } | null;
  const message = error instanceof Error ? error.message : String(error ?? "");

  if (/超时|timeout|timed out|ETIMEDOUT/i.test(message) || record?.code === "ETIMEDOUT") {
    return { status: "timeout", errorCode: "TIMEOUT" };
  }

  const status = record?.status ?? record?.statusCode;
  if (typeof status === "number" && status >= 400 && status <= 599) {
    return { status: "error", errorCode: `HTTP_${status}` };
  }

  const httpMatch = /\b(4\d\d|5\d\d)\b/.exec(message);
  if (httpMatch) {
    return { status: "error", errorCode: `HTTP_${httpMatch[1]}` };
  }

  if (typeof record?.code === "string" && record.code.trim()) {
    return { status: "error", errorCode: record.code.trim().toUpperCase() };
  }

  return { status: "error", errorCode: "LLM_ERROR" };
}

function estimateMessagesTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      chars += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text") chars += part.text.length;
        else chars += 400; // coarse image placeholder
      }
    }
  }
  return Math.max(1, Math.ceil(chars / 3));
}

function isProfileConfigured(profile: ModelProfile | null | undefined): profile is ModelProfile {
  if (!profile) return false;
  return Boolean(
    profile.id?.trim() &&
      profile.baseUrl?.trim() &&
      profile.model?.trim() &&
      (profile.apiKey?.trim() || profile.apiKeyConfigured === true),
  );
}

function hasRequiredCapabilities(
  profile: ModelProfile,
  required?: ModelCapability[],
): boolean {
  if (!required || required.length === 0) return true;
  const caps = new Set(profile.capabilities ?? []);
  return required.every((cap) => caps.has(cap));
}

function unitPriceScore(profile: ModelProfile): number | null {
  if (!profile.pricing) return null;
  const input = Number(profile.pricing.inputPer1MUsd);
  const output = Number(profile.pricing.outputPer1MUsd);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return input + output;
}

export class ModelRouter {
  private config: ModelRouterConfig;
  private readonly breakers = new Map<string, BreakerRecord>();
  private ledgerSeq = 0;

  constructor(initialConfig?: Partial<ModelRouterConfig>) {
    this.config = {
      getConfig: () => DEFAULT_CONFIG,
      ...initialConfig,
    };
  }

  configure(config: Partial<ModelRouterConfig>): void {
    this.config = {
      ...this.config,
      ...config,
    };
  }

  private now(): number {
    return this.config.now ? this.config.now() : Date.now();
  }

  private getAppConfig(): AppConfig {
    return this.config.getConfig ? this.config.getConfig() : DEFAULT_CONFIG;
  }

  private getLedger(): UsageLedgerRepositoryLike {
    return this.config.ledgerRepository ?? UsageLedgerRepository;
  }

  private nextLedgerId(nowMs: number): string {
    this.ledgerSeq += 1;
    return `ul-${nowMs}-${this.ledgerSeq}-${Math.random().toString(36).slice(2, 7)}`;
  }

  private getBreaker(profileId: string): BreakerRecord {
    let breaker = this.breakers.get(profileId);
    if (!breaker) {
      breaker = {
        state: "closed",
        failureTimestamps: [],
        consecutiveFailures: 0,
        cooldownStep: 0,
        cooldownUntil: null,
        lastError: null,
        probeInFlight: false,
      };
      this.breakers.set(profileId, breaker);
    }
    return breaker;
  }

  private refreshBreakerState(breaker: BreakerRecord, nowMs: number): CircuitBreakerState {
    if (breaker.state === "open" && breaker.cooldownUntil !== null && nowMs >= breaker.cooldownUntil) {
      breaker.state = "half_open";
      breaker.probeInFlight = false;
    }
    return breaker.state;
  }

  private canAttemptCandidate(profileId: string, nowMs: number): { allowed: boolean; isProbe: boolean } {
    const breaker = this.getBreaker(profileId);
    const state = this.refreshBreakerState(breaker, nowMs);
    if (state === "open") {
      return { allowed: false, isProbe: false };
    }
    if (state === "half_open") {
      if (breaker.probeInFlight) {
        return { allowed: false, isProbe: false };
      }
      breaker.probeInFlight = true;
      return { allowed: true, isProbe: true };
    }
    return { allowed: true, isProbe: false };
  }

  private recordBreakerSuccess(profileId: string): void {
    const breaker = this.getBreaker(profileId);
    breaker.state = "closed";
    breaker.failureTimestamps = [];
    breaker.consecutiveFailures = 0;
    breaker.cooldownStep = 0;
    breaker.cooldownUntil = null;
    breaker.lastError = null;
    breaker.probeInFlight = false;
  }

  private recordBreakerRetryableFailure(profileId: string, nowMs: number, errorMessage: string): void {
    const breaker = this.getBreaker(profileId);
    const state = this.refreshBreakerState(breaker, nowMs);
    breaker.consecutiveFailures += 1;
    breaker.lastError = errorMessage.slice(0, 300);

    if (state === "half_open") {
      breaker.probeInFlight = false;
      breaker.state = "open";
      const cooldownMs = Math.min(
        BREAKER_MAX_COOLDOWN_MS,
        BREAKER_BASE_COOLDOWN_MS * Math.pow(2, breaker.cooldownStep),
      );
      breaker.cooldownStep = Math.min(2, breaker.cooldownStep + 1);
      breaker.cooldownUntil = nowMs + cooldownMs;
      return;
    }

    const cutoff = nowMs - BREAKER_FAILURE_WINDOW_MS;
    breaker.failureTimestamps = breaker.failureTimestamps.filter((ts) => ts >= cutoff);
    breaker.failureTimestamps.push(nowMs);

    if (breaker.failureTimestamps.length >= BREAKER_FAILURE_THRESHOLD) {
      breaker.state = "open";
      const cooldownMs = Math.min(
        BREAKER_MAX_COOLDOWN_MS,
        BREAKER_BASE_COOLDOWN_MS * Math.pow(2, breaker.cooldownStep),
      );
      breaker.cooldownStep = Math.min(2, breaker.cooldownStep + 1);
      breaker.cooldownUntil = nowMs + cooldownMs;
    }
  }

  private releaseProbeIfNeeded(profileId: string, isProbe: boolean): void {
    if (!isProbe) return;
    const breaker = this.breakers.get(profileId);
    if (breaker) {
      breaker.probeInFlight = false;
    }
  }

  resetCircuitBreaker(profileId: string): RouterHealthSnapshot {
    this.breakers.set(profileId, {
      state: "closed",
      failureTimestamps: [],
      consecutiveFailures: 0,
      cooldownStep: 0,
      cooldownUntil: null,
      lastError: null,
      probeInFlight: false,
    });
    return this.getHealthSnapshot();
  }

  resetAllCircuitBreakers(): void {
    this.breakers.clear();
  }

  private resolveProfileById(profileId: string, appConfig: AppConfig): ModelProfile | null {
    if (this.config.resolveProfile) {
      const resolved = this.config.resolveProfile(profileId);
      if (resolved) return resolved;
    }
    return appConfig.models.profiles.find((p) => p.id === profileId) ?? null;
  }

  private getAllResolvedProfiles(appConfig: AppConfig): ModelProfile[] {
    return appConfig.models.profiles
      .map((profile) => this.resolveProfileById(profile.id, appConfig) ?? profile)
      .filter((profile): profile is ModelProfile => Boolean(profile));
  }

  private buildCandidateChain(request: RouteRequest, appConfig: AppConfig): ModelProfile[] {
    const allProfiles = this.getAllResolvedProfiles(appConfig);
    let primary: ModelProfile | null = null;

    if (request.profileId) {
      primary = this.resolveProfileById(request.profileId, appConfig);
    }

    if (!primary && request.preferredTier) {
      primary =
        allProfiles.find(
          (p) =>
            isProfileConfigured(p) &&
            (p.tier ?? "balanced") === request.preferredTier &&
            hasRequiredCapabilities(p, request.requiredCapabilities),
        ) ?? null;
    }

    if (!primary && appConfig.models.defaultPlannerProfileId) {
      primary = this.resolveProfileById(appConfig.models.defaultPlannerProfileId, appConfig);
    }

    if (!primary) {
      primary =
        allProfiles.find(
          (p) =>
            isProfileConfigured(p) &&
            hasRequiredCapabilities(p, request.requiredCapabilities),
        ) ??
        allProfiles[0] ??
        null;
    }

    if (!primary) return [];

    const ordered: ModelProfile[] = [];
    const visited = new Set<string>();
    const queue: ModelProfile[] = [primary];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current.id)) continue;
      visited.add(current.id);

      if (
        isProfileConfigured(current) &&
        hasRequiredCapabilities(current, request.requiredCapabilities)
      ) {
        ordered.push(current);
      }

      for (const fallbackId of current.fallbackProfileIds ?? []) {
        if (!fallbackId || visited.has(fallbackId)) continue;
        const fallbackProfile = this.resolveProfileById(fallbackId, appConfig);
        if (fallbackProfile) {
          queue.push(fallbackProfile);
        }
      }
    }

    return ordered;
  }

  private findHealthyCheaperFastProfile(
    primary: ModelProfile,
    request: RouteRequest,
    appConfig: AppConfig,
    nowMs: number,
  ): ModelProfile | null {
    const primaryPrice = unitPriceScore(primary);
    const primaryTier: ModelTier = primary.tier ?? "balanced";
    const candidates = this.getAllResolvedProfiles(appConfig)
      .filter((profile) => {
        if (profile.id === primary.id) return false;
        if (!isProfileConfigured(profile)) return false;
        if ((profile.tier ?? "balanced") !== "fast") return false;
        if (!hasRequiredCapabilities(profile, request.requiredCapabilities)) return false;
        const breaker = this.getBreaker(profile.id);
        const state = this.refreshBreakerState(breaker, nowMs);
        if (state === "open" || (state === "half_open" && breaker.probeInFlight)) {
          return false;
        }
        const candidatePrice = unitPriceScore(profile);
        if (primaryPrice !== null && candidatePrice !== null) {
          return primaryTier === "fast"
            ? candidatePrice < primaryPrice
            : candidatePrice <= primaryPrice;
        }
        return primaryTier !== "fast";
      })
      .sort((a, b) => (unitPriceScore(a) ?? Number.POSITIVE_INFINITY) - (unitPriceScore(b) ?? Number.POSITIVE_INFINITY));

    return candidates[0] ?? null;
  }

  private writeLedgerEntry(entry: Omit<LlmUsageLedgerRecord, "id" | "createdAt">, nowMs: number): void {
    this.getLedger().insert({
      id: this.nextLedgerId(nowMs),
      createdAt: nowMs,
      ...entry,
    });
  }

  private async evaluateBudgetGate(
    request: RouteRequest,
    candidates: ModelProfile[],
    appConfig: AppConfig,
    estimatedTokens: number,
    nowMs: number,
  ): Promise<{ candidates: ModelProfile[]; downgradedFromProfileId: string | null }> {
    if (request.bypassBudgetGate) {
      return { candidates, downgradedFromProfileId: null };
    }
    const policy = normalizeBudgetPolicy(appConfig.budget, DEFAULT_BUDGET_POLICY);
    const ledger = this.getLedger();
    const todayStartMs = getLocalMidnightMs(nowMs);
    const currentDailySpendUsd = ledger.getSpendSince(todayStartMs);
    const runSpend = request.runId
      ? ledger.getRunSpend(request.runId)
      : { costUsd: 0, totalTokens: 0 };

    let reason: BudgetExceededDetails["reason"] | null = null;
    if (policy.dailyUsdCap > 0 && currentDailySpendUsd >= policy.dailyUsdCap) {
      reason = "daily_usd_cap";
    } else if (
      request.runId &&
      policy.perRunUsdCap > 0 &&
      runSpend.costUsd >= policy.perRunUsdCap
    ) {
      reason = "per_run_usd_cap";
    } else if (
      request.runId &&
      policy.perRunTokenCap > 0 &&
      (runSpend.totalTokens >= policy.perRunTokenCap ||
        runSpend.totalTokens + estimatedTokens > policy.perRunTokenCap)
    ) {
      reason = "per_run_token_cap";
    }

    if (!reason) {
      return { candidates, downgradedFromProfileId: null };
    }

    const primary = candidates[0];
    const details: BudgetExceededDetails = {
      reason,
      action: policy.onExceed,
      currentDailySpendUsd,
      dailyUsdCap: policy.dailyUsdCap,
      currentRunSpendUsd: runSpend.costUsd,
      perRunUsdCap: policy.perRunUsdCap,
      currentRunTokens: runSpend.totalTokens,
      perRunTokenCap: policy.perRunTokenCap,
      approvalId: null,
    };

    if (policy.onExceed === "downgrade_fast") {
      const fastProfile = this.findHealthyCheaperFastProfile(primary, request, appConfig, nowMs);
      if (fastProfile) {
        const reordered = [
          fastProfile,
          ...candidates.filter((candidate) => candidate.id !== fastProfile.id),
        ];
        return {
          candidates: reordered,
          downgradedFromProfileId: primary.id,
        };
      }
      return { candidates, downgradedFromProfileId: null };
    }

    this.writeLedgerEntry(
      {
        runId: request.runId ?? null,
        runKind: request.runKind,
        stepId: request.stepId ?? null,
        folderId: request.folderId ?? null,
        modelProfileId: primary.id,
        modelResolved: primary.model,
        fallbackFromProfileId: null,
        ttftMs: null,
        latencyMs: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
        status: "budget_blocked",
        errorCode: "BUDGET_EXCEEDED",
      },
      nowMs,
    );

    const reasonText =
      reason === "daily_usd_cap"
        ? `今日费用 $${currentDailySpendUsd.toFixed(4)} 已达到每日上限 $${policy.dailyUsdCap.toFixed(2)}`
        : reason === "per_run_usd_cap"
          ? `本次 Run 费用 $${runSpend.costUsd.toFixed(4)} 已达到单次上限 $${policy.perRunUsdCap.toFixed(2)}`
          : `本次 Run Token 用量 ${runSpend.totalTokens} 已达到单次上限 ${policy.perRunTokenCap}`;

    if (policy.onExceed === "pause_hitl") {
      let approval: ApprovalRequestRecord | null = null;
      if (request.runId) {
        const sourceType: ApprovalSourceType =
          request.runKind === "workflow" ? "workflow_run" : "agent_run";
        const stepId = request.stepId ?? "budget-gate";
        const iteration = request.iteration ?? 0;
        const findPending =
          this.config.findPendingApproval ??
          ((s, r, st, it) => ApprovalRepository.findPendingByStep(s, r, st, it));
        const createApproval =
          this.config.createApproval ??
          ((input) => ApprovalRepository.createPending(input));

        approval =
          findPending(sourceType, request.runId, stepId, iteration) ??
          createApproval({
            sourceType,
            runId: request.runId,
            stepId,
            iteration,
            riskTier: "T2",
            reasonCode: "BUDGET_EXCEEDED",
            toolName: "model_router.budget_gate",
            proposedArgsJson: JSON.stringify({
              profileId: primary.id,
              model: primary.model,
              reason,
              currentDailySpendUsd,
              dailyUsdCap: policy.dailyUsdCap,
              currentRunSpendUsd: runSpend.costUsd,
              perRunUsdCap: policy.perRunUsdCap,
              currentRunTokens: runSpend.totalTokens,
              perRunTokenCap: policy.perRunTokenCap,
            }),
            previewText: `预算触发人工审批：${reasonText}`,
            idempotencyKey: `budget:${request.runId}:${stepId}:${iteration}:${reason}`,
          });
      }

      const finalDetails: BudgetExceededDetails = {
        ...details,
        approvalId: approval?.id ?? null,
      };
      if (this.config.onBudgetPause) {
        await this.config.onBudgetPause({ approval, request, details: finalDetails });
      }
      throw new BudgetExceededError(
        `预算超限并暂停等待审批：${reasonText}`,
        finalDetails,
      );
    }

    throw new BudgetExceededError(`预算超限已中止调用：${reasonText}`, details);
  }

  private resolveEffectiveLimits(
    profile: ModelProfile,
    appConfig: AppConfig,
  ): ModelRateLimits | undefined {
    const defaultConcurrency =
      this.config.defaultConcurrency?.() ?? appConfig.agent?.maxConcurrentRuns;
    if (!profile.limits && !defaultConcurrency) return undefined;
    return {
      ...profile.limits,
      maxConcurrency: profile.limits?.maxConcurrency ?? defaultConcurrency,
    };
  }

  /**
   * 路由执行非流式 LLM 调用：预算闸门 -> 熔断器 -> 限速令牌桶 -> 调用 + 账本落库 + 自动降级。
   */
  async routeChat(
    request: RouteRequest,
    messages: ChatMessage[],
    chatOptions: ChatOptions = {},
    chatFn: ModelChatFn = chat,
  ): Promise<RoutedChatResult> {
    const appConfig = this.getAppConfig();
    const initialCandidates = this.buildCandidateChain(request, appConfig);
    if (initialCandidates.length === 0) {
      throw new Error("没有可用的模型配置，请先在设置中配置 API Key 与 Base URL");
    }

    const estimatedTokens = request.estimatedInputTokens ?? estimateMessagesTokens(messages);
    const gate = await this.evaluateBudgetGate(
      request,
      initialCandidates,
      appConfig,
      estimatedTokens,
      this.now(),
    );

    const candidates = gate.candidates;
    let fallbackFromProfileId: string | null = gate.downgradedFromProfileId;
    let lastError: unknown = null;

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      const attemptNow = this.now();
      const breakerCheck = this.canAttemptCandidate(candidate.id, attemptNow);

      if (!breakerCheck.allowed) {
        if (idx === 0) {
          this.writeLedgerEntry(
            {
              runId: request.runId ?? null,
              runKind: request.runKind,
              stepId: request.stepId ?? null,
              folderId: request.folderId ?? null,
              modelProfileId: candidate.id,
              modelResolved: candidate.model,
              fallbackFromProfileId,
              ttftMs: null,
              latencyMs: 0,
              promptTokens: 0,
              completionTokens: 0,
              cachedTokens: 0,
              costUsd: 0,
              status: "circuit_open",
              errorCode: "CIRCUIT_OPEN",
            },
            attemptNow,
          );
        }
        fallbackFromProfileId = fallbackFromProfileId ?? candidate.id;
        continue;
      }

      const rateLimitKey = `model:${candidate.id}`;
      const limits = this.resolveEffectiveLimits(candidate, appConfig);
      const startedAt = this.now();

      try {
        const result = await withModelRateLimit(
          rateLimitKey,
          limits,
          estimatedTokens,
          () => chatFn(candidate, messages, chatOptions),
          chatOptions.signal,
        );
        const finishedAt = this.now();
        const latencyMs =
          typeof result.latencyMs === "number" && Number.isFinite(result.latencyMs)
            ? result.latencyMs
            : Math.max(0, finishedAt - startedAt);
        const costUsd = calculateCallCostUsd(candidate.pricing, result.usage);

        this.recordBreakerSuccess(candidate.id);
        this.writeLedgerEntry(
          {
            runId: request.runId ?? null,
            runKind: request.runKind,
            stepId: request.stepId ?? null,
            folderId: request.folderId ?? null,
            modelProfileId: candidate.id,
            modelResolved: result.model || candidate.model,
            fallbackFromProfileId,
            ttftMs: result.ttftMs ?? null,
            latencyMs,
            promptTokens: result.usage?.promptTokens ?? 0,
            completionTokens: result.usage?.completionTokens ?? 0,
            cachedTokens: result.usage?.cachedTokens ?? 0,
            costUsd,
            status: "ok",
            errorCode: null,
          },
          finishedAt,
        );

        return {
          result,
          profileId: candidate.id,
          fallbackFromProfileId,
          costUsd,
        };
      } catch (err) {
        const failedAt = this.now();
        const latencyMs = Math.max(0, failedAt - startedAt);
        const classified = classifyError(err);
        const retryAfterMs = parseRetryAfterMs(err, request.retryAfterHint);
        if (retryAfterMs !== null) {
          recordRetryAfter(rateLimitKey, retryAfterMs);
        }

        this.writeLedgerEntry(
          {
            runId: request.runId ?? null,
            runKind: request.runKind,
            stepId: request.stepId ?? null,
            folderId: request.folderId ?? null,
            modelProfileId: candidate.id,
            modelResolved: candidate.model,
            fallbackFromProfileId,
            ttftMs: null,
            latencyMs,
            promptTokens: 0,
            completionTokens: 0,
            cachedTokens: 0,
            costUsd: 0,
            status: classified.status,
            errorCode: classified.errorCode,
          },
          failedAt,
        );

        if (isRetryableModelError(err)) {
          this.recordBreakerRetryableFailure(
            candidate.id,
            failedAt,
            err instanceof Error ? err.message : String(err),
          );
          fallbackFromProfileId = fallbackFromProfileId ?? candidate.id;
          lastError = err;
          continue;
        }

        this.releaseProbeIfNeeded(candidate.id, breakerCheck.isProbe);
        throw err;
      }
    }

    if (lastError) throw lastError;
    throw new Error("所有候选模型均处于熔断冷却期，请稍后重试或手动重置熔断器");
  }

  /**
   * 路由执行流式 LLM 调用：支持首 token 前故障自动降级、TTFT 采集与用量账本落库。
   */
  async *routeChatStream(
    request: RouteRequest,
    messages: ChatMessage[],
    chatOptions: ChatOptions = {},
    streamFn: ModelStreamFn = chatStream,
  ): AsyncGenerator<StreamEvent, RoutedStreamResult, void> {
    const appConfig = this.getAppConfig();
    const initialCandidates = this.buildCandidateChain(request, appConfig);
    if (initialCandidates.length === 0) {
      throw new Error("没有可用的模型配置，请先在设置中配置 API Key 与 Base URL");
    }

    const estimatedTokens = request.estimatedInputTokens ?? estimateMessagesTokens(messages);
    const gate = await this.evaluateBudgetGate(
      request,
      initialCandidates,
      appConfig,
      estimatedTokens,
      this.now(),
    );

    const candidates = gate.candidates;
    let fallbackFromProfileId: string | null = gate.downgradedFromProfileId;
    let lastError: unknown = null;

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      const attemptNow = this.now();
      const breakerCheck = this.canAttemptCandidate(candidate.id, attemptNow);

      if (!breakerCheck.allowed) {
        if (idx === 0) {
          this.writeLedgerEntry(
            {
              runId: request.runId ?? null,
              runKind: request.runKind,
              stepId: request.stepId ?? null,
              folderId: request.folderId ?? null,
              modelProfileId: candidate.id,
              modelResolved: candidate.model,
              fallbackFromProfileId,
              ttftMs: null,
              latencyMs: 0,
              promptTokens: 0,
              completionTokens: 0,
              cachedTokens: 0,
              costUsd: 0,
              status: "circuit_open",
              errorCode: "CIRCUIT_OPEN",
            },
            attemptNow,
          );
        }
        fallbackFromProfileId = fallbackFromProfileId ?? candidate.id;
        continue;
      }

      const rateLimitKey = `model:${candidate.id}`;
      const limits = this.resolveEffectiveLimits(candidate, appConfig);
      let releaseSlot: (() => void) | null = null;
      const startedAt = this.now();
      let hasEmittedToken = false;
      let ttftMs: number | null = null;
      let latestUsage: TokenUsage | undefined;
      let doneEvent: Extract<StreamEvent, { type: "done" }> | null = null;
      let accumulatedContent = "";
      let accumulatedReasoning = "";
      let streamCompletedNormally = false;

      try {
        releaseSlot = await acquireModelRateLimit(
          rateLimitKey,
          limits,
          estimatedTokens,
          chatOptions.signal,
        );

        const iterator = streamFn(candidate, messages, chatOptions);
        let returnedResult: ChatResult | undefined;

        while (true) {
          const step = await iterator.next();
          if (step.done) {
            returnedResult = step.value as ChatResult | undefined;
            break;
          }
          const event = step.value as StreamEvent;
          if (
            !hasEmittedToken &&
            (event.type === "token_delta" ||
              event.type === "reasoning_delta" ||
              event.type === "tool_call_delta")
          ) {
            hasEmittedToken = true;
            ttftMs = Math.max(0, this.now() - startedAt);
          }
          if (event.type === "token_delta") {
            accumulatedContent += event.delta;
          } else if (event.type === "reasoning_delta") {
            accumulatedReasoning += event.delta;
          } else if (event.type === "usage") {
            latestUsage = event.usage;
          } else if (event.type === "done") {
            doneEvent = event;
            latestUsage = event.usage ?? latestUsage;
            if (typeof event.ttftMs === "number") {
              ttftMs = event.ttftMs;
            }
          }
          yield event;
        }

        const finishedAt = this.now();
        const finalUsage = returnedResult?.usage ?? doneEvent?.usage ?? latestUsage;
        const resolvedModel = returnedResult?.model ?? doneEvent?.model ?? candidate.model;
        const resolvedTtftMs = returnedResult?.ttftMs ?? doneEvent?.ttftMs ?? ttftMs;
        const resolvedLatencyMs =
          returnedResult?.latencyMs ??
          doneEvent?.latencyMs ??
          Math.max(0, finishedAt - startedAt);
        const costUsd = calculateCallCostUsd(candidate.pricing, finalUsage);

        this.recordBreakerSuccess(candidate.id);
        this.writeLedgerEntry(
          {
            runId: request.runId ?? null,
            runKind: request.runKind,
            stepId: request.stepId ?? null,
            folderId: request.folderId ?? null,
            modelProfileId: candidate.id,
            modelResolved: resolvedModel,
            fallbackFromProfileId,
            ttftMs: resolvedTtftMs ?? null,
            latencyMs: resolvedLatencyMs,
            promptTokens: finalUsage?.promptTokens ?? 0,
            completionTokens: finalUsage?.completionTokens ?? 0,
            cachedTokens: finalUsage?.cachedTokens ?? 0,
            costUsd,
            status: "ok",
            errorCode: null,
          },
          finishedAt,
        );

        streamCompletedNormally = true;
        const finalResult: RoutedStreamResult = {
          content: returnedResult?.content ?? doneEvent?.content ?? accumulatedContent,
          model: resolvedModel,
          usage: finalUsage,
          ...(returnedResult?.reasoningContent ?? doneEvent?.reasoningContent ?? accumulatedReasoning
            ? {
                reasoningContent:
                  returnedResult?.reasoningContent ??
                  doneEvent?.reasoningContent ??
                  accumulatedReasoning,
              }
            : {}),
          toolCalls: returnedResult?.toolCalls ?? doneEvent?.toolCalls,
          finishReason: returnedResult?.finishReason ?? doneEvent?.finishReason ?? "stop",
          ttftMs: resolvedTtftMs ?? undefined,
          latencyMs: resolvedLatencyMs,
          profileId: candidate.id,
          fallbackFromProfileId,
          costUsd,
        };
        return finalResult;
      } catch (err) {
        const failedAt = this.now();
        const latencyMs = Math.max(0, failedAt - startedAt);
        const classified = classifyError(err);
        const retryAfterMs = parseRetryAfterMs(err, request.retryAfterHint);
        if (retryAfterMs !== null) {
          recordRetryAfter(rateLimitKey, retryAfterMs);
        }

        this.writeLedgerEntry(
          {
            runId: request.runId ?? null,
            runKind: request.runKind,
            stepId: request.stepId ?? null,
            folderId: request.folderId ?? null,
            modelProfileId: candidate.id,
            modelResolved: candidate.model,
            fallbackFromProfileId,
            ttftMs,
            latencyMs,
            promptTokens: latestUsage?.promptTokens ?? 0,
            completionTokens: latestUsage?.completionTokens ?? 0,
            cachedTokens: latestUsage?.cachedTokens ?? 0,
            costUsd: 0,
            status: classified.status,
            errorCode: classified.errorCode,
          },
          failedAt,
        );

        if (isRetryableModelError(err)) {
          this.recordBreakerRetryableFailure(
            candidate.id,
            failedAt,
            err instanceof Error ? err.message : String(err),
          );
          if (!hasEmittedToken) {
            fallbackFromProfileId = fallbackFromProfileId ?? candidate.id;
            lastError = err;
            continue;
          }
          throw err;
        }

        this.releaseProbeIfNeeded(candidate.id, breakerCheck.isProbe);
        throw err;
      } finally {
        if (!streamCompletedNormally) {
          // 若消费者提前 break/return 退出生成器，释放 half-open probe 避免卡死
          const breaker = this.breakers.get(candidate.id);
          if (breaker && breakerCheck.isProbe && breaker.state === "half_open") {
            breaker.probeInFlight = false;
          }
        }
        releaseSlot?.();
      }
    }

    if (lastError) throw lastError;
    throw new Error("所有候选模型均处于熔断冷却期，请稍后重试或手动重置熔断器");
  }

  getHealthSnapshot(): RouterHealthSnapshot {
    const appConfig = this.getAppConfig();
    const policy = normalizeBudgetPolicy(appConfig.budget, DEFAULT_BUDGET_POLICY);
    const nowMs = this.now();
    const todayStartMs = getLocalMidnightMs(nowMs);
    const ledger = this.getLedger();
    const dailySpendUsd = ledger.getSpendSince(todayStartMs);
    const todayStats = ledger.getTodayProfileStats(todayStartMs);

    const profiles: ModelProfileHealth[] = appConfig.models.profiles.map((profile) => {
      const breaker = this.getBreaker(profile.id);
      const state = this.refreshBreakerState(breaker, nowMs);
      const stats = todayStats.get(profile.id);
      return {
        profileId: profile.id,
        name: profile.name,
        tier: profile.tier ?? "balanced",
        state,
        consecutiveFailures: breaker.consecutiveFailures,
        cooldownUntil: state === "open" ? breaker.cooldownUntil : null,
        lastError: breaker.lastError,
        callsToday: stats?.callsToday ?? 0,
        costTodayUsd: stats?.costTodayUsd ?? 0,
      };
    });

    return {
      profiles,
      dailySpendUsd,
      dailyUsdCap: policy.dailyUsdCap,
      updatedAt: nowMs,
    };
  }

  getUsageSummary(rangeDays = 7): UsageSummaryReport {
    const appConfig = this.getAppConfig();
    const policy = normalizeBudgetPolicy(appConfig.budget, DEFAULT_BUDGET_POLICY);
    return this.getLedger().getSummary(rangeDays, policy.dailyUsdCap, this.now());
  }
}

export const modelRouter = new ModelRouter();
