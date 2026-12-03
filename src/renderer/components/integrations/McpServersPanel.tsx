import { useCallback, useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Edit3,
  Loader2,
  Play,
  Plus,
  Power,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { usePreferences } from "@/i18n";
import { cn } from "@/lib/utils";
import type { McpServerConfig, McpServerRecord, McpTransport, McpTrustLevel } from "@/types";

interface McpFormState {
  name: string;
  slug: string;
  transport: McpTransport;
  command: string;
  argsText: string;
  envAllowlistText: string;
  cwd: string;
  url: string;
  trustLevel: McpTrustLevel;
  enabled: boolean;
}

const EMPTY_FORM: McpFormState = {
  name: "",
  slug: "",
  transport: "stdio",
  command: "",
  argsText: "",
  envAllowlistText: "",
  cwd: "",
  url: "",
  trustLevel: "untrusted",
  enabled: true,
};

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
}

function parseListField(text: string): string[] {
  return text
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function recordToForm(record: McpServerRecord): McpFormState {
  return {
    name: record.name,
    slug: record.slug,
    transport: record.transport,
    command: record.command ?? "",
    argsText: (record.args ?? []).join("\n"),
    envAllowlistText: (record.envAllowlist ?? []).join(", "),
    cwd: record.cwd ?? "",
    url: record.url ?? "",
    trustLevel: record.trustLevel,
    enabled: record.enabled,
  };
}

interface McpServersPanelProps {
  onCountChange?: (count: number) => void;
}

export default function McpServersPanel({ onCountChange }: McpServersPanelProps) {
  const { text: t } = usePreferences();
  const [servers, setServers] = useState<McpServerRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<McpServerRecord | null>(null);
  const [form, setForm] = useState<McpFormState>(EMPTY_FORM);
  const [slugTouched, setSlugTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testingIds, setTestingIds] = useState<Record<string, boolean>>({});
  const [togglingIds, setTogglingIds] = useState<Record<string, boolean>>({});
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});
  const [testFeedbackById, setTestFeedbackById] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});
  const [expandedToolsById, setExpandedToolsById] = useState<Record<string, boolean>>({});

  const loadServers = useCallback(async () => {
    const api = window.missionConsole;
    if (!api?.listMcpServers) return;
    setLoading(true);
    setError(null);
    try {
      const list = await api.listMcpServers();
      setServers(list);
      onCountChange?.(list.length);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onCountChange]);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  const openCreate = () => {
    setEditingServer(null);
    setForm(EMPTY_FORM);
    setSlugTouched(false);
    setFormError(null);
    setEditorOpen(true);
  };

  const openEdit = (server: McpServerRecord) => {
    setEditingServer(server);
    setForm(recordToForm(server));
    setSlugTouched(true);
    setFormError(null);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    if (saving) return;
    setEditorOpen(false);
    setEditingServer(null);
    setFormError(null);
  };

  const handleSave = async () => {
    const api = window.missionConsole;
    if (!api?.upsertMcpServer) {
      setFormError(t("MCP IPC 通道尚未就绪", "MCP IPC bridge is unavailable"));
      return;
    }

    const name = form.name.trim();
    const slug = (form.slug.trim() || slugify(name)).toLowerCase();
    if (!name) {
      setFormError(t("请输入 Server 名称", "Server name is required"));
      return;
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(slug)) {
      setFormError(
        t(
          "Slug 仅支持小写字母、数字、连字符或下划线（最长 32 位）",
          "Slug must use lowercase letters, numbers, '-' or '_' (max 32 chars)",
        ),
      );
      return;
    }
    if (form.transport === "stdio" && !form.command.trim()) {
      setFormError(t("stdio 模式需要填写启动命令（如 npx / node / uvx）", "stdio transport requires a command (e.g. npx / node / uvx)"));
      return;
    }
    if (form.transport === "streamable_http" && !form.url.trim()) {
      setFormError(t("streamable_http 模式需要填写 Server URL", "streamable_http transport requires a URL"));
      return;
    }

    const payload: McpServerConfig = {
      name,
      slug,
      transport: form.transport,
      command: form.transport === "stdio" ? form.command.trim() : null,
      args: form.transport === "stdio" ? parseListField(form.argsText) : [],
      envAllowlist: parseListField(form.envAllowlistText),
      cwd: form.cwd.trim() || null,
      url: form.transport === "streamable_http" ? form.url.trim() : null,
      enabled: form.enabled,
      trustLevel: form.trustLevel,
    };

    setSaving(true);
    setFormError(null);
    try {
      await api.upsertMcpServer(payload);
      await loadServers();
      setEditorOpen(false);
      setEditingServer(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (server: McpServerRecord) => {
    const api = window.missionConsole;
    if (!api?.upsertMcpServer) return;
    setTogglingIds((prev) => ({ ...prev, [server.id]: true }));
    try {
      await api.upsertMcpServer({
        name: server.name,
        slug: server.slug,
        transport: server.transport,
        command: server.command ?? null,
        args: server.args ?? [],
        envAllowlist: server.envAllowlist ?? [],
        cwd: server.cwd ?? null,
        url: server.url ?? null,
        enabled: !server.enabled,
        trustLevel: server.trustLevel,
      });
      await loadServers();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingIds((prev) => ({ ...prev, [server.id]: false }));
    }
  };

  const handleTest = async (server: McpServerRecord) => {
    const api = window.missionConsole;
    if (!api?.testMcpServer) return;
    setTestingIds((prev) => ({ ...prev, [server.id]: true }));
    setTestFeedbackById((prev) => {
      const next = { ...prev };
      delete next[server.id];
      return next;
    });
    try {
      const result = await api.testMcpServer(server.id);
      setTestFeedbackById((prev) => ({
        ...prev,
        [server.id]: result.ok
          ? {
              ok: true,
              message: t(
                `连接成功 · 发现 ${result.toolCount ?? 0} 个工具`,
                `Connected · discovered ${result.toolCount ?? 0} tool(s)`,
              ),
            }
          : {
              ok: false,
              message: result.error ?? t("连接测试失败", "Connection test failed"),
            },
      }));
      await loadServers();
    } catch (err) {
      setTestFeedbackById((prev) => ({
        ...prev,
        [server.id]: {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setTestingIds((prev) => ({ ...prev, [server.id]: false }));
    }
  };

  const handleDelete = async (server: McpServerRecord) => {
    const api = window.missionConsole;
    if (!api?.deleteMcpServer) return;
    const confirmed = window.confirm(
      t(
        `确定删除 MCP Server “${server.name}” (${server.slug}) 吗？`,
        `Delete MCP server “${server.name}” (${server.slug})?`,
      ),
    );
    if (!confirmed) return;

    setDeletingIds((prev) => ({ ...prev, [server.id]: true }));
    try {
      await api.deleteMcpServer(server.id);
      await loadServers();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingIds((prev) => ({ ...prev, [server.id]: false }));
    }
  };

  const statusMeta = (status: McpServerRecord["status"]) => {
    switch (status) {
      case "connected":
        return { label: t("已连接", "CONNECTED"), color: "text-jade", dot: "bg-jade" };
      case "connecting":
        return {
          label: t("连接中", "CONNECTING"),
          color: "text-phosphor-500",
          dot: "bg-phosphor-400 animate-pulse-dot",
        };
      case "error":
        return { label: t("异常", "ERROR"), color: "text-coral", dot: "bg-coral" };
      case "disabled":
        return { label: t("已禁用", "DISABLED"), color: "text-ink-faint", dot: "bg-ink-faint" };
      default:
        return { label: t("未连接", "DISCONNECTED"), color: "text-amber-500", dot: "bg-amber-500" };
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Action & Security Bar */}
      <div className="panel px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-start gap-2.5 min-w-0">
          <Terminal className="w-4 h-4 text-phosphor-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-[12px] font-semibold text-ink">
              {t("MCP Servers (stdio / streamable_http)", "MCP Servers (stdio / streamable_http)")}
            </p>
            <p className="text-[11px] text-ink-faint mt-0.5 leading-relaxed">
              {t(
                "本地子进程采用最小环境变量白名单隔离；未受信任 (untrusted) Server 的工具调用默认升级至 HITL 审批。",
                "Local stdio servers run with strict env allowlist isolation; untrusted server tools require HITL approval by default.",
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadServers()}
            disabled={loading}
            className="btn-ghost disabled:opacity-40"
          >
            <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
            {t("刷新", "Refresh")}
          </button>
          <button type="button" onClick={openCreate} className="btn-phosphor">
            <Plus className="w-3.5 h-3.5" />
            {t("添加 MCP Server", "Add MCP Server")}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded border border-coral/35 bg-coral/10 px-3.5 py-2.5 text-[11px] text-coral flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Server List */}
      {loading && servers.length === 0 ? (
        <div className="panel min-h-[220px] flex items-center justify-center gap-2 text-[12px] text-ink-faint">
          <Loader2 className="w-4 h-4 animate-spin text-phosphor-400" />
          {t("加载 MCP Servers…", "Loading MCP Servers…")}
        </div>
      ) : servers.length === 0 ? (
        <div className="panel min-h-[260px] border-dashed flex flex-col items-center justify-center text-center px-6">
          <div className="w-11 h-11 rounded border border-obsidian-700 bg-obsidian-850 flex items-center justify-center mb-3">
            <Cpu className="w-5 h-5 text-phosphor-500" strokeWidth={1.5} />
          </div>
          <h3 className="font-display text-[14px] font-semibold text-ink">
            {t("尚未配置 MCP Server", "No MCP Servers configured")}
          </h3>
          <p className="mt-1.5 text-[11px] text-ink-faint max-w-md leading-relaxed">
            {t(
              "添加本地 stdio MCP Server（例如 filesystem、git、fetch 或自定义工具）后，Agent Loop 即可通过工具注册表安全发现并调用它们。",
              "Add a local stdio MCP server (e.g. filesystem, git, fetch, or custom tools) so the Agent Loop can discover and invoke its tools safely.",
            )}
          </p>
          <button type="button" onClick={openCreate} className="btn-phosphor mt-4">
            <Plus className="w-3.5 h-3.5" />
            {t("添加第一个 MCP Server", "Add first MCP Server")}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {servers.map((server) => {
            const meta = statusMeta(server.status);
            const testing = Boolean(testingIds[server.id]);
            const toggling = Boolean(togglingIds[server.id]);
            const deleting = Boolean(deletingIds[server.id]);
            const feedback = testFeedbackById[server.id];
            const toolsExpanded = Boolean(expandedToolsById[server.id]);
            const cmdLine =
              server.transport === "stdio"
                ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
                : server.url || "—";

            return (
              <article
                key={server.id}
                className={cn(
                  "panel flex flex-col overflow-hidden transition-colors",
                  !server.enabled && "opacity-70",
                )}
              >
                <div className="p-4 flex-1 space-y-3">
                  {/* Top Row */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="font-display font-semibold text-[14px] text-ink truncate">
                          {server.name}
                        </h3>
                        <span className="text-[10px] data-mono px-1.5 py-0.5 rounded bg-obsidian-850 border border-obsidian-700 text-ink-muted">
                          {server.slug}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 mt-1 text-[10px] data-mono text-ink-faint">
                        <span>{server.transport.toUpperCase()}</span>
                        <span>·</span>
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 font-medium",
                            server.trustLevel === "trusted" ? "text-jade" : "text-amber-500",
                          )}
                        >
                          {server.trustLevel === "trusted" ? (
                            <ShieldCheck className="w-3 h-3" />
                          ) : (
                            <ShieldAlert className="w-3 h-3" />
                          )}
                          {server.trustLevel}
                        </span>
                      </div>
                    </div>

                    <div className={cn("flex items-center gap-1.5 text-[10px] data-mono shrink-0", meta.color)}>
                      <span className={cn("w-1.5 h-1.5 rounded-full", meta.dot)} />
                      {meta.label}
                    </div>
                  </div>

                  {/* Command / URL */}
                  <div className="rounded border border-obsidian-700 bg-obsidian-900/70 px-2.5 py-2 text-[11px] data-mono text-ink break-all">
                    {cmdLine || "—"}
                  </div>

                  {/* Env Allowlist + CWD */}
                  <div className="space-y-1 text-[10px]">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-ink-faint">{t("环境变量白名单：", "Env allowlist:")}</span>
                      {(server.envAllowlist ?? []).length > 0 ? (
                        server.envAllowlist!.map((envKey) => (
                          <span
                            key={envKey}
                            className="px-1.5 py-0.5 rounded bg-obsidian-850 border border-obsidian-700 data-mono text-ink-muted"
                          >
                            {envKey}
                          </span>
                        ))
                      ) : (
                        <span className="data-mono text-ink-faint">
                          {t("最小隔离（无透传变量）", "minimal (none)")}
                        </span>
                      )}
                    </div>
                    {server.cwd && (
                      <p className="data-mono text-ink-faint truncate" title={server.cwd}>
                        CWD: {server.cwd}
                      </p>
                    )}
                  </div>

                  {/* Discovered Tools Collapsible */}
                  <div className="border-t border-obsidian-700 pt-2">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedToolsById((prev) => ({ ...prev, [server.id]: !prev[server.id] }))
                      }
                      className="flex items-center gap-1.5 text-[11px] text-ink-muted hover:text-ink transition-colors"
                    >
                      {toolsExpanded ? (
                        <ChevronDown className="w-3 h-3" />
                      ) : (
                        <ChevronRight className="w-3 h-3" />
                      )}
                      <Wrench className="w-3 h-3 text-phosphor-500" />
                      <span>
                        {t(
                          `已发现工具 (${server.tools.length})`,
                          `Discovered tools (${server.tools.length})`,
                        )}
                      </span>
                    </button>

                    {toolsExpanded && (
                      <div className="mt-2 max-h-36 overflow-y-auto space-y-1">
                        {server.tools.length === 0 ? (
                          <p className="text-[10px] text-ink-faint pl-4">
                            {t("点击「测试连接」以探测工具列表", "Click Test Connection to discover tools")}
                          </p>
                        ) : (
                          server.tools.map((tool) => (
                            <div
                              key={tool.exposedName}
                              className="px-2.5 py-1.5 rounded bg-obsidian-850 border border-obsidian-700 text-[10px]"
                            >
                              <p className="data-mono font-medium text-ink">{tool.exposedName}</p>
                              {tool.description && (
                                <p className="text-ink-faint mt-0.5 line-clamp-2">{tool.description}</p>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>

                  {/* Error / Test Feedback */}
                  {feedback && (
                    <div
                      className={cn(
                        "rounded border px-2.5 py-1.5 text-[10px] flex items-center gap-1.5",
                        feedback.ok
                          ? "border-jade/35 bg-jade/10 text-jade"
                          : "border-coral/35 bg-coral/10 text-coral",
                      )}
                    >
                      {feedback.ok ? (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span className="break-words">{feedback.message}</span>
                    </div>
                  )}

                  {!feedback && server.lastError && (
                    <div className="rounded border border-coral/30 bg-coral/8 px-2.5 py-1.5 text-[10px] text-coral break-words">
                      {server.lastError}
                    </div>
                  )}
                </div>

                {/* Card Footer Actions */}
                <footer className="px-3 py-2.5 border-t border-obsidian-700 bg-obsidian-850/50 flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    disabled={testing || !server.enabled}
                    onClick={() => void handleTest(server)}
                    className="btn-phosphor py-1 px-2.5 text-[11px] disabled:opacity-40"
                  >
                    {testing ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Play className="w-3 h-3" />
                    )}
                    {t("测试连接", "Test")}
                  </button>

                  <button
                    type="button"
                    disabled={toggling}
                    onClick={() => void handleToggleEnabled(server)}
                    className="btn-ghost py-1 px-2.5 text-[11px] disabled:opacity-40"
                  >
                    {toggling ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Power className="w-3 h-3" />
                    )}
                    {server.enabled ? t("禁用", "Disable") : t("启用", "Enable")}
                  </button>

                  <button
                    type="button"
                    onClick={() => openEdit(server)}
                    className="btn-ghost py-1 px-2.5 text-[11px]"
                  >
                    <Edit3 className="w-3 h-3" />
                    {t("编辑", "Edit")}
                  </button>

                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void handleDelete(server)}
                    className="btn-coral py-1 px-2 text-[11px] ml-auto disabled:opacity-40"
                    title={t("删除 MCP Server", "Delete MCP Server")}
                  >
                    {deleting ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Trash2 className="w-3 h-3" />
                    )}
                  </button>
                </footer>
              </article>
            );
          })}
        </div>
      )}

      {/* Add / Edit Modal */}
      <AnimatePresence>
        {editorOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={closeEditor}
            className="fixed inset-0 z-50 flex items-center justify-center bg-obsidian-950/65 backdrop-blur-sm p-4"
          >
            <motion.div
              initial={{ opacity: 0, y: -8, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -8, scale: 0.98 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-lg rounded border border-obsidian-700 bg-obsidian-800 shadow-2xl overflow-hidden"
            >
              <div className="px-4 py-3 border-b border-obsidian-700 flex items-center justify-between">
                <h3 className="font-display font-semibold text-[14px] text-ink">
                  {editingServer
                    ? t("编辑 MCP Server", "Edit MCP Server")
                    : t("添加 MCP Server", "Add MCP Server")}
                </h3>
                <button type="button" onClick={closeEditor} disabled={saving} className="btn-icon w-7 h-7">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="p-4 space-y-3 max-h-[75vh] overflow-y-auto">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[10px] font-medium text-ink-faint mb-1">
                      {t("显示名称", "Display name")}
                    </label>
                    <input
                      type="text"
                      value={form.name}
                      onChange={(e) => {
                        const nextName = e.target.value;
                        setForm((prev) => ({
                          ...prev,
                          name: nextName,
                          slug: slugTouched ? prev.slug : slugify(nextName),
                        }));
                      }}
                      placeholder="GitHub / Filesystem"
                      className="input"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-medium text-ink-faint mb-1">
                      {t("唯一标识 (Slug)", "Unique slug")}
                    </label>
                    <input
                      type="text"
                      value={form.slug}
                      onChange={(e) => {
                        setSlugTouched(true);
                        setForm((prev) => ({ ...prev, slug: e.target.value }));
                      }}
                      disabled={Boolean(editingServer)}
                      placeholder="filesystem"
                      className="input data-mono disabled:opacity-60"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[10px] font-medium text-ink-faint mb-1">
                      {t("传输协议", "Transport")}
                    </label>
                    <select
                      value={form.transport}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, transport: e.target.value as McpTransport }))
                      }
                      className="input"
                    >
                      <option value="stdio">stdio (Local subprocess)</option>
                      <option value="streamable_http">streamable_http</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-medium text-ink-faint mb-1">
                      {t("信任级别 (Trust Level)", "Trust level")}
                    </label>
                    <select
                      value={form.trustLevel}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, trustLevel: e.target.value as McpTrustLevel }))
                      }
                      className="input"
                    >
                      <option value="untrusted">
                        {t("untrusted（默认：强制 HITL 审批）", "untrusted (default: HITL required)")}
                      </option>
                      <option value="trusted">
                        {t("trusted（只读工具可自动放行）", "trusted (read-only auto-allowed)")}
                      </option>
                    </select>
                  </div>
                </div>

                {form.transport === "stdio" ? (
                  <>
                    <div>
                      <label className="block text-[10px] font-medium text-ink-faint mb-1">
                        {t("启动命令 (Command)", "Command")}
                      </label>
                      <input
                        type="text"
                        value={form.command}
                        onChange={(e) => setForm((prev) => ({ ...prev, command: e.target.value }))}
                        placeholder="npx"
                        className="input data-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-medium text-ink-faint mb-1">
                        {t("启动参数（每行一个或逗号分隔）", "Arguments (one per line or comma-separated)")}
                      </label>
                      <textarea
                        rows={3}
                        value={form.argsText}
                        onChange={(e) => setForm((prev) => ({ ...prev, argsText: e.target.value }))}
                        placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/path/to/workspace"}
                        className="input data-mono resize-y"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-medium text-ink-faint mb-1">
                        {t("工作目录 CWD（可选）", "Working directory CWD (optional)")}
                      </label>
                      <input
                        type="text"
                        value={form.cwd}
                        onChange={(e) => setForm((prev) => ({ ...prev, cwd: e.target.value }))}
                        placeholder="C:/workspace"
                        className="input data-mono"
                      />
                    </div>
                  </>
                ) : (
                  <div>
                    <label className="block text-[10px] font-medium text-ink-faint mb-1">
                      Server URL
                    </label>
                    <input
                      type="text"
                      value={form.url}
                      onChange={(e) => setForm((prev) => ({ ...prev, url: e.target.value }))}
                      placeholder="http://127.0.0.1:8787/mcp"
                      className="input data-mono"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-[10px] font-medium text-ink-faint mb-1">
                    {t("环境变量白名单（逗号或换行分隔）", "Env allowlist (comma or newline separated)")}
                  </label>
                  <input
                    type="text"
                    value={form.envAllowlistText}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, envAllowlistText: e.target.value }))
                    }
                    placeholder="PATH, GITHUB_PERSONAL_ACCESS_TOKEN"
                    className="input data-mono"
                  />
                  <p className="text-[10px] text-ink-faint mt-1">
                    {t(
                      "仅允许白名单内的环境变量透传给 MCP 子进程，防止主进程 API Key 泄漏。",
                      "Only listed environment variables are forwarded to the subprocess to prevent credential leakage.",
                    )}
                  </p>
                </div>

                <label className="inline-flex items-center gap-2 text-[11px] text-ink-muted cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={form.enabled}
                    onChange={(e) => setForm((prev) => ({ ...prev, enabled: e.target.checked }))}
                    className="rounded border-obsidian-600"
                  />
                  {t("保存后立即启用该 MCP Server", "Enable this MCP server immediately")}
                </label>

                {formError && (
                  <div className="rounded border border-coral/35 bg-coral/10 px-3 py-2 text-[11px] text-coral">
                    {formError}
                  </div>
                )}
              </div>

              <div className="px-4 py-3 border-t border-obsidian-700 flex items-center justify-end gap-2 bg-obsidian-850/40">
                <button type="button" onClick={closeEditor} disabled={saving} className="btn-ghost">
                  {t("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={saving}
                  className="btn-phosphor disabled:opacity-40"
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {editingServer ? t("保存修改", "Save changes") : t("创建 Server", "Create server")}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
