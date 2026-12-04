import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  FileCode2,
  GitBranch,
  GitFork,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { useMissionStore } from "@/store/useMissionStore";
import { usePreferences } from "@/i18n";
import { shortTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { AgentRunRecord, AgentRunStepRecord, RiskTier } from "@/types";
import type { ModelProfile } from "@core/config";

interface RunTraceWaterfallProps {
  run: AgentRunRecord | null;
  folderName?: string;
  onForkedRun?: (forkedRun: AgentRunRecord) => void;
}

interface ArtifactSliceState {
  loading: boolean;
  content: string;
  truncated: boolean;
  totalBytes: number;
  loadedBytes: number;
  error: string | null;
}

const SLICE_CHUNK_BYTES = 8192;

function formatJsonPretty(raw: string | null): string {
  if (!raw) return "";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function riskTierStyle(tier: RiskTier | null): string {
  switch (tier) {
    case "T3":
      return "border-coral/40 bg-coral/10 text-coral";
    case "T2":
      return "border-amber-500/40 bg-amber-500/10 text-amber-500";
    case "T1":
      return "border-phosphor-400/35 bg-phosphor-400/10 text-phosphor-500";
    case "T0":
      return "border-jade/35 bg-jade/10 text-jade";
    default:
      return "border-obsidian-700 bg-obsidian-850 text-ink-faint";
  }
}

function stepStatusDot(status: AgentRunStepRecord["status"]): string {
  switch (status) {
    case "succeeded":
      return "bg-jade";
    case "running":
      return "bg-phosphor-400 animate-pulse-dot";
    case "waiting_approval":
      return "bg-amber-500 animate-pulse-dot";
    case "failed":
    case "rejected":
      return "bg-coral";
    case "skipped":
      return "bg-ink-faint";
    default:
      return "bg-obsidian-600";
  }
}

function stepBarColor(step: AgentRunStepRecord): string {
  if (step.status === "failed" || step.status === "rejected") return "bg-coral/75";
  if (step.status === "waiting_approval" || step.stepType === "approval_gate") {
    return "bg-amber-500/80";
  }
  if (step.stepType === "llm_turn") return "bg-phosphor-400/80";
  if (step.stepType === "tool_call") return "bg-violet/75";
  return "bg-jade/70";
}

function stepTypeIcon(stepType: AgentRunStepRecord["stepType"]) {
  switch (stepType) {
    case "llm_turn":
      return Sparkles;
    case "tool_call":
      return Wrench;
    case "approval_gate":
      return ShieldAlert;
    default:
      return GitBranch;
  }
}

export default function RunTraceWaterfall({
  run,
  folderName,
  onForkedRun,
}: RunTraceWaterfallProps) {
  const { text: t } = usePreferences();
  const loadRunSteps = useMissionStore((s) => s.loadRunSteps);
  const setSelectedRunId = useMissionStore((s) => s.setSelectedRunId);
  const openApprovalDrawer = useMissionStore((s) => s.openApprovalDrawer);
  const rawSteps = useMissionStore((s) => (run ? s.stepsByRunId[run.id] : undefined));
  const steps = useMemo(() => rawSteps ?? [], [rawSteps]);
  const loadingSteps = useMissionStore((s) => (run ? Boolean(s.loadingStepsByRunId[run.id]) : false));
  const streamingText = useMissionStore((s) => (run ? s.streamingTextByRunId[run.id] ?? "" : ""));
  const streamingReasoning = useMissionStore((s) =>
    run ? s.streamingReasoningByRunId[run.id] ?? "" : "",
  );
  const liveStatus = useMissionStore((s) => (run ? s.liveRunStatusByRunId[run.id] : undefined));
  const pendingApprovals = useMissionStore((s) => s.pendingApprovals);
  const runPendingApprovals = useMemo(
    () => (run ? pendingApprovals.filter((a) => a.runId === run.id) : []),
    [pendingApprovals, run],
  );

  const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});
  const [artifactSlices, setArtifactSlices] = useState<Record<string, ArtifactSliceState>>({});
  const [reasoningExpanded, setReasoningExpanded] = useState(true);
  const [modelProfiles, setModelProfiles] = useState<ModelProfile[]>([]);
  const [forkPopoverStepId, setForkPopoverStepId] = useState<string | null>(null);
  const [forkModelOverride, setForkModelOverride] = useState<string>("");
  const [forkDryRun, setForkDryRun] = useState<boolean>(true);
  const [forkNote, setForkNote] = useState<string>("");
  const [forkSubmitting, setForkSubmitting] = useState<boolean>(false);
  const [forkError, setForkError] = useState<string>("");

  useEffect(() => {
    const api = window.missionConsole;
    if (typeof api?.getConfig !== "function") return;
    void api
      .getConfig()
      .then((cfg) => setModelProfiles(cfg.models.profiles))
      .catch(() => setModelProfiles([]));
  }, []);

  useEffect(() => {
    if (!run?.id) return;
    void loadRunSteps(run.id);
    setExpandedStepIds({});
    setArtifactSlices({});
    setForkPopoverStepId(null);
    setForkError("");
  }, [run?.id, loadRunSteps]);

  const openForkPopover = (step: AgentRunStepRecord) => {
    if (forkPopoverStepId === step.id) {
      setForkPopoverStepId(null);
      return;
    }
    setForkPopoverStepId(step.id);
    setForkModelOverride(step.modelProfileId ?? "");
    setForkDryRun(true);
    setForkNote("");
    setForkError("");
  };

  const submitAgentFork = async (step: AgentRunStepRecord) => {
    if (!run || forkSubmitting) return;
    const api = window.missionConsole;
    if (typeof api?.forkAgentRun !== "function") {
      setForkError(
        t(
          "当前运行时未注册 Agent 分叉重放接口 (agent:forkRun)。",
          "Agent fork IPC (agent:forkRun) is not available in this runtime.",
        ),
      );
      return;
    }
    setForkSubmitting(true);
    setForkError("");
    try {
      const result = await api.forkAgentRun({
        sourceRunId: run.id,
        fromStepIndex: step.stepIndex,
        ...(forkNote.trim() ? { overrideMessage: forkNote.trim() } : {}),
        modelProfileOverride: forkModelOverride || null,
        dryRunSideEffects: forkDryRun,
      });
      if (!result.ok || !result.run) {
        setForkError(result.error || t("分叉重放失败", "Failed to fork agent run"));
        return;
      }
      setForkPopoverStepId(null);
      setSelectedRunId(result.run.id);
      onForkedRun?.(result.run);
    } catch (caught) {
      setForkError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setForkSubmitting(false);
    }
  };

  const timelineBounds = useMemo(() => {
    if (!steps.length) {
      return { minStart: run?.startedAt ?? Date.now(), totalSpanMs: 1 };
    }
    const starts = steps
      .map((step) => step.startedAt)
      .filter((ts): ts is number => typeof ts === "number" && ts > 0);
    const minStart = starts.length
      ? Math.min(...starts)
      : run?.startedAt ?? run?.queuedAt ?? Date.now();
    const ends = steps.map((step) => {
      if (step.finishedAt && step.finishedAt >= minStart) return step.finishedAt;
      if (step.startedAt && step.latencyMs) return step.startedAt + step.latencyMs;
      return Date.now();
    });
    const maxEnd = Math.max(minStart + 1, ...ends);
    return { minStart, totalSpanMs: Math.max(1, maxEnd - minStart) };
  }, [steps, run?.startedAt, run?.queuedAt]);

  const toggleStep = (stepId: string) => {
    setExpandedStepIds((prev) => ({ ...prev, [stepId]: !prev[stepId] }));
  };

  const loadArtifact = async (step: AgentRunStepRecord, append = false) => {
    if (!step.outputRef) return;
    const api = window.missionConsole;
    if (!api?.readArtifactSlice) return;

    const existing = artifactSlices[step.id];
    const offset = append && existing ? existing.loadedBytes : 0;

    setArtifactSlices((prev) => ({
      ...prev,
      [step.id]: {
        loading: true,
        content: append && existing ? existing.content : "",
        truncated: existing?.truncated ?? false,
        totalBytes: existing?.totalBytes ?? 0,
        loadedBytes: offset,
        error: null,
      },
    }));

    try {
      const slice = await api.readArtifactSlice(step.outputRef, offset, SLICE_CHUNK_BYTES);
      setArtifactSlices((prev) => {
        const current = prev[step.id];
        const nextContent = append && current ? current.content + slice.content : slice.content;
        const addedBytes = new TextEncoder().encode(slice.content).length;
        return {
          ...prev,
          [step.id]: {
            loading: false,
            content: nextContent,
            truncated: slice.truncated,
            totalBytes: slice.totalBytes,
            loadedBytes: offset + addedBytes,
            error: null,
          },
        };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setArtifactSlices((prev) => ({
        ...prev,
        [step.id]: {
          loading: false,
          content: prev[step.id]?.content ?? "",
          truncated: prev[step.id]?.truncated ?? false,
          totalBytes: prev[step.id]?.totalBytes ?? 0,
          loadedBytes: prev[step.id]?.loadedBytes ?? 0,
          error: message,
        },
      }));
    }
  };

  if (!run) {
    return (
      <div className="h-full min-h-[320px] flex flex-col items-center justify-center text-center px-6 text-ink-faint">
        <Activity className="w-6 h-6 mb-2.5 text-ink-faint/60" strokeWidth={1.5} />
        <p className="text-[12px] font-medium text-ink-muted">
          {t("选择一条 Run 查看执行瀑布图", "Select a Run to inspect its trace waterfall")}
        </p>
        <p className="text-[11px] text-ink-faint mt-1 max-w-xs">
          {t(
            "支持按步骤查看 LLM 轮次、工具调用、TTFT/耗时、Token 消耗、审批门控与产物切片。",
            "Inspect per-step LLM turns, tool calls, TTFT/latency bars, token usage, approval gates, and lazy artifact slices.",
          )}
        </p>
      </div>
    );
  }

  const effectiveStatus = (liveStatus?.status ?? run.status) as AgentRunRecord["status"];
  const isLive = effectiveStatus === "running";
  const isWaitingApproval =
    effectiveStatus === "waiting_approval" || runPendingApprovals.length > 0;
  const runDurationMs = run.startedAt
    ? Math.max(0, (run.finishedAt ?? Date.now()) - run.startedAt)
    : null;
  const totalTokens = (run.totalPromptTokens ?? 0) + (run.totalCompletionTokens ?? 0);

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Header Summary */}
      <div className="px-4 py-3 border-b border-obsidian-700 bg-obsidian-850/60 space-y-2 shrink-0">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[11px] data-mono font-semibold text-ink">
                RUN {run.id.slice(0, 10)}
              </span>
              <span
                className={cn(
                  "chip data-mono font-semibold",
                  effectiveStatus === "succeeded"
                    ? "border-jade/35 bg-jade/10 text-jade"
                    : effectiveStatus === "running"
                      ? "border-phosphor-400/40 bg-phosphor-400/10 text-phosphor-500"
                      : effectiveStatus === "waiting_approval"
                        ? "border-amber-500/45 bg-amber-500/12 text-amber-500"
                        : effectiveStatus === "failed" || effectiveStatus === "interrupted"
                          ? "border-coral/40 bg-coral/10 text-coral"
                          : "border-obsidian-700 bg-obsidian-800 text-ink-muted",
                )}
              >
                {effectiveStatus.toUpperCase()}
              </span>
              {run.parentRunId && (
                <span
                  className="chip border-violet/40 bg-violet/10 text-violet data-mono font-semibold"
                  title={`Forked from ${run.parentRunId}`}
                >
                  <GitFork className="w-2.5 h-2.5" />
                  FORK #{run.forkFromStepIndex ?? 0}
                </span>
              )}
              {folderName && (
                <span className="text-[11px] text-ink-muted truncate">{folderName}</span>
              )}
            </div>
            {(liveStatus?.summary ?? run.summary ?? run.error) && (
              <p className="text-[11px] text-ink-muted mt-1 line-clamp-2 leading-relaxed">
                {liveStatus?.summary ?? run.summary ?? run.error}
              </p>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {isWaitingApproval && (
              <button
                type="button"
                onClick={openApprovalDrawer}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-semibold border border-amber-500/50 bg-amber-500/12 text-amber-500 hover:bg-amber-500/20 transition-colors"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                {t("处理审批", "Review approval")}
                {runPendingApprovals.length > 0 && (
                  <span className="data-mono">({runPendingApprovals.length})</span>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadRunSteps(run.id)}
              disabled={loadingSteps}
              title={t("刷新步骤", "Refresh steps")}
              className="btn-icon w-7 h-7 disabled:opacity-40"
            >
              <RefreshCw className={cn("w-3 h-3", loadingSteps && "animate-spin")} />
            </button>
          </div>
        </div>

        {/* Telemetry Strip */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] data-mono text-ink-faint">
          <span>
            {t("耗时", "DURATION")}: <strong className="text-ink">{formatDurationMs(runDurationMs)}</strong>
          </span>
          <span>
            {t("步骤", "STEPS")}: <strong className="text-ink">{steps.length}</strong>
          </span>
          {run.model && (
            <span>
              MODEL: <strong className="text-ink">{run.model}</strong>
            </span>
          )}
          <span>
            TOKENS:{" "}
            <strong className="text-ink">
              {totalTokens.toLocaleString()} ({run.totalPromptTokens ?? 0}↑ /{" "}
              {run.totalCompletionTokens ?? 0}↓)
            </strong>
          </span>
          {typeof run.estimatedCostUsd === "number" && run.estimatedCostUsd > 0 && (
            <span>
              COST: <strong className="text-ink">${run.estimatedCostUsd.toFixed(4)}</strong>
            </span>
          )}
          <span>
            CKPT: <strong className="text-ink">#{run.checkpointStepIndex ?? 0}</strong>
          </span>
        </div>
      </div>

      {/* Scrollable Body: Live Streaming Preview + Waterfall Steps */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {/* Live Streaming Preview */}
        {(isLive || streamingText || streamingReasoning) && (
          <div className="rounded border border-phosphor-400/35 bg-phosphor-400/5 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-phosphor-500">
                <Loader2 className={cn("w-3.5 h-3.5", isLive && "animate-spin")} />
                <span>{t("实时流式输出", "Live streaming output")}</span>
              </div>
              {streamingReasoning && (
                <button
                  type="button"
                  onClick={() => setReasoningExpanded((v) => !v)}
                  className="flex items-center gap-1 text-[10px] text-ink-faint hover:text-ink"
                >
                  <Brain className="w-3 h-3" />
                  {reasoningExpanded
                    ? t("收起思考过程", "Hide reasoning")
                    : t("展开思考过程", "Show reasoning")}
                </button>
              )}
            </div>

            {streamingReasoning && reasoningExpanded && (
              <div className="rounded border border-obsidian-700 bg-obsidian-900/70 px-2.5 py-2 text-[11px] text-ink-muted whitespace-pre-wrap break-words max-h-36 overflow-y-auto data-mono">
                {streamingReasoning}
              </div>
            )}

            {streamingText ? (
              <div className="rounded border border-obsidian-700 bg-obsidian-800 px-2.5 py-2 text-[11px] text-ink whitespace-pre-wrap break-words max-h-48 overflow-y-auto leading-relaxed">
                {streamingText}
                {isLive && (
                  <span className="inline-block w-1.5 h-3.5 ml-0.5 bg-phosphor-400 animate-pulse align-middle" />
                )}
              </div>
            ) : (
              isLive && (
                <p className="text-[11px] text-ink-faint data-mono">
                  {t("等待模型首个 Token (TTFT)…", "Waiting for first token (TTFT)…")}
                </p>
              )
            )}
          </div>
        )}

        {/* Steps Waterfall */}
        {loadingSteps && steps.length === 0 ? (
          <div className="py-12 flex items-center justify-center gap-2 text-[11px] text-ink-faint">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-phosphor-400" />
            {t("加载步骤轨迹…", "Loading trace steps…")}
          </div>
        ) : steps.length === 0 ? (
          <div className="py-10 px-4 border border-dashed border-obsidian-700 rounded text-center space-y-1.5">
            <Bot className="w-5 h-5 mx-auto text-ink-faint/70" strokeWidth={1.5} />
            <p className="text-[12px] text-ink-muted">
              {t("该 Run 暂无步骤级轨迹记录", "No step-level trace records for this run yet")}
            </p>
            <p className="text-[10px] text-ink-faint">
              {t(
                "历史遗留 Run 或尚未启动的排队任务不会包含 agent_run_steps 明细。",
                "Legacy runs or queued runs that have not started do not have agent_run_steps records.",
              )}
            </p>
          </div>
        ) : (
          <div className="space-y-1.5">
            {steps.map((step) => {
              const expanded = Boolean(expandedStepIds[step.id]);
              const Icon = stepTypeIcon(step.stepType);
              const startOffsetMs = step.startedAt
                ? Math.max(0, step.startedAt - timelineBounds.minStart)
                : 0;
              const durationMs =
                step.latencyMs ??
                (step.startedAt && step.finishedAt
                  ? Math.max(0, step.finishedAt - step.startedAt)
                  : step.status === "running" && step.startedAt
                    ? Math.max(0, Date.now() - step.startedAt)
                    : 0);
              const leftPct = Math.min(96, (startOffsetMs / timelineBounds.totalSpanMs) * 100);
              const widthPct = Math.max(
                2,
                Math.min(100 - leftPct, (durationMs / timelineBounds.totalSpanMs) * 100),
              );
              const ttftPct =
                step.ttftMs && durationMs > 0
                  ? Math.min(100, (step.ttftMs / durationMs) * 100)
                  : null;
              const stepTokens = (step.promptTokens ?? 0) + (step.completionTokens ?? 0);
              const artifact = artifactSlices[step.id];
              const isReused = Boolean(step.reusedFromRunId);
              const canForkStep =
                step.stepType === "llm_turn" &&
                (step.status === "succeeded" || step.status === "failed");
              const isForkOpen = forkPopoverStepId === step.id;

              return (
                <div
                  key={step.id}
                  className={cn(
                    "border rounded transition-colors bg-obsidian-800",
                    expanded || isForkOpen
                      ? "border-phosphor-400/45"
                      : "border-obsidian-700 hover:border-obsidian-600",
                  )}
                >
                  <div className="px-3 py-2 flex flex-col gap-1.5">
                    {/* Top Line: step index, type, label, risk pill, reused badge, fork button, telemetry */}
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <button
                        type="button"
                        onClick={() => toggleStep(step.id)}
                        className="flex items-center gap-2 min-w-0 flex-1 text-left"
                      >
                        {expanded ? (
                          <ChevronDown className="w-3 h-3 text-ink-faint shrink-0" />
                        ) : (
                          <ChevronRight className="w-3 h-3 text-ink-faint shrink-0" />
                        )}
                        <span
                          className={cn("w-2 h-2 rounded-full shrink-0", stepStatusDot(step.status))}
                          title={step.status}
                        />
                        <span className="text-[10px] data-mono text-ink-faint shrink-0">
                          #{step.stepIndex}
                          {step.subIndex > 0 ? `.${step.subIndex}` : ""}
                        </span>
                        <Icon className="w-3 h-3 text-ink-muted shrink-0" strokeWidth={1.75} />
                        <span className="text-[11px] font-medium text-ink truncate">
                          {step.toolName || step.model || step.stepType}
                        </span>
                        <span className="text-[9px] data-mono px-1.5 py-0.5 rounded bg-obsidian-850 border border-obsidian-700 text-ink-faint shrink-0">
                          {step.stepType}
                        </span>
                        {step.riskTier && (
                          <span
                            className={cn(
                              "text-[9px] data-mono px-1.5 py-0.5 rounded border font-semibold shrink-0",
                              riskTierStyle(step.riskTier),
                            )}
                          >
                            {step.riskTier}
                          </span>
                        )}
                        {isReused && (
                          <span
                            className="text-[9px] data-mono px-1.5 py-0.5 rounded border border-jade/45 bg-jade/12 text-jade font-semibold shrink-0"
                            title={`Reused from run ${step.reusedFromRunId}`}
                          >
                            REUSED · $0 · 0ms
                          </span>
                        )}
                      </button>

                      <div className="ml-auto flex items-center gap-2 text-[10px] data-mono text-ink-faint shrink-0">
                        {!isReused && step.ttftMs !== null && step.ttftMs !== undefined && (
                          <span title="Time To First Token">
                            TTFT {formatDurationMs(step.ttftMs)}
                          </span>
                        )}
                        <span className="text-ink-muted">
                          {isReused ? "0ms" : formatDurationMs(durationMs)}
                        </span>
                        {stepTokens > 0 && <span>{stepTokens} tok</span>}
                        {canForkStep && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              openForkPopover(step);
                            }}
                            className={cn(
                              "inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium transition-colors",
                              isForkOpen
                                ? "border-phosphor-400 bg-phosphor-400/20 text-phosphor-500"
                                : "border-phosphor-400/35 bg-phosphor-400/8 text-phosphor-500 hover:bg-phosphor-400/18",
                            )}
                          >
                            <GitFork className="w-2.5 h-2.5" />
                            {t("Fork & Replay", "Fork & Replay")}
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Horizontal Waterfall Bar */}
                    <button
                      type="button"
                      onClick={() => toggleStep(step.id)}
                      className="pl-5 pr-1 text-left w-full"
                    >
                      <div className="relative h-2 w-full rounded-full bg-obsidian-900 overflow-hidden">
                        <div
                          className={cn(
                            "absolute top-0 bottom-0 rounded-full",
                            isReused ? "bg-jade/65" : stepBarColor(step),
                          )}
                          style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                        >
                          {!isReused && ttftPct !== null && (
                            <div
                              className="absolute top-0 bottom-0 left-0 bg-white/35 rounded-l-full"
                              style={{ width: `${ttftPct}%` }}
                              title={`TTFT: ${formatDurationMs(step.ttftMs)}`}
                            />
                          )}
                        </div>
                      </div>
                    </button>
                  </div>

                  {/* Compact Inline Fork & Replay Popover */}
                  {isForkOpen && (
                    <div
                      className="mx-3 mb-2.5 p-2.5 rounded border border-phosphor-400/45 bg-obsidian-850/95 space-y-2 text-[11px]"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 text-[11px] font-semibold text-phosphor-500">
                          <GitFork className="w-3.5 h-3.5" />
                          {t(
                            `从步骤 #${step.stepIndex} 分叉重放（上游自动复用）`,
                            `Fork & Replay from step #${step.stepIndex} (upstream reused)`,
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => setForkPopoverStepId(null)}
                          className="text-ink-faint hover:text-ink"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <label className="block space-y-1">
                          <span className="block text-[10px] text-ink-muted">
                            {t("切换模型配置 (可选)", "Model profile override (optional)")}
                          </span>
                          <select
                            className="input py-1 px-2 text-[11px]"
                            value={forkModelOverride}
                            onChange={(event) => setForkModelOverride(event.target.value)}
                          >
                            <option value="">
                              {t("保持原模型配置", "Keep original model profile")}
                            </option>
                            {modelProfiles.map((profile) => (
                              <option key={profile.id} value={profile.id}>
                                {profile.name} · {profile.model}
                                {profile.tier ? ` [${profile.tier}]` : ""}
                              </option>
                            ))}
                          </select>
                        </label>

                        <label className="block space-y-1">
                          <span className="block text-[10px] text-ink-muted">
                            {t("覆写补充说明 (可选)", "Override note / instruction (optional)")}
                          </span>
                          <input
                            type="text"
                            className="input py-1 px-2 text-[11px]"
                            value={forkNote}
                            onChange={(event) => setForkNote(event.target.value)}
                            placeholder={t("例如：改用更简洁的结论格式", "e.g. Use a more concise output")}
                          />
                        </label>
                      </div>

                      <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                        <label className="flex items-center gap-1.5 text-[10px] text-ink-muted cursor-pointer">
                          <input
                            type="checkbox"
                            checked={forkDryRun}
                            onChange={(event) => setForkDryRun(event.target.checked)}
                          />
                          <span>
                            {t(
                              "演练模式：跳过外部副作用 (dryRunSideEffects)",
                              "Dry-run side effects (dryRunSideEffects)",
                            )}
                          </span>
                        </label>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setForkPopoverStepId(null)}
                            disabled={forkSubmitting}
                            className="btn-ghost py-1 px-2.5 text-[10px]"
                          >
                            {t("取消", "Cancel")}
                          </button>
                          <button
                            type="button"
                            disabled={forkSubmitting}
                            onClick={() => void submitAgentFork(step)}
                            className="btn-phosphor py-1 px-2.5 text-[10px]"
                          >
                            {forkSubmitting ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <GitFork className="w-3 h-3" />
                            )}
                            {t("确认分叉重放", "Run Fork")}
                          </button>
                        </div>
                      </div>

                      {forkError && (
                        <p className="text-[10px] text-coral data-mono">{forkError}</p>
                      )}
                    </div>
                  )}

                  {/* Expanded Step Inspector */}
                  {expanded && (
                    <div className="px-3 pb-3 pt-2 border-t border-obsidian-700 bg-obsidian-850/60 space-y-2.5 text-[11px]">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] data-mono text-ink-faint">
                        <span>STATUS: {step.status}</span>
                        {step.startedAt && <span>START: {shortTime(step.startedAt)}</span>}
                        {step.finishedAt && <span>END: {shortTime(step.finishedAt)}</span>}
                        {step.idempotencyKey && (
                          <span title={step.idempotencyKey}>
                            IDEM: {step.idempotencyKey.slice(0, 14)}…
                          </span>
                        )}
                        {step.reusedFromRunId && (
                          <span className="text-jade">
                            REUSED FROM: {step.reusedFromRunId.slice(0, 8)}
                          </span>
                        )}
                      </div>

                      {step.error && (
                        <div className="rounded border border-coral/35 bg-coral/10 px-2.5 py-2 text-[11px] text-coral flex items-start gap-2">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span className="whitespace-pre-wrap break-words data-mono">
                            {step.error}
                          </span>
                        </div>
                      )}

                      {step.argsJson && (
                        <div className="space-y-1">
                          <p className="text-[10px] font-medium text-ink-faint">
                            {t("输入参数 (argsJson)", "Arguments (argsJson)")}
                          </p>
                          <pre className="p-2.5 rounded border border-obsidian-700 bg-obsidian-900 text-[10px] data-mono text-ink overflow-x-auto max-h-48 whitespace-pre-wrap break-words">
                            {formatJsonPretty(step.argsJson)}
                          </pre>
                        </div>
                      )}

                      {step.outputJson && (
                        <div className="space-y-1">
                          <p className="text-[10px] font-medium text-ink-faint">
                            {t("输出载荷 (outputJson)", "Output (outputJson)")}
                          </p>
                          <pre className="p-2.5 rounded border border-obsidian-700 bg-obsidian-900 text-[10px] data-mono text-ink overflow-x-auto max-h-56 whitespace-pre-wrap break-words">
                            {formatJsonPretty(step.outputJson)}
                          </pre>
                        </div>
                      )}

                      {step.outputRef && (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="flex items-center gap-1.5 text-[10px] data-mono text-ink-muted truncate">
                              <FileCode2 className="w-3.5 h-3.5 text-phosphor-400 shrink-0" />
                              <span className="truncate" title={step.outputRef}>
                                {step.outputRef}
                              </span>
                            </span>
                            <button
                              type="button"
                              disabled={artifact?.loading}
                              onClick={() => void loadArtifact(step, false)}
                              className="btn-ghost py-1 px-2 text-[10px] disabled:opacity-40"
                            >
                              {artifact?.loading ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <FileCode2 className="w-3 h-3" />
                              )}
                              {artifact?.content
                                ? t("重新加载切片", "Reload slice")
                                : t("按需加载产物切片", "Load artifact slice")}
                            </button>
                          </div>

                          {artifact?.error && (
                            <p className="text-[10px] text-coral data-mono">{artifact.error}</p>
                          )}

                          {artifact?.content && (
                            <div className="space-y-1.5">
                              <pre className="p-2.5 rounded border border-obsidian-700 bg-obsidian-900 text-[10px] data-mono text-ink overflow-x-auto max-h-60 whitespace-pre-wrap break-words">
                                {artifact.content}
                              </pre>
                              <div className="flex items-center justify-between text-[10px] data-mono text-ink-faint">
                                <span>
                                  {artifact.loadedBytes.toLocaleString()} /{" "}
                                  {artifact.totalBytes.toLocaleString()} bytes
                                </span>
                                {artifact.truncated && (
                                  <button
                                    type="button"
                                    disabled={artifact.loading}
                                    onClick={() => void loadArtifact(step, true)}
                                    className="text-phosphor-500 hover:underline disabled:opacity-40"
                                  >
                                    {t("继续加载更多…", "Load next slice…")}
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {!step.argsJson && !step.outputJson && !step.outputRef && !step.error && (
                        <p className="text-[10px] text-ink-faint flex items-center gap-1.5">
                          {step.status === "succeeded" ? (
                            <CheckCircle2 className="w-3 h-3 text-jade" />
                          ) : step.status === "running" ? (
                            <Clock3 className="w-3 h-3 text-phosphor-400" />
                          ) : (
                            <XCircle className="w-3 h-3 text-ink-faint" />
                          )}
                          {t("该步骤无额外载荷记录", "No additional payload recorded for this step")}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
