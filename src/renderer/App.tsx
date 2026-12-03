import { Component, type ErrorInfo, type ReactNode, useEffect } from "react";
import { HashRouter as Router, Routes, Route } from "react-router-dom";
import AppShell from "@/components/layout/AppShell";
import Dashboard from "@/pages/Dashboard";
import Folders from "@/pages/Folders";
import FolderDetail from "@/pages/FolderDetail";
import Integrations from "@/pages/Integrations";
import Workflow from "@/pages/Workflow";
import Agents from "@/pages/Agents";
import Settings from "@/pages/Settings";
import { useMissionStore } from "@/store/useMissionStore";
import { PreferencesProvider } from "@/i18n";

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[AppErrorBoundary]", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="min-h-screen bg-obsidian-950 text-ink flex items-center justify-center p-6">
        <div className="max-w-lg w-full border border-coral/40 bg-obsidian-850 rounded-lg p-5 space-y-3">
          <h2 className="text-sm font-semibold text-coral">页面渲染异常</h2>
          <p className="text-xs text-ink-muted break-words">
            {this.state.error.message || "未知渲染错误"}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                this.setState({ error: null });
                window.location.hash = "#/";
              }}
              className="btn-primary text-xs"
            >
              返回仪表盘
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="btn-ghost text-xs"
            >
              重新加载页面
            </button>
          </div>
        </div>
      </div>
    );
  }
}

const TERMINAL_OR_PAUSE_STATUSES = new Set<string>([
  "waiting_approval",
  "succeeded",
  "success",
  "failed",
  "cancelled",
  "interrupted",
  "skipped",
]);

export default function App() {
  const loadFromDb = useMissionStore((s) => s.loadFromDb);
  const loadPendingApprovals = useMissionStore((s) => s.loadPendingApprovals);
  const refreshFolders = useMissionStore((s) => s.refreshFolders);
  const refreshWorkflows = useMissionStore((s) => s.refreshWorkflows);
  const pushNotification = useMissionStore((s) => s.pushNotification);
  const applyRuntimeEvent = useMissionStore((s) => s.applyRuntimeEvent);
  const applyApprovalEvent = useMissionStore((s) => s.applyApprovalEvent);
  const applyContextEvent = useMissionStore((s) => s.applyContextEvent);

  useEffect(() => {
    void loadFromDb();
    void loadPendingApprovals();
  }, [loadFromDb, loadPendingApprovals]);

  useEffect(() => {
    const api = window.missionConsole;
    if (!api) return;

    const unsubscribeAgent = api.onAgentEvent?.((payload) => {
      if (!payload || typeof payload !== "object") return;
      const event = payload as {
        type?: string;
        folderId?: string;
        title?: string;
        body?: string;
        error?: string;
        results?: Array<{ folderId?: string }>;
      };
      const ids = event.folderId
        ? [event.folderId]
        : event.results?.flatMap((result) => (result.folderId ? [result.folderId] : [])) ?? [];
      if (ids.length) void refreshFolders(ids);
      if (event.type === "agent_notification" && event.title) {
        pushNotification({
          type: "info",
          title: event.title,
          body: event.body,
          folderId: event.folderId,
          source: "agent",
        });
      }
      if ((event.type === "agent_error" || event.type === "heartbeat_error") && event.error) {
        pushNotification({
          type: "error",
          title: "Agent 执行失败",
          body: event.error,
          folderId: event.folderId,
          source: "agent",
        });
      }
    });

    const unsubscribeWorkflow = api.onWorkflowEvent?.((payload) => {
      if (!payload || typeof payload !== "object") return;
      const event = payload as {
        type?: string;
        folderIds?: string[];
        folderId?: string | null;
        title?: string;
        body?: string;
      };
      void refreshWorkflows();
      if (event.folderIds?.length) void refreshFolders(event.folderIds);
      if (event.type === "notification" && event.title) {
        pushNotification({
          type: "info",
          title: event.title,
          body: event.body,
          folderId: event.folderId ?? undefined,
          source: "system",
        });
      }
    });

    const unsubscribeRuntime = api.onRuntimeEvent?.((event) => {
      if (!event || typeof event !== "object") return;
      applyRuntimeEvent(event);
      applyApprovalEvent(event);

      if (event.type === "approval_required") {
        pushNotification({
          type: "warn",
          title: `需要人工审批 · ${event.approval.toolName}`,
          body: event.approval.previewText,
          folderId: event.folderId ?? undefined,
          source: "agent",
        });
        return;
      }

      if (event.type === "run_status_changed" && TERMINAL_OR_PAUSE_STATUSES.has(event.status)) {
        if (event.folderId) {
          void refreshFolders([event.folderId]);
        }
        if (event.runKind === "workflow") {
          void refreshWorkflows();
        }
      }
    });

    const unsubscribeContext = api.onContextEvent?.((event) => {
      if (!event || typeof event !== "object") return;
      applyContextEvent(event);
    });

    return () => {
      unsubscribeAgent?.();
      unsubscribeWorkflow?.();
      unsubscribeRuntime?.();
      unsubscribeContext?.();
    };
  }, [
    applyApprovalEvent,
    applyContextEvent,
    applyRuntimeEvent,
    pushNotification,
    refreshFolders,
    refreshWorkflows,
  ]);

  return (
    <AppErrorBoundary>
      <PreferencesProvider>
        <Router>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/" element={<Dashboard />} />
              <Route path="/folders" element={<Folders />} />
              <Route path="/folders/:id" element={<FolderDetail />} />
              <Route path="/integrations" element={<Integrations />} />
              <Route path="/workflow" element={<Workflow />} />
              <Route path="/agents" element={<Agents />} />
              <Route path="/settings" element={<Settings />} />
            </Route>
          </Routes>
        </Router>
      </PreferencesProvider>
    </AppErrorBoundary>
  );
}
