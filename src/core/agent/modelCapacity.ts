/**
 * 同一 Electron 主进程内的模型并发闸门与 RPM/TPM 令牌桶限速器。
 *
 * Agent Run、Workflow 与 Copilot 都必须经过这里，避免多条调用路径各自认为自己
 * 没有超过模型/Key 的并发与速率额度。它不保存 API Key，也不会向日志输出 Key。
 */
import type { ModelRateLimits } from "../../shared/types/runtime";

interface WaitingRequest {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface CapacityState {
  active: number;
  waiting: WaitingRequest[];
}

interface TokenBucketState {
  rpmCapacity: number | null;
  rpmTokens: number;
  rpmLastRefillAt: number;
  tpmCapacity: number | null;
  tpmTokens: number;
  tpmLastRefillAt: number;
  retryAfterUntil: number;
}

export interface RateLimitClock {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const MS_PER_MINUTE = 60_000;
const capacities = new Map<string, CapacityState>();
const rateBuckets = new Map<string, TokenBucketState>();

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("模型请求已取消"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("模型请求已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

let rateLimitClock: RateLimitClock = {
  now: () => Date.now(),
  sleep: defaultSleep,
};

function normalizeLimit(limit: number): number {
  return Math.max(1, Math.min(16, Math.round(limit) || 1));
}

function normalizePositiveRate(value?: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value;
}

function stateFor(key: string): CapacityState {
  const existing = capacities.get(key);
  if (existing) return existing;
  const state: CapacityState = { active: 0, waiting: [] };
  capacities.set(key, state);
  return state;
}

function bucketFor(key: string, nowMs: number): TokenBucketState {
  const existing = rateBuckets.get(key);
  if (existing) return existing;
  const created: TokenBucketState = {
    rpmCapacity: null,
    rpmTokens: 0,
    rpmLastRefillAt: nowMs,
    tpmCapacity: null,
    tpmTokens: 0,
    tpmLastRefillAt: nowMs,
    retryAfterUntil: 0,
  };
  rateBuckets.set(key, created);
  return created;
}

function refillBucket(
  bucket: TokenBucketState,
  rpm: number | null,
  tpm: number | null,
  nowMs: number,
): void {
  if (rpm !== null) {
    if (bucket.rpmCapacity === null) {
      bucket.rpmCapacity = rpm;
      bucket.rpmTokens = rpm;
      bucket.rpmLastRefillAt = nowMs;
    } else {
      const elapsed = Math.max(0, nowMs - bucket.rpmLastRefillAt);
      const refilled = bucket.rpmTokens + (elapsed * bucket.rpmCapacity) / MS_PER_MINUTE;
      bucket.rpmCapacity = rpm;
      bucket.rpmTokens = Math.min(rpm, refilled);
      bucket.rpmLastRefillAt = nowMs;
    }
  } else {
    bucket.rpmCapacity = null;
  }

  if (tpm !== null) {
    if (bucket.tpmCapacity === null) {
      bucket.tpmCapacity = tpm;
      bucket.tpmTokens = tpm;
      bucket.tpmLastRefillAt = nowMs;
    } else {
      const elapsed = Math.max(0, nowMs - bucket.tpmLastRefillAt);
      const refilled = bucket.tpmTokens + (elapsed * bucket.tpmCapacity) / MS_PER_MINUTE;
      bucket.tpmCapacity = tpm;
      bucket.tpmTokens = Math.min(tpm, refilled);
      bucket.tpmLastRefillAt = nowMs;
    }
  } else {
    bucket.tpmCapacity = null;
  }
}

function removeWaiting(state: CapacityState, request: WaitingRequest): void {
  const index = state.waiting.indexOf(request);
  if (index >= 0) state.waiting.splice(index, 1);
}

function releaseSlot(key: string, limit: number): void {
  const state = stateFor(key);
  state.active = Math.max(0, state.active - 1);
  const next = state.waiting.shift();
  if (!next) return;
  if (next.signal?.aborted) {
    next.reject(new Error("模型请求已取消"));
    releaseSlot(key, limit);
    return;
  }
  state.active += 1;
  if (next.onAbort) next.signal?.removeEventListener("abort", next.onAbort);
  next.resolve(() => releaseSlot(key, limit));
}

/** 获取一个模型调用槽位；调用方必须执行返回的 release。 */
export function acquireModelSlot(
  key: string,
  limit: number,
  signal?: AbortSignal,
): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(new Error("模型请求已取消"));
  const state = stateFor(key);
  if (state.active < normalizeLimit(limit)) {
    state.active += 1;
    return Promise.resolve(() => releaseSlot(key, limit));
  }
  return new Promise<() => void>((resolve, reject) => {
    const request: WaitingRequest = { resolve, reject, signal };
    if (signal) {
      request.onAbort = () => {
        removeWaiting(state, request);
        reject(new Error("模型请求已取消"));
      };
      signal.addEventListener("abort", request.onAbort, { once: true });
    }
    state.waiting.push(request);
  });
}

export async function withModelCapacity<T>(
  key: string,
  limit: number,
  execute: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const release = await acquireModelSlot(key, limit, signal);
  try {
    return await execute();
  } finally {
    release();
  }
}

/**
 * 记录上游返回的 Retry-After 退避窗口；在窗口期内，同一 key 的后续调用将自动等待。
 */
export function recordRetryAfter(key: string, retryAfterMs: number): void {
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return;
  const nowMs = rateLimitClock.now();
  const bucket = bucketFor(key, nowMs);
  bucket.retryAfterUntil = Math.max(bucket.retryAfterUntil, nowMs + Math.round(retryAfterMs));
}

/** 返回指定 key 当前剩余的 Retry-After 退避毫秒数（无退避则返回 0）。 */
export function getRetryAfterRemainingMs(key: string): number {
  const bucket = rateBuckets.get(key);
  if (!bucket) return 0;
  return Math.max(0, bucket.retryAfterUntil - rateLimitClock.now());
}

async function waitForRateTokens(
  key: string,
  limits: ModelRateLimits | undefined,
  estimatedTokens: number,
  signal?: AbortSignal,
): Promise<void> {
  const rpm = normalizePositiveRate(limits?.rpm);
  const tpm = normalizePositiveRate(limits?.tpm);

  while (true) {
    if (signal?.aborted) {
      throw new Error("模型请求已取消");
    }

    const nowMs = rateLimitClock.now();
    const bucket = bucketFor(key, nowMs);
    refillBucket(bucket, rpm, tpm, nowMs);

    const retryWaitMs = Math.max(0, bucket.retryAfterUntil - nowMs);

    let rpmWaitMs = 0;
    if (rpm !== null && bucket.rpmTokens < 1) {
      rpmWaitMs = Math.ceil(((1 - bucket.rpmTokens) * MS_PER_MINUTE) / rpm);
    }

    let tpmWaitMs = 0;
    const tokenCost =
      tpm !== null
        ? Math.max(1, Math.min(tpm, Math.round(Number.isFinite(estimatedTokens) ? estimatedTokens : 1) || 1))
        : 0;
    if (tpm !== null && bucket.tpmTokens < tokenCost) {
      tpmWaitMs = Math.ceil(((tokenCost - bucket.tpmTokens) * MS_PER_MINUTE) / tpm);
    }

    const waitMs = Math.max(retryWaitMs, rpmWaitMs, tpmWaitMs);
    if (waitMs <= 0) {
      if (rpm !== null) bucket.rpmTokens = Math.max(0, bucket.rpmTokens - 1);
      if (tpm !== null) bucket.tpmTokens = Math.max(0, bucket.tpmTokens - tokenCost);
      return;
    }

    await rateLimitClock.sleep(waitMs, signal);
  }
}

/**
 * 获取模型限速 + 并发槽位（适用于流式生成器等跨 yield 周期的场景）。
 * 调用方必须在 finally 中执行返回的 release。
 */
export async function acquireModelRateLimit(
  key: string,
  limits: ModelRateLimits | undefined,
  estimatedTokens: number,
  signal?: AbortSignal,
): Promise<() => void> {
  await waitForRateTokens(key, limits, estimatedTokens, signal);
  const maxConcurrency = normalizePositiveRate(limits?.maxConcurrency);
  if (maxConcurrency !== null) {
    return acquireModelSlot(key, maxConcurrency, signal);
  }
  return () => {};
}

/**
 * 轻量级 RPM / TPM 令牌桶 + 并发限制 + Retry-After 退避执行包装器。
 */
export async function withModelRateLimit<T>(
  key: string,
  limits: ModelRateLimits | undefined,
  estimatedTokens: number,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const release = await acquireModelRateLimit(key, limits, estimatedTokens, signal);
  try {
    return await task();
  } finally {
    release();
  }
}

/** 用于测试注入确定性时钟；产品代码不应调用。 */
export function setModelRateLimitClockForTests(clock?: Partial<RateLimitClock>): void {
  rateLimitClock = {
    now: clock?.now ?? (() => Date.now()),
    sleep: clock?.sleep ?? defaultSleep,
  };
}

/** 用于测试隔离；产品代码不应调用。 */
export function resetModelCapacityForTests(): void {
  capacities.clear();
  rateBuckets.clear();
  rateLimitClock = {
    now: () => Date.now(),
    sleep: defaultSleep,
  };
}
