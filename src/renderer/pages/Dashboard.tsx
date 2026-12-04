import { Link } from "react-router-dom";
import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import {
  Activity,
  Plus,
  ChevronRight,
  Gauge,
  ListTodo,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useMissionStore } from "@/store/useMissionStore";
import StatStrip from "@/components/dashboard/StatStrip";
import RouterHealthCard from "@/components/dashboard/RouterHealthCard";
import FocusCard from "@/components/dashboard/FocusCard";
import OverdueRadar from "@/components/dashboard/OverdueRadar";
import AgentFeed from "@/components/dashboard/AgentFeed";
import ProgressRing from "@/components/ui/ProgressRing";
import { shortTime } from "@/lib/format";
import { usePreferences } from "@/i18n";
import { themeAccent } from "@/lib/theme";
import { cn } from "@/lib/utils";
import type { AgentRunRecord } from "@/types";
import {
  activitiesInLast24Hours,
  buildAgentActivities,
  countTodos,
} from "@/lib/missionStats";

export default function Dashboard() {
  const { text: t } = usePreferences();
  const folders = useMissionStore((s) => s.folders);
  const loadFromDb = useMissionStore((s) => s.loadFromDb);
  const loading = useMissionStore((s) => s.loading);
  const [refreshResult, setRefreshResult] = useState<"idle" | "success" | "error">("idle");
  const [refreshError, setRefreshError] = useState("");
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null);
  const visibleFolders = folders.filter((folder) => folder.status !== "archived");
  const activities = activitiesInLast24Hours(buildAgentActivities(visibleFolders));

  // 今日焦点：1 大 + 3 小
  const activeFolders = visibleFolders
    .filter((f) => f.status === "active")
    .sort((a, b) => (a.deadline ?? Infinity) - (b.deadline ?? Infinity));
  const hero = activeFolders[0];
  const minis = activeFolders.slice(1, 4);

  // 全局进度
  const todoCounts = visibleFolders.reduce(
    (total, folder) => {
      const folderCounts = countTodos(folder.todos);
      return { total: total.total + folderCounts.total, done: total.done + folderCounts.done };
    },
    { total: 0, done: 0 },
  );
  const totalTodos = todoCounts.total;
  const doneTodos = todoCounts.done;
  const globalProgress = Math.round((doneTodos / Math.max(totalTodos, 1)) * 100);

  // 分舱进度段
  const segments = activeFolders.slice(0, 6).map((f) => ({
    value: f.progress,
    color: themeAccent(f.coverColor),
  }));

  const refreshData = async () => {
    setRefreshResult("idle");
    setRefreshError("");
    const result = await loadFromDb();
    if ("error" in result) {
      setRefreshResult("error");
      setRefreshError(result.error);
    } else {
      setRefreshResult("success");
      setLastRefreshedAt(Date.now());
    }
  };

  return (
    <div className="p-5 space-y-4 max-w-[1400px] mx-auto">
      {/* 顶部欢迎条 */}
      <motion.div
        initial={{ opacity: 0, y: -6 }}
        animate={{ opacity: 1, y: 0 }}
        className="flex items-center justify-between gap-4 flex-wrap"
      >
        <div>
          <p className="text-[11px] text-ink-faint mb-1">
            {t("今日概览", "Today’s overview")} · {shortTime(Date.now())}
          </p>
          <h1 className="font-display font-semibold text-2xl text-ink">
            {t("指挥中心", "Command center")}
          </h1>
          <p className="text-[12px] text-ink-muted mt-1">
            {t(
              `当前 ${activeFolders.length} 个舱体活跃，过去 24 小时有 ${activities.length} 条 Agent 运行记录。建议优先处理今日截止事项。`,
              `${activeFolders.length} active folders and ${activities.length} Agent events in the last 24 hours. Prioritize today's deadlines.`,
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex flex-col items-end gap-1">
            <button type="button" onClick={() => void refreshData()} disabled={loading} className="btn-ghost disabled:opacity-50">
              <RefreshCw className={cn("w-3 h-3", loading && "animate-spin")} strokeWidth={1.5} />
              {loading ? t("正在刷新", "Refreshing") : t("刷新数据", "Refresh data")}
            </button>
            <span className={cn("text-[9px] data-mono", refreshResult === "error" ? "text-coral" : "text-ink-faint")}>
              {refreshResult === "error"
                ? refreshError || t("刷新失败，请重试", "Refresh failed; try again")
                : refreshResult === "success" && lastRefreshedAt
                  ? t(`已刷新 · ${shortTime(lastRefreshedAt)}`, `Refreshed · ${shortTime(lastRefreshedAt)}`)
                  : t("读取本地数据库", "Reads the local database")}
            </span>
          </div>
          <Link to="/folders?create=1" className="btn-phosphor">
            <Plus className="w-3 h-3" strokeWidth={2} />
            {t("新建舱体", "New folder")}
          </Link>
        </div>
      </motion.div>

      {/* 统计条 */}
      <StatStrip folders={visibleFolders} activities={activities} />

      {/* Phase 2: 模型路由健康与预算遥测 */}
      <RouterHealthCard />

      {/* 主网格：今日焦点（左大）+ 进度环 + 逾期雷达 */}
      <div className="grid grid-cols-12 gap-4">
        {/* 今日焦点 */}
        <div className="col-span-12 lg:col-span-7 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ListTodo className="w-3.5 h-3.5 text-phosphor-400" strokeWidth={1.5} />
              <h2 className="font-display text-[12px] font-semibold text-ink">
                {t("今日焦点", "Today’s focus")}
              </h2>
            </div>
            <Link
              to="/folders"
              className="flex items-center gap-1 text-[10px] data-mono text-ink-faint hover:text-phosphor-400 transition-colors"
            >
              {t("查看全部", "View all")} <ChevronRight className="w-3 h-3" strokeWidth={1.5} />
            </Link>
          </div>

          {hero && (
            <div className="min-h-[210px]">
              <FocusCard folder={hero} variant="hero" />
            </div>
          )}

          {!hero && (
            <div className="panel min-h-[380px] flex flex-col items-center justify-center text-center px-6">
              <div className="w-10 h-10 rounded bg-obsidian-850 border border-obsidian-700 flex items-center justify-center mb-3">
                <ListTodo className="w-4 h-4 text-ink-faint" strokeWidth={1.75} />
              </div>
              <p className="text-[13px] font-medium text-ink">
                {t("今天还没有需要处理的任务", "Nothing needs attention today")}
              </p>
              <p className="text-[11px] text-ink-faint mt-1 mb-4">
                {t("新建任务舱后，近期事项会显示在这里", "Upcoming work will appear here after you create a folder")}
              </p>
              <Link to="/folders?create=1" className="btn-ghost">
                <Plus className="w-3 h-3" strokeWidth={2} />
                {t("新建任务舱", "New folder")}
              </Link>
            </div>
          )}

          {minis.length > 0 && (
            <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
              {minis.map((f) => (
                <div key={f.id} className="h-[150px]">
                  <FocusCard folder={f} variant="mini" />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 右侧：进度环 + 逾期雷达 */}
        <div className="col-span-12 lg:col-span-5 grid grid-rows-2 gap-4">
          {/* 进度环 */}
          <div className="panel p-5 flex items-center gap-6">
            <div className="absolute top-0 left-8% right-8% h-px" />
            <div className="flex items-center gap-6 w-full">
              <ProgressRing
                progress={globalProgress}
                size={140}
                stroke={10}
                segments={segments}
                showLabel={false}
              />
              <div className="flex-1">
                <div className="flex items-center gap-2 mb-1">
                  <Gauge className="w-3.5 h-3.5 text-phosphor-400" strokeWidth={1.5} />
                  <h3 className="font-display text-[11px] font-semibold text-ink">
                    {t("全部任务舱待办进度", "Todo progress across folders")}
                  </h3>
                </div>
                <div className="flex items-baseline gap-2 mb-3">
                  <span className="font-display font-semibold text-4xl text-ink data-mono leading-none">
                    {globalProgress}
                    <span className="text-xl">%</span>
                  </span>
                  <span className="text-[10px] data-mono text-ink-faint">
                    {doneTodos}/{totalTodos} TODOS
                  </span>
                </div>
                <p className="text-[9px] leading-relaxed text-ink-faint mb-2">
                  {t("按所有未归档任务舱的待办计算，不代表 Agent 正在运行。", "Calculated from todos in all unarchived folders; it does not indicate that an Agent is running.")}
                </p>
                <div className="space-y-1">
                  {activeFolders.slice(0, 4).map((f) => (
                    <Link
                      key={f.id}
                      to={`/folders/${f.id}`}
                      className="flex items-center gap-2 text-[10px] hover:bg-white/3 px-1 py-0.5 transition-colors"
                    >
                      <span
                        className="w-1.5 h-1.5 shrink-0"
                        style={{ background: themeAccent(f.coverColor) }}
                      />
                      <span className="flex-1 text-ink-muted truncate">{f.name}</span>
                      <span className="data-mono text-ink-faint">{f.progress}%</span>
                    </Link>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* 逾期雷达 */}
          <div className="panel">
            <OverdueRadar folders={folders} />
          </div>
        </div>
      </div>

      {/* Agent 活动流 + HITL 待审批队列 & 活跃 Runtime 概览 */}
      <div className="grid grid-cols-12 gap-4">
        <div className="col-span-12 lg:col-span-7 panel h-[340px]">
          <AgentFeed activities={activities} />
        </div>
        <div className="col-span-12 lg:col-span-5 panel h-[340px] flex flex-col overflow-hidden">
          <RuntimeAndHitlOverview />
        </div>
      </div>
    </div>
  );
}

function RuntimeAndHitlOverview() {
  const { text: t } = usePreferences();
  const pendingApprovals = useMissionStore((s) => s.pendingApprovals);
  const openApprovalDrawer = useMissionStore((s) => s.openApprovalDrawer);
  const runtimeVersion = useMissionStore((s) => s.runtimeVersion);
  const liveRunStatusByRunId = useMissionStore((s) => s.liveRunStatusByRunId);
  const folders = useMissionStore((s) => s.folders);
  const [recentRuns, setRecentRuns] = useState<AgentRunRecord[]>([]);

  useEffect(() => {
    let disposed = false;
    const api = window.missionConsole;
    if (!api?.getAgentRuns) return;
    void api
      .getAgentRuns(null, 8)
      .then((list) => {
        if (!disposed) setRecentRuns(list);
      })
      .catch(() => {
        if (!disposed) setRecentRuns([]);
      });
    return () => {
      disposed = true;
    };
  }, [runtimeVersion]);

  const folderNameById = new Map(folders.map((folder) => [folder.id, folder.name]));
  const runningCount = recentRuns.filter((run) => {
    const status = liveRunStatusByRunId[run.id]?.status ?? run.status;
    return status === "running" || status === "queued";
  }).length;

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="px-4 py-3 border-b border-obsidian-700 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {pendingApprovals.length > 0 ? (
            <ShieldAlert className="w-3.5 h-3.5 text-amber-500 shrink-0" />
          ) : (
            <Activity className="w-3.5 h-3.5 text-phosphor-400 shrink-0" />
          )}
          <h3 className="font-display text-[11px] font-semibold text-ink truncate">
            {t("HITL 待审批队列 & 活跃 Runtime", "HITL Approvals & Active Runtime")}
          </h3>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={openApprovalDrawer}
            className={cn(
              "text-[10px] data-mono px-2 py-0.5 rounded border transition-colors",
              pendingApprovals.length > 0
                ? "border-amber-500/45 bg-amber-500/12 text-amber-500 font-semibold hover:bg-amber-500/20"
                : "border-obsidian-700 text-ink-muted hover:text-ink",
            )}
          >
            {t("审批抽屉", "HITL")} ({pendingApprovals.length})
          </button>
          <Link
            to="/agents"
            className="text-[10px] data-mono text-ink-faint hover:text-phosphor-400"
          >
            {t("追踪", "Traces")} →
          </Link>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
        {/* HITL Queue Strip */}
        <div
          className={cn(
            "rounded border p-2.5 space-y-2",
            pendingApprovals.length > 0
              ? "border-amber-500/40 bg-amber-500/8"
              : "border-obsidian-700 bg-obsidian-850/50",
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {pendingApprovals.length > 0 ? (
                <>
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse-dot" />
                  <span className="text-[11px] font-semibold text-amber-500">
                    {t(
                      `${pendingApprovals.length} 项高风险操作等待人工审批`,
                      `${pendingApprovals.length} pending HITL approval(s)`,
                    )}
                  </span>
                </>
              ) : (
                <>
                  <ShieldCheck className="w-3.5 h-3.5 text-jade" />
                  <span className="text-[11px] font-medium text-ink-muted">
                    {t("审批队列空闲 · 无阻塞操作", "Approval queue clear")}
                  </span>
                </>
              )}
            </div>
            {pendingApprovals.length > 0 && (
              <button
                type="button"
                onClick={openApprovalDrawer}
                className="text-[10px] font-semibold text-amber-500 hover:underline"
              >
                {t("立即处理 →", "Review →")}
              </button>
            )}
          </div>

          {pendingApprovals.slice(0, 2).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={openApprovalDrawer}
              className="w-full text-left flex items-center gap-2 px-2 py-1.5 rounded bg-obsidian-800 border border-obsidian-700 hover:border-amber-500/50 transition-colors"
            >
              <span
                className={cn(
                  "px-1.5 py-0.5 rounded text-[9px] data-mono font-semibold shrink-0",
                  item.riskTier === "T3"
                    ? "bg-coral/12 text-coral border border-coral/35"
                    : "bg-amber-500/12 text-amber-500 border border-amber-500/35",
                )}
              >
                {item.riskTier}
              </span>
              <span className="text-[11px] data-mono text-ink font-medium truncate">
                {item.toolName}
              </span>
              <span className="text-[10px] text-ink-faint truncate flex-1">
                {item.previewText}
              </span>
            </button>
          ))}
        </div>

        {/* Active / Recent Runs */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[10px] data-mono text-ink-faint">
            <span>
              {t("最近 Runtime 执行", "Recent Runtime Runs")}
              {runningCount > 0 ? ` · ${runningCount} ACTIVE` : ""}
            </span>
            <Link to="/integrations?tab=mcp" className="hover:text-phosphor-500">
              MCP Servers →
            </Link>
          </div>

          {recentRuns.length === 0 ? (
            <div className="py-6 text-center rounded border border-dashed border-obsidian-700 text-[11px] text-ink-faint">
              {t(
                "暂无持久化 Agent Run。可在任务舱中手动触发或启用心跳调度。",
                "No persisted Agent Runs yet. Trigger a run from a folder or enable heartbeat scheduling.",
              )}
            </div>
          ) : (
            recentRuns.slice(0, 4).map((run) => {
              const status = liveRunStatusByRunId[run.id]?.status ?? run.status;
              return (
                <Link
                  key={run.id}
                  to={`/agents?runId=${run.id}`}
                  className="flex items-center gap-2.5 px-2.5 py-1.5 rounded border border-obsidian-700 hover:border-phosphor-400/40 bg-obsidian-800 transition-colors"
                >
                  <span
                    className={cn(
                      "w-1.5 h-1.5 rounded-full shrink-0",
                      status === "succeeded"
                        ? "bg-jade"
                        : status === "running"
                          ? "bg-phosphor-400 animate-pulse-dot"
                          : status === "waiting_approval"
                            ? "bg-amber-500 animate-pulse-dot"
                            : status === "failed" || status === "interrupted"
                              ? "bg-coral"
                              : "bg-ink-faint",
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] text-ink truncate">
                      {folderNameById.get(run.folderId) ?? run.folderId}
                    </p>
                    <p className="text-[9px] text-ink-faint truncate">
                      {run.summary ?? run.error ?? run.source}
                    </p>
                  </div>
                  <span className="text-[9px] data-mono uppercase text-ink-muted shrink-0">
                    {status}
                  </span>
                  <span className="text-[9px] data-mono text-ink-faint shrink-0">
                    {shortTime(run.queuedAt)}
                  </span>
                </Link>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
