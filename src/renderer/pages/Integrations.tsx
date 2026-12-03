import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Calendar,
  Cpu,
  KeyRound,
  Mail,
  MessageSquare,
  Plus,
  Plug,
  Send,
  Settings2,
  AlertTriangle,
} from "lucide-react";
import { useMissionStore } from "@/store/useMissionStore";
import { usePreferences } from "@/i18n";
import { cn } from "@/lib/utils";
import type { IntegrationAdapter, IntegrationType } from "@/types";
import LegacyAdapterEditor from "@/components/integrations/AdapterEditor";
import FeishuAdapterWizard from "@/components/integrations/FeishuAdapterWizard";
import McpServersPanel from "@/components/integrations/McpServersPanel";

const TYPE_ICON: Record<IntegrationType, typeof Mail> = {
  email: Mail,
  calendar: Calendar,
  social: MessageSquare,
  chat: Send,
  custom: Plug,
};

const TYPE_LABEL: Record<IntegrationType, string> = {
  email: "EMAIL",
  calendar: "CALENDAR",
  social: "SOCIAL",
  chat: "CHAT",
  custom: "CUSTOM API",
};

export default function Integrations() {
  const { text: t } = usePreferences();
  const integrations = useMissionStore((state) => state.integrations);
  const [searchParams, setSearchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState<"mcp" | "adapters">(() =>
    searchParams.get("register") === "1" || searchParams.get("tab") === "adapters"
      ? "adapters"
      : "mcp",
  );
  const [mcpCount, setMcpCount] = useState(0);
  const [editorOpen, setEditorOpen] = useState(false);
  const [selected, setSelected] = useState<IntegrationAdapter | null>(null);
  useEffect(() => {
    if (searchParams.get("register") === "1") {
      setActiveTab("adapters");
      setSelected(null);
      setEditorOpen(true);
      return;
    }
    const tabParam = searchParams.get("tab");
    if (tabParam === "mcp" || tabParam === "adapters") {
      setActiveTab(tabParam);
    }
  }, [searchParams]);

  const credentialCount = useMemo(
    () => integrations.filter((item) => Object.values(item.config.secretConfigured).some(Boolean)).length,
    [integrations],
  );

  const openCreate = () => {
    setActiveTab("adapters");
    setSelected(null);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setSelected(null);
    if (searchParams.has("register")) setSearchParams({}, { replace: true });
  };

  const switchTab = (next: "mcp" | "adapters") => {
    setActiveTab(next);
    setSearchParams({ tab: next }, { replace: true });
  };

  return (
    <main className="p-5 space-y-5 max-w-[1400px] mx-auto">
      <header className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <p className="text-[11px] text-ink-faint mb-1">
            {t("工具协议扩展与外部消息通道", "Tool protocol extensions & external connectors")}
          </p>
          <h1 className="font-display font-semibold text-2xl text-ink">
            {t("集成与 MCP", "Integrations & MCP")}{" "}
            <span className="text-ink-faint">{mcpCount + integrations.length}</span>
          </h1>
          <div className="flex items-center gap-4 mt-1 text-[11px] data-mono text-ink-faint">
            <span>MCP Servers {mcpCount}</span>
            <span>{t("适配器", "Adapters")} {integrations.length}</span>
            <span>{t("已存凭据", "Credentials stored")} {credentialCount}</span>
          </div>
        </div>
        {activeTab === "adapters" && (
          <button onClick={openCreate} className="btn-phosphor h-9">
            <Plus className="w-3.5 h-3.5" strokeWidth={2} />
            {t("注册适配器", "Register adapter")}
          </button>
        )}
      </header>

      {/* Tab Switcher */}
      <div className="flex items-center gap-2 border-b border-obsidian-700 pb-2">
        <button
          type="button"
          onClick={() => switchTab("mcp")}
          className={cn(
            "inline-flex items-center gap-2 px-3 py-1.5 rounded text-[12px] font-medium border transition-colors",
            activeTab === "mcp"
              ? "border-phosphor-400/45 bg-phosphor-400/10 text-phosphor-500"
              : "border-transparent text-ink-muted hover:text-ink hover:bg-obsidian-850",
          )}
        >
          <Cpu className="w-3.5 h-3.5" />
          <span>MCP Servers (stdio)</span>
          <span className="text-[10px] data-mono px-1.5 py-0.5 rounded bg-obsidian-850 border border-obsidian-700">
            {mcpCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() => switchTab("adapters")}
          className={cn(
            "inline-flex items-center gap-2 px-3 py-1.5 rounded text-[12px] font-medium border transition-colors",
            activeTab === "adapters"
              ? "border-phosphor-400/45 bg-phosphor-400/10 text-phosphor-500"
              : "border-transparent text-ink-muted hover:text-ink hover:bg-obsidian-850",
          )}
        >
          <Plug className="w-3.5 h-3.5" />
          <span>{t("消息适配器（飞书 / 自定义）", "Message Adapters (Feishu / Custom)")}</span>
          <span className="text-[10px] data-mono px-1.5 py-0.5 rounded bg-obsidian-850 border border-obsidian-700">
            {integrations.length}
          </span>
        </button>
      </div>

      {activeTab === "mcp" ? (
        <McpServersPanel onCountChange={setMcpCount} />
      ) : (
        <>
          <section className="border border-amber-500/30 bg-amber-500/[0.06] px-4 py-3 flex items-start gap-3 rounded">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
            <div>
              <p className="text-[11px] font-medium text-amber-500">
                {t("飞书消息发送适配器需经显式审批或工作流节点触发。", "Feishu adapters are invoked only by explicit workflow nodes or approved tool calls.")}
              </p>
              <p className="mt-1 text-[10px] leading-relaxed text-ink-faint">
                {t("保存配置不会自动发送消息。带副作用的外部发送受 HITL 审批门控保护。", "Saving never sends a message. External side effects are protected by HITL approval gates.")}
              </p>
            </div>
          </section>

          {integrations.length === 0 ? (
            <section className="min-h-[320px] panel border-dashed flex flex-col items-center justify-center text-center px-6">
              <div className="w-12 h-12 border border-obsidian-700 bg-obsidian-850 rounded flex items-center justify-center mb-4">
                <Plug className="w-5 h-5 text-phosphor-400" strokeWidth={1.5} />
              </div>
              <h2 className="font-display text-[15px] font-semibold text-ink">
                {t("尚未注册消息适配器", "No message adapters registered")}
              </h2>
              <p className="mt-1.5 text-[11px] text-ink-faint max-w-md leading-relaxed">
                {t("可配置飞书自建应用或 Webhook 适配器，供工作流节点与 Agent 工具调用。", "Configure a Feishu App or Webhook adapter for workflow nodes and Agent tool calls.")}
              </p>
              <button onClick={openCreate} className="btn-phosphor mt-4">
                <Plus className="w-3 h-3" /> {t("注册第一个适配器", "Register first adapter")}
              </button>
            </section>
          ) : (
            <section className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 items-stretch">
              {integrations.map((integration) => (
                <IntegrationCard
                  key={integration.id}
                  integration={integration}
                  onConfigure={() => {
                    setSelected(integration);
                    setEditorOpen(true);
                  }}
                />
              ))}
              <button
                onClick={openCreate}
                className="min-h-[270px] border border-dashed border-phosphor-400/18 text-ink-faint hover:text-phosphor-400 hover:border-phosphor-400/45 hover:bg-phosphor-400/[0.03] transition-colors flex flex-col items-center justify-center rounded"
              >
                <Plus className="w-5 h-5 mb-2" strokeWidth={1.5} />
                <span className="text-[11px] font-display">{t("注册新适配器", "Register adapter")}</span>
              </button>
            </section>
          )}
        </>
      )}

      {selected?.config.mode === "legacy"
        ? <LegacyAdapterEditor open={editorOpen} adapter={selected} onClose={closeEditor} />
        : <FeishuAdapterWizard open={editorOpen} adapter={selected} onClose={closeEditor} />}
    </main>
  );
}

function IntegrationCard({
  integration,
  onConfigure,
}: {
  integration: IntegrationAdapter;
  onConfigure: () => void;
}) {
  const { text: t } = usePreferences();
  const Icon = TYPE_ICON[integration.type];
  const secrets = Object.values(integration.config.secretConfigured).filter(Boolean).length;
  const isFeishu = integration.config.mode === "feishu_app" || integration.config.mode === "feishu_webhook";
  const endpoint = isFeishu
    ? integration.config.targets.map((target) => target.name).join("、")
    : integration.config.endpoint || integration.config.imapHost;
  const statusMeta = integration.status === "connected"
    ? { color: "text-jade", dot: "bg-jade", label: t("已验证", "VERIFIED") }
    : integration.status === "error"
      ? { color: "text-coral", dot: "bg-coral", label: t("连接错误", "ERROR") }
      : { color: "text-amber-400", dot: "bg-amber-400", label: t("未验证", "UNVERIFIED") };

  return (
    <article className="panel relative min-h-[270px] flex flex-col overflow-hidden border-white/8 hover:border-phosphor-400/35 transition-colors">
      <Icon className="absolute -right-4 top-16 w-24 h-24 text-phosphor-400 opacity-[0.035] pointer-events-none" strokeWidth={1} />

      <div className="relative p-4 flex-1 flex flex-col">
        <div className="flex items-start justify-between gap-3">
          <div className="w-10 h-10 border border-phosphor-400/25 bg-phosphor-400/[0.04] flex items-center justify-center clip-corner">
            <Icon className="w-4.5 h-4.5 text-phosphor-400" strokeWidth={1.5} />
          </div>
          <div className={`flex items-center gap-2 text-[9px] data-mono ${statusMeta.color}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${statusMeta.dot}`} />
            {statusMeta.label}
          </div>
        </div>

        <div className="mt-4">
          <h2 className="font-display font-semibold text-[15px] text-ink leading-tight break-words">
            {integration.name}
          </h2>
          <p className="mt-1 text-[9px] data-mono text-ink-faint uppercase tracking-wider">
            {TYPE_LABEL[integration.type]} · {integration.config.provider || "CUSTOM"}
          </p>
          <p className="mt-3 text-[11px] text-ink-muted leading-relaxed min-h-[2.75rem]">
            {integration.description || t("未填写用途说明", "No description")}
          </p>
        </div>

        <dl className="mt-auto pt-4 grid grid-cols-2 gap-x-4 gap-y-2 border-t border-white/6 text-[10px]">
          <div className="min-w-0">
            <dt className="text-ink-faint">{isFeishu ? t("授权目标群", "Authorized targets") : t("目标地址", "Endpoint")}</dt>
            <dd className="mt-0.5 text-ink-muted truncate" title={endpoint || undefined}>{endpoint || "—"}</dd>
          </div>
          <div>
            <dt className="text-ink-faint">{t("认证", "Authentication")}</dt>
            <dd className="mt-0.5 text-ink-muted uppercase">{integration.config.authType.replace("_", " ")}</dd>
          </div>
          <div>
            <dt className="text-ink-faint">{t("安全凭据", "Secure credentials")}</dt>
            <dd className="mt-0.5 flex items-center gap-1.5 text-ink-muted">
              <KeyRound className="w-3 h-3" /> {secrets}
            </dd>
          </div>
          <div>
            <dt className="text-ink-faint">{t("运行事件", "Runtime events")}</dt>
            <dd className="mt-0.5 text-ink-muted">{integration.eventsToday}</dd>
          </div>
        </dl>
      </div>

      <footer className="relative shrink-0 border-t border-phosphor-400/12 p-3 bg-obsidian-950/30">
        <button onClick={onConfigure} className="w-full h-9 border border-phosphor-400/35 text-phosphor-400 hover:bg-phosphor-400/10 transition-colors flex items-center justify-center gap-2 text-[11px] font-display">
          <Settings2 className="w-3.5 h-3.5" strokeWidth={1.5} />
          {t("编辑配置", "Edit configuration")}
        </button>
      </footer>
    </article>
  );
}
