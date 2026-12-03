// LLM 用量与费用账本仓储（Schema v10）
// 负责 llm_usage_ledger 表的持久化写入与多维度统计分析（零 Electron 依赖）

import { getDb } from "../db/client";
import { DEFAULT_BUDGET_POLICY } from "../config/defaultConfig";
import type {
  LlmUsageLedgerRecord,
  UsageLedgerStatus,
  UsageProfileBreakdown,
  UsageRunKind,
  UsageSummary,
} from "../../shared/types";
import { toNumberOrNull, type DbRow } from "./base";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

type UsageLedgerRow = DbRow & {
  id: string;
  run_id: string | null;
  run_kind: UsageRunKind;
  step_id: string | null;
  folder_id: string | null;
  model_profile_id: string;
  model_resolved: string;
  fallback_from_profile_id: string | null;
  ttft_ms: number | null;
  latency_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  cost_usd: number;
  status: UsageLedgerStatus;
  error_code: string | null;
  created_at: number;
};

/** 兼容 Frozen `UsageSummary` 契约，并补充范围费用与输入/输出 token 明细。 */
export interface UsageSummaryReport extends UsageSummary {
  rangeSpendUsd: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  rangeDays: number;
}

export interface ProfileTodayStats {
  callsToday: number;
  costTodayUsd: number;
}

/** 获取指定时间戳所在本地时区的当天零点毫秒时间戳。 */
export function getLocalMidnightMs(nowMs: number = Date.now()): number {
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function mapUsageLedgerRow(row: UsageLedgerRow): LlmUsageLedgerRecord {
  return {
    id: String(row.id),
    runId: row.run_id !== null && row.run_id !== undefined ? String(row.run_id) : null,
    runKind: row.run_kind,
    stepId: row.step_id !== null && row.step_id !== undefined ? String(row.step_id) : null,
    folderId: row.folder_id !== null && row.folder_id !== undefined ? String(row.folder_id) : null,
    modelProfileId: String(row.model_profile_id),
    modelResolved: String(row.model_resolved),
    fallbackFromProfileId:
      row.fallback_from_profile_id !== null && row.fallback_from_profile_id !== undefined
        ? String(row.fallback_from_profile_id)
        : null,
    ttftMs: toNumberOrNull(row.ttft_ms),
    latencyMs: Number(row.latency_ms ?? 0),
    promptTokens: Number(row.prompt_tokens ?? 0),
    completionTokens: Number(row.completion_tokens ?? 0),
    cachedTokens: Number(row.cached_tokens ?? 0),
    costUsd: Number(row.cost_usd ?? 0),
    status: row.status,
    errorCode:
      row.error_code !== null && row.error_code !== undefined ? String(row.error_code) : null,
    createdAt: Number(row.created_at),
  };
}

function computeAvg(values: number[]): number | null {
  if (values.length === 0) return null;
  const total = values.reduce((acc, v) => acc + v, 0);
  return Math.round(total / values.length);
}

function computeP95(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[index];
}

function isExecutedStatus(status: UsageLedgerStatus): boolean {
  return status === "ok" || status === "error" || status === "timeout";
}

export const UsageLedgerRepository = {
  insert(record: LlmUsageLedgerRecord): void {
    getDb()
      .prepare(`
        INSERT INTO llm_usage_ledger (
          id, run_id, run_kind, step_id, folder_id,
          model_profile_id, model_resolved, fallback_from_profile_id,
          ttft_ms, latency_ms, prompt_tokens, completion_tokens, cached_tokens,
          cost_usd, status, error_code, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
      `)
      .run(
        record.id,
        record.runId ?? null,
        record.runKind,
        record.stepId ?? null,
        record.folderId ?? null,
        record.modelProfileId,
        record.modelResolved,
        record.fallbackFromProfileId ?? null,
        record.ttftMs ?? null,
        Math.max(0, Math.round(record.latencyMs || 0)),
        Math.max(0, Math.round(record.promptTokens || 0)),
        Math.max(0, Math.round(record.completionTokens || 0)),
        Math.max(0, Math.round(record.cachedTokens || 0)),
        Number.isFinite(record.costUsd) && record.costUsd > 0 ? record.costUsd : 0,
        record.status,
        record.errorCode ?? null,
        record.createdAt,
      );
  },

  listByRun(runId: string): LlmUsageLedgerRecord[] {
    const rows = getDb()
      .prepare(`
        SELECT * FROM llm_usage_ledger
        WHERE run_id = ?
        ORDER BY created_at ASC, id ASC;
      `)
      .all(runId) as UsageLedgerRow[];
    return rows.map(mapUsageLedgerRow);
  },

  listRecent(limit = 50): LlmUsageLedgerRecord[] {
    const normalizedLimit = Math.max(1, Math.min(1000, Math.round(limit) || 50));
    const rows = getDb()
      .prepare(`
        SELECT * FROM llm_usage_ledger
        ORDER BY created_at DESC, id DESC
        LIMIT ?;
      `)
      .all(normalizedLimit) as UsageLedgerRow[];
    return rows.map(mapUsageLedgerRow);
  },

  getSpendSince(sinceMs: number, folderId?: string | null): number {
    const db = getDb();
    if (folderId !== undefined && folderId !== null && folderId !== "") {
      const row = db
        .prepare(`
          SELECT COALESCE(SUM(cost_usd), 0) AS total
          FROM llm_usage_ledger
          WHERE created_at >= ? AND folder_id = ?;
        `)
        .get(sinceMs, folderId) as { total?: number } | undefined;
      return Number(row?.total ?? 0);
    }

    const row = db
      .prepare(`
        SELECT COALESCE(SUM(cost_usd), 0) AS total
        FROM llm_usage_ledger
        WHERE created_at >= ?;
      `)
      .get(sinceMs) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  },

  getRunSpend(runId: string): { costUsd: number; totalTokens: number } {
    const row = getDb()
      .prepare(`
        SELECT
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens
        FROM llm_usage_ledger
        WHERE run_id = ?;
      `)
      .get(runId) as { cost_usd?: number; total_tokens?: number } | undefined;
    return {
      costUsd: Number(row?.cost_usd ?? 0),
      totalTokens: Number(row?.total_tokens ?? 0),
    };
  },

  getTodayProfileStats(todayStartMs: number): Map<string, ProfileTodayStats> {
    const rows = getDb()
      .prepare(`
        SELECT
          model_profile_id,
          SUM(CASE WHEN status IN ('ok', 'error', 'timeout') THEN 1 ELSE 0 END) AS calls_today,
          COALESCE(SUM(cost_usd), 0) AS cost_today_usd
        FROM llm_usage_ledger
        WHERE created_at >= ?
        GROUP BY model_profile_id;
      `)
      .all(todayStartMs) as Array<{
      model_profile_id: string;
      calls_today: number;
      cost_today_usd: number;
    }>;

    const result = new Map<string, ProfileTodayStats>();
    for (const row of rows) {
      result.set(String(row.model_profile_id), {
        callsToday: Number(row.calls_today ?? 0),
        costTodayUsd: Number(row.cost_today_usd ?? 0),
      });
    }
    return result;
  },

  getSummary(
    rangeDays = 7,
    dailyUsdCap = DEFAULT_BUDGET_POLICY.dailyUsdCap,
    nowMs: number = Date.now(),
  ): UsageSummaryReport {
    const normalizedRangeDays =
      typeof rangeDays === "number" && Number.isFinite(rangeDays) && rangeDays > 0
        ? rangeDays
        : 7;
    const todayStartMs = getLocalMidnightMs(nowMs);
    const rangeSinceMs = nowMs - normalizedRangeDays * MS_PER_DAY;
    const sevenDaySinceMs = nowMs - 7 * MS_PER_DAY;

    const todaySpendUsd = this.getSpendSince(todayStartMs);
    const sevenDaySpendUsd = this.getSpendSince(sevenDaySinceMs);

    const rows = getDb()
      .prepare(`
        SELECT * FROM llm_usage_ledger
        WHERE created_at >= ? AND created_at <= ?
        ORDER BY created_at ASC, id ASC;
      `)
      .all(rangeSinceMs, nowMs) as UsageLedgerRow[];
    const records = rows.map(mapUsageLedgerRow);

    let rangeSpendUsd = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let fallbackCount = 0;
    let errorCount = 0;
    const allTtfts: number[] = [];
    const allLatencies: number[] = [];

    const profileBuckets = new Map<
      string,
      {
        modelProfileId: string;
        modelResolved: string;
        calls: number;
        errorCount: number;
        fallbackCount: number;
        promptTokens: number;
        completionTokens: number;
        cachedTokens: number;
        costUsd: number;
        ttfts: number[];
        latencies: number[];
      }
    >();

    for (const rec of records) {
      rangeSpendUsd += rec.costUsd;
      promptTokens += rec.promptTokens;
      completionTokens += rec.completionTokens;
      cachedTokens += rec.cachedTokens;

      const isFallback = Boolean(rec.fallbackFromProfileId);
      const isError = rec.status !== "ok";
      if (isFallback) fallbackCount += 1;
      if (isError) errorCount += 1;

      if (rec.ttftMs !== null && rec.ttftMs >= 0) {
        allTtfts.push(rec.ttftMs);
      }
      if (isExecutedStatus(rec.status)) {
        allLatencies.push(rec.latencyMs);
      }

      let bucket = profileBuckets.get(rec.modelProfileId);
      if (!bucket) {
        bucket = {
          modelProfileId: rec.modelProfileId,
          modelResolved: rec.modelResolved,
          calls: 0,
          errorCount: 0,
          fallbackCount: 0,
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          costUsd: 0,
          ttfts: [],
          latencies: [],
        };
        profileBuckets.set(rec.modelProfileId, bucket);
      }
      bucket.modelResolved = rec.modelResolved;
      bucket.calls += 1;
      if (isError) bucket.errorCount += 1;
      if (isFallback) bucket.fallbackCount += 1;
      bucket.promptTokens += rec.promptTokens;
      bucket.completionTokens += rec.completionTokens;
      bucket.cachedTokens += rec.cachedTokens;
      bucket.costUsd += rec.costUsd;
      if (rec.ttftMs !== null && rec.ttftMs >= 0) {
        bucket.ttfts.push(rec.ttftMs);
      }
      if (isExecutedStatus(rec.status)) {
        bucket.latencies.push(rec.latencyMs);
      }
    }

    const perProfile: UsageProfileBreakdown[] = Array.from(profileBuckets.values())
      .map((bucket) => ({
        modelProfileId: bucket.modelProfileId,
        modelResolved: bucket.modelResolved,
        calls: bucket.calls,
        errorCount: bucket.errorCount,
        fallbackCount: bucket.fallbackCount,
        promptTokens: bucket.promptTokens,
        completionTokens: bucket.completionTokens,
        cachedTokens: bucket.cachedTokens,
        totalTokens: bucket.promptTokens + bucket.completionTokens,
        costUsd: bucket.costUsd,
        avgTtftMs: computeAvg(bucket.ttfts),
        p95LatencyMs: computeP95(bucket.latencies),
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls);

    return {
      todaySpendUsd,
      sevenDaySpendUsd,
      rangeSpendUsd,
      totalTokens: promptTokens + completionTokens,
      promptTokens,
      completionTokens,
      cachedTokens,
      avgTtftMs: computeAvg(allTtfts),
      p95LatencyMs: computeP95(allLatencies),
      totalCalls: records.length,
      fallbackCount,
      errorCount,
      perProfile,
      dailyUsdCap,
      rangeDays: normalizedRangeDays,
    };
  },
};
