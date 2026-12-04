import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Clock3,
  DollarSign,
  GitFork,
  History,
  Loader2,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { usePreferences } from "@/i18n";
import { shortTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type {
  WorkflowGraphNode,
  WorkflowRunDetail,
  WorkflowStepRunRecord,
} from "@/types";
import { formatStepLatency, workflowStepStatusDot } from "./dagHelpers";

interface WorkflowRunInspectorProps {
  detail: WorkflowRunDetail | null;
  loading: boolean;
  nodes: WorkflowGraphNode[];
  resuming: boolean;
  onResumeRun: (runId: string) => void;
  onForkStep: (step: WorkflowStepRunRecord) => void;
  onClose: () => void;
}

export default function WorkflowRunInspector({
  detail,
  loading,
  nodes,
  resuming,
  onResumeRun,
  onForkStep,
  onClose,
}: WorkflowRunInspectorProps) {
  const { text: t } = usePreferences();
  const [expandedStepId, setExpandedStepId] = useState<string | null>(null);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  if (loading && !detail) {
    return (
      <div className="border-t border-obsidian-700 bg-obsidian-850/60 px-4 py-5 flex items-center justify-center gap-2 text-[11px] text-ink-faint">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-phosphor-400" />
        {t("正在加载执行详情…", "Loading workflow run detail…")}
      </div>
    );
  }

  if (!detail) return null;

  const { run, steps, checkpointStatus } = detail;
  const totalCostUsd = steps.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
  const reusedCount = steps.filter((s) => Boolean(s.reusedFromRunId)).length;

  return (
    <div className="border-t border-obsidian-700 bg-obsidian-850/50">
      <div className="px-4 py-2.5 border-b border-obsidian-700/80 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <History className="w-3.5 h-3.5 text-phosphor-400 shrink-0" />
          <span className="text-[11px] font-semibold data-mono text-ink">
            RUN {run.id.slice(0, 10)}
          </span>
          <span
            className={cn(
              "chip data-mono font-semibold",
              run.status === "success"
                ? "border-jade/35 bg-jade/10 text-jade"
                : run.status === "running"
                  ? "border-phosphor-400/40 bg-phosphor-400/10 text-phosphor-500"
                  : "border-coral/35 bg-coral/10 text-coral",
            )}
          >
            {run.status.toUpperCase()}
          </span>
          {checkpointStatus && (
            <span className="text-[10px] data-mono text-ink-faint">
              CKPT: <strong className="text-ink-muted">{checkpointStatus}</strong>
            </span>
          )}
          {run.forkFromStepId && (
            <span className="chip border-violet/40 bg-violet/10 text-violet data-mono">
              <GitFork className="w-2.5 h-2.5" />
              FORKED @ {run.forkFromStepId}
            </span>
          )}
          {reusedCount > 0 && (
            <span className="chip border-jade/40 bg-jade/10 text-jade data-mono font-semibold">
              <Sparkles className="w-2.5 h-2.5" />
              {reusedCount} REUSED · $0
            </span>
          )}
          <span className="text-[10px] data-mono text-ink-faint flex items-center gap-1">
            <DollarSign className="w-2.5 h-2.5" />
            ${totalCostUsd.toFixed(4)}
          </span>
          <span className="text-[10px] data-mono text-ink-faint">
            {shortTime(run.startedAt)}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {(run.status === "failed" || run.status === "interrupted") && (
            <button
              type="button"
              disabled={resuming}
              onClick={() => onResumeRun(run.id)}
              className="btn-ghost py-1 px-2 text-[10px]"
            >
              {resuming ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <RotateCcw className="w-3 h-3" />
              )}
              {t("断点续跑", "Resume")}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="btn-icon w-6 h-6"
            title={t("关闭运行检查器", "Close run inspector")}
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>

      {run.message && (
        <div className="px-4 py-1.5 text-[11px] text-ink-muted border-b border-obsidian-700/50 bg-obsidian-800/40">
          {run.message}
        </div>
      )}

      <div className="p-3 space-y-1.5 max-h-60 overflow-y-auto">
        {steps.length === 0 ? (
          <p className="text-[11px] text-ink-faint text-center py-4">
            {t("该次执行暂无步骤明细记录。", "No step-level execution records for this run.")}
          </p>
        ) : (
          steps.map((step) => {
            const node = nodeById.get(step.stepId);
            const isTrigger = step.stepId === "trigger" || node?.type === "trigger";
            const isReused = Boolean(step.reusedFromRunId);
            const expanded = expandedStepId === step.stepId;

            return (
              <div
                key={`${step.runId}:${step.stepId}`}
                className="rounded border border-obsidian-700 bg-obsidian-800"
              >
                <div className="px-3 py-2 flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => setExpandedStepId(expanded ? null : step.stepId)}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left"
                  >
                    {expanded ? (
                      <ChevronDown className="w-3 h-3 text-ink-faint shrink-0" />
                    ) : (
                      <ChevronRight className="w-3 h-3 text-ink-faint shrink-0" />
                    )}
                    <span
                      className={cn(
                        "w-2 h-2 rounded-full shrink-0",
                        workflowStepStatusDot(step.status),
                      )}
                      title={step.status}
                    />
                    <span className="text-[11px] font-medium text-ink truncate">
                      {node?.label ?? step.stepId}
                    </span>
                    <span className="text-[9px] data-mono text-ink-faint shrink-0">
                      {step.stepId}
                    </span>
                    {isReused && (
                      <span
                        className="chip border-jade/40 bg-jade/12 text-jade data-mono font-semibold shrink-0"
                        title={`Reused from ${step.reusedFromRunId}`}
                      >
                        REUSED · $0
                      </span>
                    )}
                  </button>

                  <div className="flex items-center gap-3 text-[10px] data-mono text-ink-faint shrink-0">
                    <span className="flex items-center gap-1">
                      <Clock3 className="w-2.5 h-2.5" />
                      {isReused ? "0ms" : formatStepLatency(step.latencyMs)}
                    </span>
                    <span>${(isReused ? 0 : step.costUsd ?? 0).toFixed(4)}</span>
                    <span>
                      {step.attempts} {t("次", "try")}
                    </span>
                    {!isTrigger && (
                      <button
                        type="button"
                        onClick={() => onForkStep(step)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-phosphor-400/40 bg-phosphor-400/10 text-phosphor-500 hover:bg-phosphor-400/20 font-medium transition-colors"
                      >
                        <GitFork className="w-2.5 h-2.5" />
                        {t("Fork & Replay", "Fork & Replay")}
                      </button>
                    )}
                  </div>
                </div>

                {expanded && (
                  <div className="px-3 pb-2.5 pt-2 border-t border-obsidian-700/70 bg-obsidian-850/50 space-y-2 text-[10px]">
                    <div className="flex flex-wrap gap-x-4 gap-y-1 data-mono text-ink-faint">
                      <span>STATUS: {step.status}</span>
                      {step.reusedFromRunId && (
                        <span className="text-jade">
                          REUSED FROM: {step.reusedFromRunId.slice(0, 10)}
                        </span>
                      )}
                      {step.outputRef && <span>REF: {step.outputRef}</span>}
                    </div>
                    {step.error && (
                      <pre className="p-2 rounded border border-coral/35 bg-coral/10 text-coral whitespace-pre-wrap break-words data-mono">
                        {step.error}
                      </pre>
                    )}
                    {step.output && (
                      <pre className="p-2 rounded border border-obsidian-700 bg-obsidian-900 text-ink overflow-x-auto max-h-40 whitespace-pre-wrap break-words data-mono">
                        {JSON.stringify(step.output, null, 2)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
