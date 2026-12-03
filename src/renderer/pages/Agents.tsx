import { motion } from "framer-motion";
import {
  Bot,
  Zap,
  Eye,
  PencilLine,
  Bell,
  ListPlus,
  Shield,
  ShieldAlert,
  Activity,
  CheckCircle2,
  Clock3,
  Loader2,
  RotateCcw,
  XCircle,
  AlertTriangle,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMissionStore } from "@/store/useMissionStore";
import { relativeTime, shortTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/i18n";
import { isAgentOnline, isVisibleFolder } from "@/lib/missionStats";
import RunTraceWaterfall from "@/components/trace/RunTraceWaterfall";
import type { AgentRunRecord, AgentRunStatus } from "@/types";

export default function Agents() {
  const { locale, text: t } = usePreferences();
  const [searchParams, setSearchParams] = useSearchParams();
  const folders = useMissionStore((s) => s.folders);
  const runtimeVersion = useMissionStore((s) => s.runtimeVersion);
  const selectedRunId = useMissionStore((s) => s.selectedRunId);
  const setSelectedRunId = useMissionStore((s) => s.setSelectedRunId);
  const liveRunStatusByRunId = useMissionStore((s) => s.liveRunStatusByRunId);
  const pendingApprovals = useMissionStore((s) => s.pendingApprovals);
  const openApprovalDrawer = useMissionStore((s) => s.openApprovalDrawer);

  const managedFolders = folders.filter(isVisibleFolder);
  const activeAgents = managedFolders.filter(isAgentOnline);
  const [runs, setRuns] = useState<AgentRunRecord[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [actionRunId, setActionRunId] = useState<string | null>(null);

  const folderNames = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder.name])),
    [folders],
  );

  const loadRuns = useCallback(async () => {
    const api = window.missionConsole;
    if (!api?.getAgentRuns) return;
    setLoadingRuns(true);
    try {
      setRuns(await api.getAgentRuns(null, 50));
    } catch {
      setRuns([]);
    } finally {
      setLoadingRuns(false);
    }
  }, []);

  // Reactive updates via runtimeVersion & onAgentEvent (no 2,000ms polling!)
  useEffect(() => {
    void loadRuns();
  }, [loadRuns, runtimeVersion]);

  useEffect(() => {
    const unsubscribe = window.missionConsole?.onAgentEvent?.(() => void loadRuns());
    return () => {
      unsubscribe?.();
    };
  }, [loadRuns]);

  // Sync URL ?runId= parameter into selectedRunId, or auto-select latest run
  const queryRunId = searchParams.get("runId");
  useEffect(() => {
    if (queryRunId) {
      if (selectedRunId !== queryRunId) {
        setSelectedRunId(queryRunId);
      }
      return;
    }
    if (!selectedRunId && runs.length > 0) {
      setSelectedRunId(runs[0].id);
    }
  }, [queryRunId, runs, selectedRunId, setSelectedRunId]);

  const selectRun = (runId: string) => {
    setSelectedRunId(runId);
    if (searchParams.get("runId") !== runId) {
      setSearchParams({ runId }, { replace: true });
    }
  };

  const selectedRun = useMemo(
    () => runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null,
    [runs, selectedRunId],
  );

  const cancelRun = async (runId: string) => {
    setActionRunId(runId);
    try {
      await window.missionConsole.cancelAgentRun(runId);
      await loadRuns();
    } finally {
      setActionRunId(null);
    }
  };

  const retryRun = async (runId: string) => {
    setActionRunId(runId);
    try {
      const result = await window.missionConsole.retryAgentRun(runId);
      if (!result.ok) window.alert(result.error);
      await loadRuns();
    } finally {
      setActionRunId(null);
    }
  };

  const statusMetaMap: Record<
    AgentRunStatus,
    { label: string; color: string; icon: typeof Clock3 }
  > = {
    queued: { label: t("等待", "QUEUED"), color: "rgb(var(--amber-500))", icon: Clock3 },
    running: { label: t("运行中", "RUNNING"), color: "rgb(var(--phosphor-400))", icon: Loader2 },
    waiting_approval: {
      label: t("待审批", "WAITING APPROVAL"),
      color: "rgb(var(--amber-500))",
      icon: ShieldAlert,
    },
    succeeded: { label: t("成功", "SUCCEEDED"), color: "rgb(var(--jade))", icon: CheckCircle2 },
    failed: { label: t("失败", "FAILED"), color: "rgb(var(--coral))", icon: XCircle },
    cancelled: { label: t("已取消", "CANCELLED"), color: "rgb(var(--ink-faint))", icon: XCircle },
    interrupted: {
      label: t("已中断", "INTERRUPTED"),
      color: "rgb(var(--coral))",
      icon: AlertTriangle,
    },
  };

  const strategies = [
    {
      key: "follow_up",
      label: t("每日跟进", "Daily follow-up"),
      desc: t(
        "检查截止时间与停滞事项，按权限发送应用内提醒。",
        "Check deadlines and stalled work, then send permitted in-app reminders.",
      ),
    },
    {
      key: "material_collect",
      label: t("材料归集", "Material collection"),
      desc: t(
        "检查并整理任务舱内已经挂载的本地材料。",
        "Review and organize local materials already attached to the folder.",
      ),
    },
    {
      key: "progress_sync",
      label: t("进度播报", "Progress digest"),
      desc: t(
        "根据真实待办和时间线生成本地进度摘要。",
        "Create a local progress digest from real todos and timeline entries.",
      ),
    },
    {
      key: "custom",
      label: t("自定义规则", "Custom rule"),
      desc: t(
        "按照已配置的本地工作流执行任务。",
        "Run tasks through a configured local workflow.",
      ),
    },
  ];
  const permissions = [
    { key: "read", label: t("读取", "Read"), icon: Eye },
    { key: "write", label: t("写入", "Write"), icon: PencilLine },
    { key: "notify", label: t("通知", "Notify"), icon: Bell },
    { key: "create_subtask", label: t("建子任务", "Create subtask"), icon: ListPlus },
  ] as const;

  return (
    <div className="p-5 space-y-5 max-w-[1500px] mx-auto">
      {/* 顶部 */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <p className="text-[11px] text-ink-faint mb-1">
            {t("持久执行引擎与步骤追踪", "Durable runtime & step trace waterfall")}
          </p>
          <h1 className="font-display font-semibold text-2xl text-ink">
            Agent <span className="text-ink-faint">{activeAgents.length}</span>
          </h1>
          <p className="text-[12px] text-ink-muted mt-1">
            {t(
              `${activeAgents.length} 个 Agent 在线 · 最近 ${runs.length} 条 Run 记录（实时事件推送）`,
              `${activeAgents.length} Agents online · ${runs.length} recent Run records (event-driven)`,
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {pendingApprovals.length > 0 && (
            <button
              type="button"
              onClick={openApprovalDrawer}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-semibold border border-amber-500/45 bg-amber-500/12 text-amber-500 hover:bg-amber-500/20 transition-colors"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse-dot" />
              <ShieldAlert className="w-3.5 h-3.5" />
              {t(`${pendingApprovals.length} 项待审批`, `${pendingApprovals.length} Pending HITL`)}
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadRuns()}
            disabled={loadingRuns}
            className="btn-ghost disabled:opacity-40"
          >
            <RefreshCw className={cn("w-3 h-3", loadingRuns && "animate-spin")} />
            {t("刷新记录", "Refresh runs")}
          </button>
        </div>
      </div>

      {/* Run 列表 + Run Trace Waterfall 主区 */}
      <div className="grid grid-cols-12 gap-4">
        {/* 左：真实 Agent 运行记录 */}
        <div className="col-span-12 lg:col-span-5 panel flex flex-col h-[560px]">
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/5">
            <div className="flex items-center gap-2">
              <Shield className="w-3.5 h-3.5 text-violet" strokeWidth={1.5} />
              <h3 className="font-display text-[11px] font-semibold text-ink">
                {t("运行记录", "Run history")} · LOCAL DB
              </h3>
            </div>
            <span className="text-[10px] data-mono text-ink-faint">{runs.length} RUNS</span>
          </div>
          <div className="flex-1 overflow-y-auto p-3 space-y-1.5">
            {runs.map((run) => {
              const effectiveStatus = (liveRunStatusByRunId[run.id]?.status ??
                run.status) as AgentRunStatus;
              const statusMeta = statusMetaMap[effectiveStatus] ?? statusMetaMap.queued;
              const StatusIcon = statusMeta.icon;
              const end = run.finishedAt ?? Date.now();
              const duration = run.startedAt ? Math.max(0, end - run.startedAt) : null;
              const isSelected = selectedRun?.id === run.id;

              return (
                <div
                  key={run.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => selectRun(run.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") selectRun(run.id);
                  }}
                  className={cn(
                    "group flex items-start gap-2.5 px-2.5 py-2 border rounded cursor-pointer transition-all",
                    isSelected
                      ? "border-phosphor-400/50 bg-phosphor-400/8"
                      : "border-white/5 hover:border-phosphor-400/25 hover:bg-white/3",
                  )}
                >
                  <StatusIcon
                    className={cn(
                      "mt-0.5 w-3.5 h-3.5 shrink-0",
                      effectiveStatus === "running" && "animate-spin",
                    )}
                    style={{ color: statusMeta.color }}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-[11px] font-medium text-ink leading-snug truncate">
                        {liveRunStatusByRunId[run.id]?.summary ??
                          run.summary ??
                          run.error ??
                          t("等待可用资源", "Waiting for available resources")}
                      </p>
                      <span
                        className="ml-auto text-[9px] data-mono font-semibold shrink-0"
                        style={{ color: statusMeta.color }}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1 text-[9px] data-mono text-ink-faint">
                      <span>{folderNames.get(run.folderId) ?? run.folderId}</span>
                      <span>· {run.source.toUpperCase()}</span>
                      <span>· {shortTime(run.queuedAt)}</span>
                      {duration !== null && <span>· {(duration / 1000).toFixed(1)}s</span>}
                      {run.model && <span>· {run.model}</span>}
                    </div>
                    {run.errorCode && (
                      <p className="mt-1 text-[9px] text-coral/85">
                        {run.errorCode}
                        {run.error ? ` · ${run.error}` : ""}
                      </p>
                    )}
                    <div className="flex gap-3 mt-1.5" onClick={(e) => e.stopPropagation()}>
                      {effectiveStatus === "waiting_approval" && (
                        <button
                          type="button"
                          onClick={openApprovalDrawer}
                          className="text-[9px] text-amber-500 font-semibold hover:underline"
                        >
                          {t("打开审批抽屉", "Open Approval Drawer")}
                        </button>
                      )}
                      {(effectiveStatus === "queued" || effectiveStatus === "running") && (
                        <button
                          type="button"
                          disabled={actionRunId === run.id}
                          onClick={() => void cancelRun(run.id)}
                          className="text-[9px] text-coral hover:underline disabled:opacity-40"
                        >
                          {t("取消", "Cancel")}
                        </button>
                      )}
                      {(effectiveStatus === "failed" ||
                        effectiveStatus === "cancelled" ||
                        effectiveStatus === "interrupted") && (
                        <button
                          type="button"
                          disabled={actionRunId === run.id}
                          onClick={() => void retryRun(run.id)}
                          className="flex items-center gap-1 text-[9px] text-phosphor-600 hover:underline disabled:opacity-40"
                        >
                          <RotateCcw className="w-2.5 h-2.5" /> {t("重试", "Retry")}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
            {runs.length === 0 && (
              <div className="h-full min-h-40 flex items-center justify-center text-center text-[11px] text-ink-faint px-6">
                {t(
                  "暂无 Agent Run。新任务会先进入持久化队列。",
                  "No Agent Runs yet. New work enters the persistent queue first.",
                )}
              </div>
            )}
          </div>
          <div className="px-4 py-2 border-t border-white/5 flex items-center justify-between text-[9px] data-mono text-ink-faint">
            <span className="flex items-center gap-1.5">
              <Activity className="w-2.5 h-2.5 text-jade" strokeWidth={1.5} />
              {t("实时订阅 runtime:event", "Subscribed to runtime:event")}
            </span>
            <span>{t("点击任意 Run 查看瀑布图", "Click a run to inspect trace")}</span>
          </div>
        </div>

        {/* 右：Run Trace Waterfall */}
        <div className="col-span-12 lg:col-span-7 panel flex flex-col h-[560px] overflow-hidden">
          <RunTraceWaterfall
            run={selectedRun}
            folderName={
              selectedRun ? folderNames.get(selectedRun.folderId) ?? selectedRun.folderId : undefined
            }
            onForkedRun={(forkedRun) => {
              selectRun(forkedRun.id);
              void loadRuns();
            }}
          />
        </div>
      </div>

      {/* 下方：Agent 列表 + 策略库 */}
      <div className="grid grid-cols-12 gap-4">
        <div className="col-span-12 lg:col-span-7 panel">
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/5">
            <div className="flex items-center gap-2">
              <span className="w-1.5 h-1.5 rounded-full bg-phosphor-400" />
              <h3 className="font-display text-[11px] font-semibold text-ink">
                {t("Agent 列表", "Agents")}
              </h3>
            </div>
            <span className="text-[9px] data-mono text-ink-faint">
              {activeAgents.length} ACTIVE / {managedFolders.length} TOTAL
            </span>
          </div>
          <div className="p-3 space-y-2">
            {managedFolders.map((f, idx) => {
              const online = isAgentOnline(f);
              const stateLabel = online
                ? "ACTIVE"
                : f.agentConfig.enabled
                  ? f.status.toUpperCase()
                  : "STANDBY";
              return (
                <motion.div
                  key={f.id}
                  initial={{ opacity: 0, x: -8 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: idx * 0.03 }}
                  className={cn(
                    "flex items-center gap-3 px-3 py-2.5 border rounded transition-all",
                    online
                      ? "border-phosphor-400/25 bg-phosphor-400/3"
                      : "border-white/5 opacity-60",
                  )}
                >
                  <div
                    className={cn(
                      "relative w-8 h-8 flex items-center justify-center border rounded shrink-0",
                      online
                        ? "border-phosphor-400/50 bg-phosphor-400/8"
                        : "border-ink-faint/30",
                    )}
                  >
                    <Bot
                      className={cn(
                        "w-3.5 h-3.5",
                        online ? "text-phosphor-400" : "text-ink-faint",
                      )}
                      strokeWidth={1.5}
                    />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-[12px] text-ink truncate">{f.name}</p>
                    <p className="text-[9px] data-mono text-ink-faint mt-0.5">
                      STRATEGY: {f.agentConfig.strategy.toUpperCase()}
                      {f.agentConfig.lastAction &&
                        ` · LAST: ${relativeTime(f.agentConfig.lastAction, locale)}`}
                    </p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {permissions.map((p) => {
                      const on = f.agentConfig.permissions[p.key];
                      return (
                        <span
                          key={p.key}
                          title={p.label}
                          className={cn(
                            "w-5 h-5 flex items-center justify-center border rounded-xs",
                            on
                              ? "border-phosphor-400/30 bg-phosphor-400/5 text-phosphor-400"
                              : "border-white/5 text-ink-faint/40",
                          )}
                        >
                          <p.icon className="w-2.5 h-2.5" strokeWidth={1.5} />
                        </span>
                      );
                    })}
                  </div>
                  <span
                    className={cn(
                      "chip shrink-0",
                      online
                        ? "border-jade/40 text-jade bg-jade/5"
                        : "border-ink-faint/30 text-ink-faint",
                    )}
                  >
                    {stateLabel}
                  </span>
                </motion.div>
              );
            })}
          </div>
        </div>

        {/* 策略库 */}
        <div className="col-span-12 lg:col-span-5 panel">
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/5">
            <div className="flex items-center gap-2">
              <Zap className="w-3 h-3 text-amber-400" strokeWidth={1.5} />
              <h3 className="font-display text-[11px] font-semibold text-ink">
                {t("策略库", "Strategy presets")}
              </h3>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2 p-3">
            {strategies.map((s) => (
              <div key={s.key} className="px-3 py-2.5 border border-white/5 rounded">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[12px] font-medium text-ink">{s.label}</span>
                  <span className="text-[9px] data-mono text-phosphor-400">
                    {managedFolders.filter((folder) => folder.agentConfig.strategy === s.key).length}{" "}
                    {t("个舱体", "folders")}
                  </span>
                </div>
                <p className="text-[10px] text-ink-faint leading-snug">{s.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
