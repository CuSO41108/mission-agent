import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  Cpu,
  DollarSign,
  Gauge,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Zap,
} from "lucide-react";
import { useMissionStore } from "@/store/useMissionStore";
import { usePreferences } from "@/i18n";
import { cn } from "@/lib/utils";
import type {
  CircuitBreakerState,
  ModelProfileHealth,
  RouterHealthSnapshot,
  UsageSummary,
} from "@/types";

function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

function formatCooldown(cooldownUntil: number | null, nowMs: number): string | null {
  if (!cooldownUntil) return null;
  const remainingSec = Math.ceil((cooldownUntil - nowMs) / 1000);
  if (remainingSec <= 0) return null;
  if (remainingSec >= 60) {
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    return `${mins}m ${secs}s`;
  }
  return `${remainingSec}s`;
}

function breakerBadgeStyle(state: CircuitBreakerState): {
  pill: string;
  dot: string;
  label: string;
} {
  switch (state) {
    case "open":
      return {
        pill: "border-coral/45 bg-coral/12 text-coral",
        dot: "bg-coral animate-pulse-dot",
        label: "OPEN",
      };
    case "half_open":
      return {
        pill: "border-amber-500/45 bg-amber-500/12 text-amber-500",
        dot: "bg-amber-500 animate-pulse-dot",
        label: "HALF_OPEN",
      };
    default:
      return {
        pill: "border-jade/40 bg-jade/10 text-jade",
        dot: "bg-jade",
        label: "CLOSED",
      };
  }
}

export default function RouterHealthCard() {
  const { text: t } = usePreferences();
  const runtimeVersion = useMissionStore((s) => s.runtimeVersion);

  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [health, setHealth] = useState<RouterHealthSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadTelemetry = useCallback(async () => {
    const api = window.missionConsole;
    const hasUsage = typeof api?.getUsageSummary === "function";
    const hasHealth = typeof api?.getRouterHealth === "function";
    if (!hasUsage && !hasHealth) {
      setUnavailable(true);
      return;
    }

    setLoading(true);
    try {
      const [usageRes, healthRes] = await Promise.allSettled([
        hasUsage ? api.getUsageSummary(7) : Promise.resolve(null),
        hasHealth ? api.getRouterHealth() : Promise.resolve(null),
      ]);
      const nextUsage = usageRes.status === "fulfilled" ? usageRes.value : null;
      const nextHealth = healthRes.status === "fulfilled" ? healthRes.value : null;
      if (!nextUsage && !nextHealth) {
        setUnavailable(true);
      } else {
        setUnavailable(false);
        if (nextUsage) setUsage(nextUsage);
        if (nextHealth) setHealth(nextHealth);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTelemetry();
  }, [loadTelemetry, runtimeVersion]);

  const hasActiveCooldown = useMemo(() => {
    if (!health?.profiles.length) return false;
    return health.profiles.some(
      (p) => p.state === "open" && typeof p.cooldownUntil === "number" && p.cooldownUntil > nowMs,
    );
  }, [health, nowMs]);

  useEffect(() => {
    if (!hasActiveCooldown) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveCooldown]);

  const handleResetBreaker = async (profileId: string) => {
    const api = window.missionConsole;
    if (typeof api?.resetModelCircuitBreaker !== "function" || resettingId) return;
    setResettingId(profileId);
    try {
      const snapshot = await api.resetModelCircuitBreaker(profileId);
      setHealth(snapshot);
      setNowMs(Date.now());
    } finally {
      setResettingId(null);
    }
  };

  const todaySpend = usage?.todaySpendUsd ?? health?.dailySpendUsd ?? 0;
  const dailyCap = usage?.dailyUsdCap ?? health?.dailyUsdCap ?? 5;
  const spendRatio = dailyCap > 0 ? todaySpend / dailyCap : 0;
  const spendPct = Math.min(100, Math.round(spendRatio * 100));
  const barTone =
    spendRatio >= 1
      ? { bar: "bg-coral", text: "text-coral", border: "border-coral/40" }
      : spendRatio > 0.75
        ? { bar: "bg-amber-500", text: "text-amber-500", border: "border-amber-500/40" }
        : { bar: "bg-jade", text: "text-jade", border: "border-jade/35" };

  const profiles: ModelProfileHealth[] = health?.profiles ?? [];
  const openCount = profiles.filter((p) => p.state === "open").length;

  return (
    <section className="panel p-4 space-y-3.5">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <Cpu className="w-4 h-4 text-phosphor-400 shrink-0" strokeWidth={1.75} />
          <h2 className="font-display text-[12px] font-semibold text-ink">
            {t("模型路由健康与预算遥测", "Model Router Health & Budget Telemetry")}
          </h2>
          {openCount > 0 ? (
            <span className="chip border-coral/40 bg-coral/10 text-coral data-mono font-semibold">
              <AlertTriangle className="w-2.5 h-2.5" />
              {openCount} {t("熔断中", "OPEN")}
            </span>
          ) : (
            <span className="chip border-jade/35 bg-jade/10 text-jade data-mono font-semibold">
              <ShieldCheck className="w-2.5 h-2.5" />
              {t("路由正常", "HEALTHY")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Link
            to="/settings"
            className="text-[10px] data-mono text-ink-faint hover:text-phosphor-400 transition-colors"
          >
            {t("预算与降级策略 →", "Budget & Fallback Policy →")}
          </Link>
          <button
            type="button"
            onClick={() => void loadTelemetry()}
            disabled={loading}
            title={t("刷新路由遥测", "Refresh router telemetry")}
            className="btn-icon w-7 h-7 disabled:opacity-40"
          >
            <RefreshCw className={cn("w-3 h-3", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {/* Main Content Grid: Spend Progress + KPIs + Circuit Breakers */}
      <div className="grid grid-cols-12 gap-3.5 items-stretch">
        {/* Left: Daily Budget Progress + KPIs */}
        <div className="col-span-12 lg:col-span-5 rounded border border-obsidian-700 bg-obsidian-850/50 p-3 flex flex-col justify-between gap-3">
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[10px] data-mono text-ink-faint flex items-center gap-1">
                <DollarSign className="w-3 h-3 text-phosphor-400" />
                {t("今日消费 / 日预算上限", "TODAY SPEND / DAILY CAP")}
              </span>
              <span className={cn("text-[12px] data-mono font-semibold", barTone.text)}>
                ${todaySpend.toFixed(4)}{" "}
                <span className="text-ink-faint font-normal">/ ${dailyCap.toFixed(2)}</span>
              </span>
            </div>

            <div className="h-2.5 w-full rounded-full bg-obsidian-900 overflow-hidden border border-obsidian-700/70">
              <div
                className={cn("h-full rounded-full transition-all duration-300", barTone.bar)}
                style={{ width: `${Math.max(todaySpend > 0 ? 3 : 0, spendPct)}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-[10px] data-mono text-ink-faint">
              <span className={spendRatio > 0.75 ? barTone.text : undefined}>
                {spendPct}% {spendRatio >= 1 ? t("已触达上限", "CAP REACHED") : spendRatio > 0.75 ? t("接近上限", "HIGH") : t("预算充足", "OK")}
              </span>
              <span>
                7D: <strong className="text-ink">${(usage?.sevenDaySpendUsd ?? 0).toFixed(4)}</strong>
              </span>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-2 pt-2 border-t border-obsidian-700/70">
            <div>
              <span className="block text-[9px] data-mono text-ink-faint">TOKENS</span>
              <span className="block text-[12px] data-mono font-semibold text-ink mt-0.5">
                {formatCompactTokens(usage?.totalTokens ?? 0)}
              </span>
            </div>
            <div>
              <span className="block text-[9px] data-mono text-ink-faint">AVG TTFT</span>
              <span className="block text-[12px] data-mono font-semibold text-ink mt-0.5">
                {formatLatency(usage?.avgTtftMs)}
              </span>
            </div>
            <div>
              <span className="block text-[9px] data-mono text-ink-faint">P95 LAT</span>
              <span className="block text-[12px] data-mono font-semibold text-ink mt-0.5">
                {formatLatency(usage?.p95LatencyMs)}
              </span>
            </div>
            <div>
              <span className="block text-[9px] data-mono text-ink-faint">FALLBACKS</span>
              <span
                className={cn(
                  "block text-[12px] data-mono font-semibold mt-0.5",
                  (usage?.fallbackCount ?? 0) > 0 ? "text-amber-500" : "text-ink",
                )}
              >
                {usage?.fallbackCount ?? 0}
              </span>
            </div>
          </div>
        </div>

        {/* Right: Per-Model Circuit Breaker Health Pills */}
        <div className="col-span-12 lg:col-span-7 rounded border border-obsidian-700 bg-obsidian-850/50 p-3 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 text-[10px] data-mono text-ink-faint">
            <span className="flex items-center gap-1.5">
              <Activity className="w-3 h-3 text-phosphor-400" />
              {t("模型熔断器状态 (CIRCUIT BREAKERS)", "MODEL CIRCUIT BREAKERS")}
            </span>
            <span className="flex items-center gap-2">
              <Gauge className="w-3 h-3" />
              {usage?.totalCalls ?? 0} CALLS · {usage?.errorCount ?? 0} ERR
            </span>
          </div>

          {unavailable && profiles.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-4 text-center text-[11px] text-ink-faint">
              {t(
                "ModelRouter 遥测暂未就绪，将在后端路由接入后自动展示实时熔断与消费。",
                "ModelRouter telemetry is standing by and will populate once router IPC is active.",
              )}
            </div>
          ) : profiles.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-4 text-center text-[11px] text-ink-faint">
              {t(
                "暂无模型配置记录。前往设置页添加模型并配置价格与降级链路。",
                "No model profiles reported yet. Configure models, pricing, and fallbacks in Settings.",
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {profiles.map((profile) => {
                const badge = breakerBadgeStyle(profile.state);
                const cooldownText =
                  profile.state === "open"
                    ? formatCooldown(profile.cooldownUntil, nowMs)
                    : null;
                const canReset = profile.state === "open" || profile.state === "half_open";

                return (
                  <div
                    key={profile.profileId}
                    className="rounded border border-obsidian-700 bg-obsidian-800 px-2.5 py-2 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[11px] font-medium text-ink truncate">
                          {profile.name}
                        </span>
                        <span className="text-[9px] data-mono px-1 py-0.5 rounded bg-obsidian-850 border border-obsidian-700 text-ink-faint shrink-0">
                          {profile.tier}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 mt-1 text-[9px] data-mono text-ink-faint">
                        <span className="flex items-center gap-0.5">
                          <Zap className="w-2.5 h-2.5" />
                          {profile.callsToday} {t("次", "calls")}
                        </span>
                        <span>${profile.costTodayUsd.toFixed(4)}</span>
                        {profile.consecutiveFailures > 0 && (
                          <span className="text-coral">
                            {profile.consecutiveFailures} fail
                          </span>
                        )}
                      </div>
                      {profile.lastError && profile.state !== "closed" && (
                        <p className="text-[9px] text-coral/90 truncate mt-0.5" title={profile.lastError}>
                          {profile.lastError}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[9px] data-mono font-semibold",
                          badge.pill,
                        )}
                      >
                        <span className={cn("w-1.5 h-1.5 rounded-full", badge.dot)} />
                        {badge.label}
                        {cooldownText && <span>· {cooldownText}</span>}
                      </span>

                      {canReset && (
                        <button
                          type="button"
                          disabled={resettingId === profile.profileId}
                          onClick={() => void handleResetBreaker(profile.profileId)}
                          title={t("立即重置熔断器", "Reset circuit breaker")}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-phosphor-400/40 bg-phosphor-400/10 text-phosphor-500 hover:bg-phosphor-400/20 text-[9px] data-mono font-semibold disabled:opacity-40 transition-colors"
                        >
                          <RotateCcw
                            className={cn(
                              "w-2.5 h-2.5",
                              resettingId === profile.profileId && "animate-spin",
                            )}
                          />
                          {t("重置", "Reset")}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
