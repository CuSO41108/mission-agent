import { useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  AlertTriangle,
  Check,
  CheckCheck,
  Edit3,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Wallet,
  X,
  XCircle,
} from "lucide-react";
import { useMissionStore } from "@/store/useMissionStore";
import { usePreferences } from "@/i18n";
import { relativeTime, shortTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ApprovalRequestRecord } from "@/types";

function formatProposedArgs(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw || "{}";
  }
}

function validateArgsJson(text: string): {
  valid: boolean;
  value?: Record<string, unknown>;
  error?: string;
} {
  const trimmed = text.trim();
  if (!trimmed) {
    return { valid: true, value: {} };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        valid: false,
        error: "Arguments must be a JSON object ({ ... })",
      };
    }
    return { valid: true, value: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

interface ApprovalCardProps {
  approval: ApprovalRequestRecord;
}

function ApprovalCard({ approval }: ApprovalCardProps) {
  const { locale, text: t } = usePreferences();
  const resolveApproval = useMissionStore((s) => s.resolveApproval);
  const resolving = useMissionStore((s) => Boolean(s.resolvingApprovalIds[approval.id]));
  const driftWarning = useMissionStore((s) =>
    s.driftWarning?.approvalId === approval.id ? s.driftWarning : null,
  );
  const clearDriftWarning = useMissionStore((s) => s.clearDriftWarning);

  const initialFormatted = useMemo(
    () => formatProposedArgs(approval.proposedArgsJson),
    [approval.proposedArgsJson],
  );

  const [argsDraft, setArgsDraft] = useState(initialFormatted);
  const [decisionNote, setDecisionNote] = useState("");
  const [abortRun, setAbortRun] = useState(false);

  useEffect(() => {
    setArgsDraft(initialFormatted);
  }, [initialFormatted]);

  const validation = useMemo(() => validateArgsJson(argsDraft), [argsDraft]);
  const argsModified = argsDraft.trim() !== initialFormatted.trim();
  const isT3 = approval.riskTier === "T3";
  const needsReconciliation = approval.reasonCode === "UNCERTAIN_SIDE_EFFECT_ON_CRASH";
  const isBudgetExceeded = approval.reasonCode === "BUDGET_EXCEEDED";

  const handleApprove = async () => {
    await resolveApproval(approval.id, {
      action: "approve",
      decisionNote: decisionNote.trim() || undefined,
    });
  };

  const handleEditAndApprove = async () => {
    if (!validation.valid || !validation.value) return;
    await resolveApproval(approval.id, {
      action: "approve",
      editedArgs: validation.value,
      decisionNote: decisionNote.trim() || undefined,
    });
  };

  const handleReject = async () => {
    await resolveApproval(approval.id, {
      action: "reject",
      decisionNote: decisionNote.trim() || undefined,
      abortRun,
    });
  };

  const handleMarkExternallyCompleted = async () => {
    await resolveApproval(approval.id, {
      action: "mark_externally_completed",
      decisionNote:
        decisionNote.trim() ||
        t("人工核实外部系统已完成该副作用操作", "Verified externally completed by operator"),
    });
  };

  const handleForceOverrideDrift = async () => {
    if (!driftWarning) return;
    await resolveApproval(approval.id, {
      ...driftWarning.pendingDecision,
      forceOverrideEtag: true,
    });
  };

  return (
    <article
      className={cn(
        "border rounded bg-obsidian-800 p-4 space-y-3 transition-colors",
        isT3 ? "border-coral/40" : "border-amber-500/35",
      )}
    >
      {/* Risk Tier + Meta Row */}
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span
            className={cn(
              "chip font-semibold data-mono",
              isT3
                ? "border-coral/40 bg-coral/10 text-coral"
                : "border-amber-500/40 bg-amber-500/10 text-amber-500",
            )}
          >
            {isT3
              ? t("T3 · 高危 / 崩溃不确定态", "T3 · Destructive / Crash Uncertain")
              : t("T2 · 外部副作用", "T2 · External Side Effect")}
          </span>
          <span className="chip border-obsidian-700 bg-obsidian-850 text-ink-muted data-mono">
            {approval.sourceType === "workflow_run" ? "WORKFLOW" : "AGENT"} ·{" "}
            {approval.runId.slice(0, 8)}
          </span>
        </div>
        <span className="text-[10px] data-mono text-ink-faint">
          {shortTime(approval.createdAt)} · {relativeTime(approval.createdAt, locale)}
        </span>
      </div>

      {/* Dedicated Reason Code Callout */}
      {needsReconciliation && (
        <div className="rounded border border-coral/40 bg-coral/8 px-3 py-2.5 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-coral shrink-0 mt-0.5" />
          <div className="min-w-0 space-y-1">
            <p className="text-[11px] font-semibold text-coral">
              {t(
                "外部执行结果未知，请先核对",
                "External outcome unknown — verify before retrying",
              )}
            </p>
            <p className="text-[11px] text-ink-muted leading-relaxed">
              {t(
                "请先核查外部系统。若已生效，请点「标记外部已完成」。仅在确认未生效后选择重试，避免重复执行。",
                "Verify the external target first. Mark the operation externally completed if it succeeded. Retry only after confirming it did not take effect.",
              )}
            </p>
          </div>
        </div>
      )}

      {isBudgetExceeded && (
        <div className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 flex items-start gap-2.5">
          <Wallet className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
          <div className="min-w-0 space-y-1">
            <p className="text-[11px] font-semibold text-amber-500">
              {t("预算上限拦截 · BUDGET_EXCEEDED", "Budget Cap Reached · BUDGET_EXCEEDED")}
            </p>
            <p className="text-[11px] text-ink-muted leading-relaxed">
              {t(
                "当前任务舱已触发成本/Token 预算保护阈值。确认继续将放行本次调用，拒绝可终止或跳过后续执行。",
                "This folder has reached its configured token/cost budget cap. Approving authorizes this step to proceed; rejecting skips or aborts.",
              )}
            </p>
          </div>
        </div>
      )}

      {!needsReconciliation && !isBudgetExceeded && (
        <div className="flex items-center gap-2 text-[10px] data-mono text-ink-faint">
          <span className="px-1.5 py-0.5 rounded bg-obsidian-850 border border-obsidian-700 text-ink-muted">
            {approval.reasonCode}
          </span>
          <span>STEP: {approval.stepId}</span>
          <span>ITER: {approval.iteration}</span>
          {approval.expiresAt && (
            <span className="ml-auto text-amber-500">
              {t("过期", "Expires")} {relativeTime(approval.expiresAt, locale)}
            </span>
          )}
        </div>
      )}

      {/* Tool Name + Preview */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-medium text-ink-faint">
            {t("目标工具", "Target tool")}
          </span>
          <span className="text-[11px] data-mono font-semibold text-phosphor-500">
            {approval.toolName}
          </span>
        </div>
        <div className="rounded border border-obsidian-700 bg-obsidian-850 px-3 py-2 text-[11px] text-ink leading-relaxed whitespace-pre-wrap break-words">
          {approval.previewText || t("无预览摘要", "No preview summary")}
        </div>
      </div>

      {/* Editable JSON Arguments */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label className="text-[10px] font-medium text-ink-faint">
            {t("调用参数 (JSON，可编辑后批准)", "Tool arguments (JSON, editable before approval)")}
          </label>
          {argsModified && (
            <button
              type="button"
              onClick={() => setArgsDraft(initialFormatted)}
              className="flex items-center gap-1 text-[10px] text-ink-faint hover:text-ink transition-colors"
            >
              <RotateCcw className="w-2.5 h-2.5" />
              {t("恢复原参数", "Reset")}
            </button>
          )}
        </div>
        <textarea
          value={argsDraft}
          onChange={(e) => setArgsDraft(e.target.value)}
          disabled={resolving}
          rows={5}
          spellCheck={false}
          className={cn(
            "w-full px-3 py-2 rounded border bg-obsidian-900 text-[11px] data-mono text-ink leading-relaxed resize-y",
            validation.valid
              ? "border-obsidian-700 focus:border-phosphor-400"
              : "border-coral focus:border-coral",
          )}
        />
        {!validation.valid && (
          <p className="text-[10px] text-coral data-mono">
            {t("JSON 语法错误：", "JSON syntax error: ")}
            {validation.error}
          </p>
        )}
      </div>

      {/* Optional Decision Note + Abort Run Toggle */}
      <div className="space-y-2">
        <input
          type="text"
          value={decisionNote}
          onChange={(e) => setDecisionNote(e.target.value)}
          disabled={resolving}
          placeholder={t("审批备注（可选，写入审计与拒绝说明）", "Decision note (optional)")}
          className="input text-[11px]"
        />
        <label className="inline-flex items-center gap-2 text-[11px] text-ink-muted cursor-pointer select-none">
          <input
            type="checkbox"
            checked={abortRun}
            onChange={(e) => setAbortRun(e.target.checked)}
            disabled={resolving}
            className="rounded border-obsidian-600"
          />
          {t("拒绝时中止整个运行（abortRun）", "Abort entire run on reject (abortRun)")}
        </label>
      </div>

      {/* OCC State Drift Warning Banner */}
      {driftWarning && (
        <div className="rounded border border-amber-500/50 bg-amber-500/10 p-3 space-y-2">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-[11px] font-semibold text-amber-500">
                {t(
                  "状态漂移警告 · APPROVAL_STATE_DRIFT",
                  "State Drift Detected · APPROVAL_STATE_DRIFT",
                )}
              </p>
              <p className="text-[11px] text-ink leading-relaxed">
                {driftWarning.drift?.summary || driftWarning.error}
              </p>
              {driftWarning.drift && (
                <div className="text-[10px] data-mono text-ink-muted space-y-0.5">
                  <div>
                    ETag: {driftWarning.drift.expectedEtag?.slice(0, 12) ?? "none"} →{" "}
                    {driftWarning.drift.actualEtag?.slice(0, 12) ?? "none"}
                  </div>
                  {driftWarning.drift.changedFields?.length ? (
                    <div>
                      {t("变更字段：", "Changed: ")}
                      {driftWarning.drift.changedFields.join(", ")}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              disabled={resolving}
              onClick={() => void handleForceOverrideDrift()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-[11px] font-semibold bg-amber-500 text-white hover:bg-amber-600 transition-colors disabled:opacity-40"
            >
              {resolving ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <CheckCheck className="w-3.5 h-3.5" />
              )}
              {t("确认覆盖并恢复 · Confirm Override & Resume", "Confirm Override & Resume")}
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={clearDriftWarning}
              className="btn-ghost text-[11px]"
            >
              {t("取消", "Dismiss")}
            </button>
          </div>
        </div>
      )}

      {/* Action Buttons */}
      <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-obsidian-700">
        <button
          type="button"
          disabled={resolving}
          onClick={() => void handleApprove()}
          className="btn-phosphor disabled:opacity-40"
        >
          {resolving ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Check className="w-3.5 h-3.5" />
          )}
          {needsReconciliation ? t("确认未生效并重试", "Confirm Not Completed & Retry") : t("批准并恢复", "Approve & Resume")}
        </button>

        <button
          type="button"
          disabled={resolving || !validation.valid}
          onClick={() => void handleEditAndApprove()}
          className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-amber-500/40 bg-amber-500/10 text-amber-500 hover:bg-amber-500/15 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Edit3 className="w-3.5 h-3.5" />
          {needsReconciliation ? t("确认未生效，修改并重试", "Confirm Not Completed, Edit & Retry") : t("编辑参数并批准", "Edit Args & Approve")}
        </button>

        {(isT3 || needsReconciliation) && (
          <button
            type="button"
            disabled={resolving}
            onClick={() => void handleMarkExternallyCompleted()}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-jade/40 bg-jade/10 text-jade hover:bg-jade/15 transition-colors disabled:opacity-40"
          >
            <CheckCheck className="w-3.5 h-3.5" />
            {t("标记外部已完成", "Mark Externally Completed")}
          </button>
        )}

        <button
          type="button"
          disabled={resolving}
          onClick={() => void handleReject()}
          className="btn-coral ml-auto disabled:opacity-40"
        >
          <XCircle className="w-3.5 h-3.5" />
          {t("拒绝", "Reject")}
        </button>
      </div>
    </article>
  );
}

export default function ApprovalDrawer() {
  const { text: t } = usePreferences();
  const open = useMissionStore((s) => s.approvalDrawerOpen);
  const closeApprovalDrawer = useMissionStore((s) => s.closeApprovalDrawer);
  const pendingApprovals = useMissionStore((s) => s.pendingApprovals);
  const loadingApprovals = useMissionStore((s) => s.loadingApprovals);
  const loadPendingApprovals = useMissionStore((s) => s.loadPendingApprovals);
  const approvalError = useMissionStore((s) => s.approvalError);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeApprovalDrawer();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, closeApprovalDrawer]);

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={closeApprovalDrawer}
            className="fixed inset-0 z-40 bg-obsidian-950/55 backdrop-blur-[2px]"
          />
          <motion.aside
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.22, ease: "easeOut" }}
            role="dialog"
            aria-label={t("人工审批抽屉", "HITL Approval Drawer")}
            className="fixed inset-y-0 right-0 z-50 w-full max-w-[540px] flex flex-col border-l border-obsidian-700 bg-obsidian-900 shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-obsidian-700 bg-obsidian-800 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={cn(
                    "w-8 h-8 rounded border flex items-center justify-center shrink-0",
                    pendingApprovals.length > 0
                      ? "border-amber-500/40 bg-amber-500/10 text-amber-500"
                      : "border-jade/35 bg-jade/10 text-jade",
                  )}
                >
                  {pendingApprovals.length > 0 ? (
                    <ShieldAlert className="w-4 h-4" />
                  ) : (
                    <ShieldCheck className="w-4 h-4" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="font-display font-semibold text-[14px] text-ink truncate">
                      {t("人工审批队列", "HITL Approvals")}
                    </h2>
                    <span
                      className={cn(
                        "px-1.5 py-0.5 rounded text-[10px] data-mono font-semibold",
                        pendingApprovals.length > 0
                          ? "bg-amber-500/15 text-amber-500 border border-amber-500/30"
                          : "bg-obsidian-850 text-ink-faint border border-obsidian-700",
                      )}
                    >
                      {pendingApprovals.length} {t("待处理", "PENDING")}
                    </span>
                  </div>
                  <p className="text-[11px] text-ink-faint mt-0.5">
                    {t(
                      "高风险工具调用、预算上限与崩溃恢复对账均在此显式审批",
                      "Explicit operator review for T2/T3 side effects, budget caps, and crash reconciliation",
                    )}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void loadPendingApprovals()}
                  disabled={loadingApprovals}
                  title={t("刷新审批队列", "Refresh pending approvals")}
                  className="btn-icon disabled:opacity-40"
                >
                  <RefreshCw className={cn("w-3.5 h-3.5", loadingApprovals && "animate-spin")} />
                </button>
                <button
                  type="button"
                  onClick={closeApprovalDrawer}
                  title={t("关闭", "Close")}
                  className="btn-icon"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Global Error Banner */}
            {approvalError && (
              <div className="mx-5 mt-3 rounded border border-coral/35 bg-coral/10 px-3 py-2 text-[11px] text-coral flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="break-words">{approvalError}</span>
              </div>
            )}

            {/* Approval Cards */}
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {loadingApprovals && pendingApprovals.length === 0 ? (
                <div className="h-48 flex items-center justify-center gap-2 text-[12px] text-ink-faint">
                  <Loader2 className="w-4 h-4 animate-spin text-phosphor-400" />
                  {t("正在加载待审批队列…", "Loading pending approvals…")}
                </div>
              ) : pendingApprovals.length === 0 ? (
                <div className="h-64 flex flex-col items-center justify-center text-center px-6 border border-dashed border-obsidian-700 rounded bg-obsidian-800/50">
                  <div className="w-10 h-10 rounded border border-jade/30 bg-jade/10 flex items-center justify-center mb-3">
                    <ShieldCheck className="w-5 h-5 text-jade" />
                  </div>
                  <p className="text-[13px] font-medium text-ink">
                    {t("当前没有待审批事项", "No pending approvals")}
                  </p>
                  <p className="text-[11px] text-ink-faint mt-1 max-w-xs leading-relaxed">
                    {t(
                      "当 Agent 或工作流触发 T2 外部副作用、T3 高危操作或崩溃不确定态时，审批请求会实时推送到这里。",
                      "When an Agent or workflow triggers a T2/T3 side effect or crash recovery check, requests appear here in real time.",
                    )}
                  </p>
                </div>
              ) : (
                pendingApprovals.map((approval) => (
                  <ApprovalCard key={approval.id} approval={approval} />
                ))
              )}
            </div>

            {/* Footer */}
            <div className="px-5 py-3 border-t border-obsidian-700 bg-obsidian-800 text-[10px] data-mono text-ink-faint flex items-center justify-between shrink-0">
              <span>{t("释放锁 + OCC ETag 乐观校验", "Lock-free wait + OCC ETag verification")}</span>
              <span>ESC {t("关闭", "to close")}</span>
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
