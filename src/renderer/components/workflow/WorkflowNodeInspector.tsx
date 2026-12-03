import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Link2, Plus, Trash2 } from "lucide-react";
import { usePreferences } from "@/i18n";
import type {
  IntegrationAdapter,
  McpServerRecord,
  TaskFolder,
  UpsertWorkflowInput,
  WorkflowAction,
  WorkflowCondition,
  WorkflowDataEdge,
  WorkflowGraphNode,
  WorkflowNodeLayout,
  WorkflowRouterRule,
} from "@/types";
import type { ModelProfile } from "@core/config";
import {
  ACTION_LABELS,
  TRIGGER_LABELS,
  defaultActionConfig,
  getSourcePortsForNode,
  syncDraftGraph,
} from "./dagHelpers";

interface WorkflowNodeInspectorProps {
  draft: UpsertWorkflowInput;
  setDraft: React.Dispatch<React.SetStateAction<UpsertWorkflowInput>>;
  selectedLayout: WorkflowNodeLayout | null;
  selectedEdgeId: string | null;
  folders: TaskFolder[];
  modelProfiles: ModelProfile[];
  integrations: IntegrationAdapter[];
  mcpServers: McpServerRecord[];
  onAddEdge: (sourceNodeId: string, sourcePort: string, targetNodeId: string, label?: string) => void;
  onDeleteEdge: (edgeId: string) => void;
  onRemoveSelectedNode: () => void;
}

const ROUTER_OPS: Array<{ value: WorkflowRouterRule["op"]; label: string }> = [
  { value: "eq", label: "等于 (eq)" },
  { value: "neq", label: "不等于 (neq)" },
  { value: "contains", label: "包含 (contains)" },
  { value: "gt", label: "大于 (gt)" },
  { value: "lt", label: "小于 (lt)" },
  { value: "exists", label: "存在 (exists)" },
];

export default function WorkflowNodeInspector({
  draft,
  setDraft,
  selectedLayout,
  selectedEdgeId,
  folders,
  modelProfiles,
  integrations,
  mcpServers,
  onAddEdge,
  onDeleteEdge,
  onRemoveSelectedNode,
}: WorkflowNodeInspectorProps) {
  const { text: t } = usePreferences();
  const graph = draft.graph ?? syncDraftGraph(draft);
  const selectedCondition =
    selectedLayout?.kind === "condition"
      ? draft.conditions.find((item) => item.id === selectedLayout.refId) ?? null
      : null;
  const selectedAction =
    selectedLayout?.kind === "action"
      ? draft.actions.find((item) => item.id === selectedLayout.refId) ?? null
      : null;
  const selectedGraphNode: WorkflowGraphNode | null =
    selectedLayout?.kind === "trigger"
      ? graph.nodes.find((n) => n.id === "trigger") ?? null
      : selectedLayout?.kind === "action"
        ? graph.nodes.find((n) => n.id === selectedLayout.refId) ?? null
        : null;
  const selectedEdge: WorkflowDataEdge | null = selectedEdgeId
    ? graph.edges.find((e) => e.id === selectedEdgeId) ?? null
    : null;

  return (
    <aside className="p-3 border-l border-white/5 overflow-auto space-y-4">
      {selectedEdge && (
        <div className="p-2.5 rounded border border-phosphor-400/40 bg-phosphor-400/5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] data-mono font-semibold text-phosphor-400">
              {t("已选连线", "SELECTED EDGE")}
            </span>
            <button
              type="button"
              onClick={() => onDeleteEdge(selectedEdge.id)}
              className="inline-flex items-center gap-1 text-[10px] text-coral hover:underline"
            >
              <Trash2 className="w-3 h-3" />
              {t("删除连线", "Delete edge")}
            </button>
          </div>
          <p className="text-[10px] data-mono text-ink-muted break-all">
            {selectedEdge.sourceNodeId}
            <span className="text-phosphor-400">[{selectedEdge.sourcePort}]</span> →{" "}
            {selectedEdge.targetNodeId}
          </p>
        </div>
      )}

      <div>
        <p className="text-[10px] data-mono text-ink-faint uppercase mb-3">
          {t("节点规则", "Node inspector")}
        </p>
        {selectedLayout?.kind === "trigger" && (
          <TriggerEditor draft={draft} setDraft={setDraft} folders={folders} />
        )}
        {selectedCondition && (
          <ConditionEditor condition={selectedCondition} setDraft={setDraft} />
        )}
        {selectedAction && (
          <ActionEditor
            key={selectedAction.id}
            action={selectedAction}
            setDraft={setDraft}
            folders={folders}
            modelProfiles={modelProfiles}
            integrations={integrations}
            mcpServers={mcpServers}
          />
        )}
        {!selectedLayout && (
          <p className="text-[11px] text-ink-faint">
            {t("点击画布中的节点查看或编辑配置。", "Select a node on the canvas to configure it.")}
          </p>
        )}
      </div>

      {selectedGraphNode && (
        <DagEdgeConnectionsPanel
          node={selectedGraphNode}
          allNodes={graph.nodes}
          edges={graph.edges}
          onAddEdge={onAddEdge}
          onDeleteEdge={onDeleteEdge}
        />
      )}

      {selectedLayout && selectedLayout.kind !== "trigger" && (
        <div className="pt-2 border-t border-white/5">
          <button
            type="button"
            onClick={onRemoveSelectedNode}
            className="btn-ghost text-coral border-coral/30 hover:bg-coral/10 w-full"
          >
            <Trash2 className="w-3 h-3" />
            {t("删除节点", "Delete node")}
          </button>
        </div>
      )}
    </aside>
  );
}

function DagEdgeConnectionsPanel({
  node,
  allNodes,
  edges,
  onAddEdge,
  onDeleteEdge,
}: {
  node: WorkflowGraphNode;
  allNodes: WorkflowGraphNode[];
  edges: WorkflowDataEdge[];
  onAddEdge: (sourceNodeId: string, sourcePort: string, targetNodeId: string, label?: string) => void;
  onDeleteEdge: (edgeId: string) => void;
}) {
  const { text: t } = usePreferences();
  const ports = getSourcePortsForNode(node);
  const defaultPort = ports[0] ?? "output";
  const portsKey = ports.join("|");
  const candidateTargets = allNodes.filter((n) => n.id !== node.id && n.type !== "trigger");
  const outgoing = edges.filter((e) => e.sourceNodeId === node.id);
  const incoming = edges.filter((e) => e.targetNodeId === node.id);

  const [sourcePort, setSourcePort] = useState(defaultPort);
  const [customPort, setCustomPort] = useState("");
  const [targetNodeId, setTargetNodeId] = useState(candidateTargets[0]?.id ?? "");

  useEffect(() => {
    setSourcePort(defaultPort);
  }, [node.id, portsKey, defaultPort]);

  useEffect(() => {
    if (!candidateTargets.some((c) => c.id === targetNodeId)) {
      setTargetNodeId(candidateTargets[0]?.id ?? "");
    }
  }, [candidateTargets, targetNodeId]);

  const nodeLabel = (nodeId: string) =>
    allNodes.find((n) => n.id === nodeId)?.label ?? nodeId;

  const handleConnect = () => {
    if (!targetNodeId) return;
    const effectivePort = (sourcePort === "__custom__" ? customPort.trim() : sourcePort) || "output";
    onAddEdge(node.id, effectivePort, targetNodeId);
    setCustomPort("");
  };

  return (
    <div className="pt-3 border-t border-white/5 space-y-2.5">
      <div className="flex items-center justify-between">
        <p className="text-[10px] data-mono text-ink-faint uppercase flex items-center gap-1.5">
          <Link2 className="w-3 h-3 text-phosphor-400" />
          {t("DAG 连线 (Edges)", "DAG Edges")}
        </p>
        <span className="text-[9px] data-mono text-ink-faint">
          {incoming.length} IN / {outgoing.length} OUT
        </span>
      </div>

      {/* Add outgoing edge */}
      {candidateTargets.length > 0 && (
        <div className="p-2 rounded border border-obsidian-700 bg-obsidian-850/60 space-y-2">
          <div className="grid grid-cols-2 gap-1.5">
            <label className="block">
              <span className="block text-[9px] text-ink-faint mb-1">{t("源端口", "Source port")}</span>
              <select
                className="input py-1 px-2 text-[11px]"
                value={sourcePort}
                onChange={(event) => setSourcePort(event.target.value)}
              >
                {ports.map((port) => (
                  <option key={port} value={port}>
                    {port}
                  </option>
                ))}
                <option value="__custom__">{t("自定义端口…", "Custom port…")}</option>
              </select>
            </label>
            <label className="block">
              <span className="block text-[9px] text-ink-faint mb-1">{t("目标节点", "Target node")}</span>
              <select
                className="input py-1 px-2 text-[11px]"
                value={targetNodeId}
                onChange={(event) => setTargetNodeId(event.target.value)}
              >
                {candidateTargets.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {sourcePort === "__custom__" && (
            <input
              className="input py-1 px-2 text-[11px] data-mono"
              value={customPort}
              onChange={(event) => setCustomPort(event.target.value)}
              placeholder="e.g. urgent / fallback"
            />
          )}
          <button
            type="button"
            onClick={handleConnect}
            disabled={!targetNodeId}
            className="btn-ghost w-full py-1 text-[10px] disabled:opacity-40"
          >
            <Plus className="w-3 h-3" />
            {t("添加出边连线", "Connect edge")}
          </button>
        </div>
      )}

      {/* Outgoing edges list */}
      {outgoing.length > 0 && (
        <div className="space-y-1">
          <p className="text-[9px] data-mono text-ink-faint">{t("出边", "OUTGOING")}</p>
          {outgoing.map((edge) => (
            <div
              key={edge.id}
              className="flex items-center justify-between gap-1.5 px-2 py-1 rounded border border-obsidian-700 bg-obsidian-800 text-[10px]"
            >
              <span className="truncate flex items-center gap-1 min-w-0">
                <span className="data-mono text-phosphor-400 shrink-0">[{edge.sourcePort}]</span>
                <ArrowRight className="w-2.5 h-2.5 text-ink-faint shrink-0" />
                <span className="truncate text-ink">{nodeLabel(edge.targetNodeId)}</span>
              </span>
              <button
                type="button"
                onClick={() => onDeleteEdge(edge.id)}
                className="text-coral hover:opacity-80 shrink-0"
                title={t("删除连线", "Delete edge")}
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Incoming edges list */}
      {incoming.length > 0 && (
        <div className="space-y-1">
          <p className="text-[9px] data-mono text-ink-faint">{t("入边", "INCOMING")}</p>
          {incoming.map((edge) => (
            <div
              key={edge.id}
              className="flex items-center justify-between gap-1.5 px-2 py-1 rounded border border-obsidian-700 bg-obsidian-800 text-[10px]"
            >
              <span className="truncate flex items-center gap-1 min-w-0">
                <span className="truncate text-ink">{nodeLabel(edge.sourceNodeId)}</span>
                <span className="data-mono text-ink-faint shrink-0">[{edge.sourcePort}]</span>
              </span>
              <button
                type="button"
                onClick={() => onDeleteEdge(edge.id)}
                className="text-coral hover:opacity-80 shrink-0"
                title={t("删除连线", "Delete edge")}
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function TriggerEditor({
  draft,
  setDraft,
  folders,
}: {
  draft: UpsertWorkflowInput;
  setDraft: React.Dispatch<React.SetStateAction<UpsertWorkflowInput>>;
  folders: TaskFolder[];
}) {
  return (
    <div className="space-y-3">
      <EditorField label="触发方式">
        <select
          className="input"
          value={draft.trigger.type}
          onChange={(event) => {
            const type = event.target.value as UpsertWorkflowInput["trigger"]["type"];
            setDraft((current) => {
              const next = {
                ...current,
                trigger: { ...current.trigger, type, label: TRIGGER_LABELS[type] },
              };
              return { ...next, graph: syncDraftGraph(next) };
            });
          }}
        >
          {Object.entries(TRIGGER_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </EditorField>
      <EditorField label="默认任务舱（可选）">
        <select
          className="input"
          value={draft.trigger.folderId ?? ""}
          onChange={(event) =>
            setDraft((current) => {
              const next = {
                ...current,
                trigger: { ...current.trigger, folderId: event.target.value || null },
              };
              return { ...next, graph: syncDraftGraph(next) };
            })
          }
        >
          <option value="">不绑定；事件触发时可继承事件任务舱</option>
          {folders
            .filter((folder) => folder.status !== "archived")
            .map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.name}
              </option>
            ))}
        </select>
      </EditorField>
      {draft.trigger.type === "schedule" && (
        <EditorField label="间隔（分钟）">
          <input
            className="input"
            type="number"
            min={5}
            value={draft.trigger.intervalMin ?? 60}
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                trigger: { ...current.trigger, intervalMin: Math.max(5, Number(event.target.value)) },
              }))
            }
          />
          <p className="text-[9px] text-ink-faint mt-1">
            纯 Prompt 节点无需任务舱；操作待办、材料或时间线的节点仍需任务舱。
          </p>
        </EditorField>
      )}
    </div>
  );
}

function ConditionEditor({
  condition,
  setDraft,
}: {
  condition: WorkflowCondition;
  setDraft: React.Dispatch<React.SetStateAction<UpsertWorkflowInput>>;
}) {
  const patch = (next: Partial<WorkflowCondition>) =>
    setDraft((current) => ({
      ...current,
      conditions: current.conditions.map((item) =>
        item.id === condition.id ? { ...item, ...next } : item,
      ),
    }));

  return (
    <div className="space-y-3">
      <EditorField label="字段">
        <select
          className="input"
          value={condition.field}
          onChange={(event) => patch({ field: event.target.value as WorkflowCondition["field"] })}
        >
          <option value="folder_id">任务舱</option>
          <option value="folder_priority">优先级</option>
          <option value="folder_status">状态</option>
          <option value="assignee">负责人</option>
          <option value="keyword">关键词</option>
          <option value="deadline">截止时间</option>
        </select>
      </EditorField>
      <EditorField label="判断">
        <select
          className="input"
          value={condition.op}
          onChange={(event) => patch({ op: event.target.value as WorkflowCondition["op"] })}
        >
          <option value="eq">等于</option>
          <option value="neq">不等于</option>
          <option value="contains">包含</option>
          <option value="before">早于</option>
          <option value="after">晚于</option>
        </select>
      </EditorField>
      <EditorField label="值">
        <input
          className="input"
          value={condition.value}
          onChange={(event) => patch({ value: event.target.value })}
        />
      </EditorField>
    </div>
  );
}

function ActionEditor({
  action,
  setDraft,
  folders,
  modelProfiles,
  integrations,
  mcpServers,
}: {
  action: WorkflowAction;
  setDraft: React.Dispatch<React.SetStateAction<UpsertWorkflowInput>>;
  folders: TaskFolder[];
  modelProfiles: ModelProfile[];
  integrations: IntegrationAdapter[];
  mcpServers: McpServerRecord[];
}) {
  const { text: t } = usePreferences();
  const [mcpArgsText, setMcpArgsText] = useState(() =>
    action.config.mcpTool?.argsTemplate
      ? JSON.stringify(action.config.mcpTool.argsTemplate, null, 2)
      : "{}",
  );
  const [mcpArgsError, setMcpArgsError] = useState("");

  const patch = (next: Partial<WorkflowAction>) =>
    setDraft((current) => {
      const updated = {
        ...current,
        actions: current.actions.map((item) =>
          item.id === action.id ? { ...item, ...next } : item,
        ),
      };
      return { ...updated, graph: syncDraftGraph(updated) };
    });

  const patchConfig = (next: Partial<WorkflowAction["config"]>) =>
    patch({ config: { ...action.config, ...next } });

  const patchAgent = (next: Partial<NonNullable<WorkflowAction["config"]["agent"]>>) =>
    patchConfig({ agent: { ...action.config.agent!, ...next } });

  const routerCfg = action.config.router ?? {
    mode: "expression" as const,
    rules: [],
    defaultPort: "false",
  };
  const joinCfg = action.config.join ?? {
    mode: "all" as const,
    onBranchError: "fail_fast" as const,
  };
  const approvalCfg = action.config.approvalGate ?? {
    title: "人工确认继续执行",
    riskTier: "T2" as const,
    previewTemplate: "{{data}}",
  };
  const mcpCfg = action.config.mcpTool ?? {
    serverId: "",
    toolName: "",
    argsTemplate: {},
  };

  const selectedMcpServer = mcpServers.find((s) => s.id === mcpCfg.serverId);

  return (
    <div className="space-y-3">
      <EditorField label="节点类型">
        <select
          className="input"
          value={action.type}
          onChange={(event) => {
            const type = event.target.value as WorkflowAction["type"];
            patch({
              type,
              label: ACTION_LABELS[type],
              config: defaultActionConfig(type, modelProfiles),
            });
          }}
        >
          {Object.entries(ACTION_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </EditorField>

      <EditorField label="节点名称">
        <input
          className="input"
          value={action.label}
          onChange={(event) => patch({ label: event.target.value })}
        />
      </EditorField>

      <EditorField label="节点任务舱（可选）">
        <select
          className="input"
          value={action.config.folderId ?? ""}
          onChange={(event) => patchConfig({ folderId: event.target.value || null })}
        >
          <option value="">继承默认值或事件；纯 Prompt 可留空</option>
          {folders
            .filter((folder) => folder.status !== "archived")
            .map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.name}
              </option>
            ))}
        </select>
      </EditorField>

      {/* ===== Phase 2 DAG v2 Node Editors ===== */}
      {action.type === "router" && (
        <div className="space-y-2.5 p-2.5 rounded border border-violet/30 bg-violet/5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-semibold text-violet data-mono">
              {t("条件分支规则 (ROUTER)", "ROUTER RULES")}
            </span>
            <button
              type="button"
              onClick={() =>
                patchConfig({
                  router: {
                    ...routerCfg,
                    rules: [
                      ...routerCfg.rules,
                      {
                        port: `branch_${routerCfg.rules.length + 1}`,
                        field: "data.status",
                        op: "eq",
                        value: "",
                      },
                    ],
                  },
                })
              }
              className="text-[10px] text-violet hover:underline flex items-center gap-0.5"
            >
              <Plus className="w-3 h-3" />
              {t("添加规则", "Add rule")}
            </button>
          </div>

          {routerCfg.rules.map((rule, idx) => (
            <div
              key={idx}
              className="p-2 rounded border border-obsidian-700 bg-obsidian-800 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[9px] data-mono text-ink-faint">RULE #{idx + 1}</span>
                <button
                  type="button"
                  onClick={() =>
                    patchConfig({
                      router: {
                        ...routerCfg,
                        rules: routerCfg.rules.filter((_, i) => i !== idx),
                      },
                    })
                  }
                  className="text-coral hover:opacity-80"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <input
                  className="input py-1 px-2 text-[10px] data-mono"
                  placeholder="field (e.g. data.score)"
                  value={rule.field}
                  onChange={(event) => {
                    const nextRules = routerCfg.rules.map((r, i) =>
                      i === idx ? { ...r, field: event.target.value } : r,
                    );
                    patchConfig({ router: { ...routerCfg, rules: nextRules } });
                  }}
                />
                <select
                  className="input py-1 px-2 text-[10px]"
                  value={rule.op}
                  onChange={(event) => {
                    const nextRules = routerCfg.rules.map((r, i) =>
                      i === idx
                        ? { ...r, op: event.target.value as WorkflowRouterRule["op"] }
                        : r,
                    );
                    patchConfig({ router: { ...routerCfg, rules: nextRules } });
                  }}
                >
                  {ROUTER_OPS.map((op) => (
                    <option key={op.value} value={op.value}>
                      {op.label}
                    </option>
                  ))}
                </select>
                {rule.op !== "exists" && (
                  <input
                    className="input py-1 px-2 text-[10px] data-mono"
                    placeholder="value"
                    value={rule.value ?? ""}
                    onChange={(event) => {
                      const nextRules = routerCfg.rules.map((r, i) =>
                        i === idx ? { ...r, value: event.target.value } : r,
                      );
                      patchConfig({ router: { ...routerCfg, rules: nextRules } });
                    }}
                  />
                )}
                <input
                  className="input py-1 px-2 text-[10px] data-mono"
                  placeholder="port (e.g. true)"
                  value={rule.port}
                  onChange={(event) => {
                    const nextRules = routerCfg.rules.map((r, i) =>
                      i === idx ? { ...r, port: event.target.value } : r,
                    );
                    patchConfig({ router: { ...routerCfg, rules: nextRules } });
                  }}
                />
              </div>
            </div>
          ))}

          <EditorField label={t("默认兜底端口 (defaultPort)", "Default Port")}>
            <input
              className="input py-1.5 text-[11px] data-mono"
              value={routerCfg.defaultPort}
              onChange={(event) =>
                patchConfig({
                  router: { ...routerCfg, defaultPort: event.target.value },
                })
              }
              placeholder="false"
            />
          </EditorField>
        </div>
      )}

      {action.type === "join" && (
        <div className="space-y-2.5 p-2.5 rounded border border-phosphor-400/30 bg-phosphor-400/5">
          <EditorField label={t("汇合模式 (mode)", "Join Mode")}>
            <select
              className="input"
              value={joinCfg.mode}
              onChange={(event) =>
                patchConfig({
                  join: { ...joinCfg, mode: event.target.value as "all" | "any" },
                })
              }
            >
              <option value="all">等待全部上游分支完成 (all)</option>
              <option value="any">任一上游分支到达即继续 (any)</option>
            </select>
          </EditorField>
          <EditorField label={t("分支失败策略 (onBranchError)", "On Branch Error")}>
            <select
              className="input"
              value={joinCfg.onBranchError}
              onChange={(event) =>
                patchConfig({
                  join: {
                    ...joinCfg,
                    onBranchError: event.target.value as "fail_fast" | "collect_partial",
                  },
                })
              }
            >
              <option value="fail_fast">任一分支失败即中止 (fail_fast)</option>
              <option value="collect_partial">收集成功分支继续 (collect_partial)</option>
            </select>
          </EditorField>
        </div>
      )}

      {action.type === "approval_gate" && (
        <div className="space-y-2.5 p-2.5 rounded border border-amber-500/35 bg-amber-500/5">
          <EditorField label={t("审批标题", "Approval Title")}>
            <input
              className="input"
              value={approvalCfg.title}
              onChange={(event) =>
                patchConfig({
                  approvalGate: { ...approvalCfg, title: event.target.value },
                })
              }
              placeholder="确认向外部渠道发送内容"
            />
          </EditorField>
          <EditorField label={t("风险等级 (riskTier)", "Risk Tier")}>
            <select
              className="input"
              value={approvalCfg.riskTier ?? "T2"}
              onChange={(event) =>
                patchConfig({
                  approvalGate: {
                    ...approvalCfg,
                    riskTier: event.target.value as "T2" | "T3",
                  },
                })
              }
            >
              <option value="T2">T2 · 高影响写入 / 外发审批</option>
              <option value="T3">T3 · 关键破坏性 / 敏感操作审批</option>
            </select>
          </EditorField>
          <EditorField label={t("审批预览模板 (可选)", "Preview Template (optional)")}>
            <textarea
              className="input min-h-16 data-mono text-[11px]"
              value={approvalCfg.previewTemplate ?? ""}
              onChange={(event) =>
                patchConfig({
                  approvalGate: { ...approvalCfg, previewTemplate: event.target.value },
                })
              }
              placeholder="{{data}}"
            />
          </EditorField>
        </div>
      )}

      {action.type === "mcp_tool" && (
        <div className="space-y-2.5 p-2.5 rounded border border-sky-400/30 bg-sky-400/5">
          <EditorField label={t("MCP Server", "MCP Server")}>
            {mcpServers.length > 0 ? (
              <select
                className="input"
                value={mcpCfg.serverId}
                onChange={(event) =>
                  patchConfig({
                    mcpTool: { ...mcpCfg, serverId: event.target.value, toolName: "" },
                  })
                }
              >
                <option value="">{t("选择已配置的 MCP Server…", "Select MCP server…")}</option>
                {mcpServers.map((server) => (
                  <option key={server.id} value={server.id}>
                    {server.name} ({server.slug})
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="input data-mono"
                value={mcpCfg.serverId}
                onChange={(event) =>
                  patchConfig({
                    mcpTool: { ...mcpCfg, serverId: event.target.value },
                  })
                }
                placeholder="serverId"
              />
            )}
          </EditorField>

          <EditorField label={t("工具名称 (toolName)", "Tool Name")}>
            {selectedMcpServer && selectedMcpServer.tools.length > 0 ? (
              <select
                className="input data-mono"
                value={mcpCfg.toolName}
                onChange={(event) =>
                  patchConfig({
                    mcpTool: { ...mcpCfg, toolName: event.target.value },
                  })
                }
              >
                <option value="">{t("选择工具…", "Select tool…")}</option>
                {selectedMcpServer.tools.map((tool) => (
                  <option key={tool.exposedName} value={tool.name}>
                    {tool.name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="input data-mono"
                value={mcpCfg.toolName}
                onChange={(event) =>
                  patchConfig({
                    mcpTool: { ...mcpCfg, toolName: event.target.value },
                  })
                }
                placeholder="get_issue / search_docs"
              />
            )}
          </EditorField>

          <EditorField label={t("参数模板 JSON (argsTemplate)", "Arguments Template JSON")}>
            <textarea
              className="input min-h-20 data-mono text-[10px]"
              value={mcpArgsText}
              onChange={(event) => {
                const raw = event.target.value;
                setMcpArgsText(raw);
                if (!raw.trim()) {
                  setMcpArgsError("");
                  patchConfig({ mcpTool: { ...mcpCfg, argsTemplate: {} } });
                  return;
                }
                try {
                  const parsed = JSON.parse(raw);
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    setMcpArgsError("");
                    patchConfig({
                      mcpTool: { ...mcpCfg, argsTemplate: parsed as Record<string, unknown> },
                    });
                  } else {
                    setMcpArgsError(t("必须是 JSON 对象", "Must be a JSON object"));
                  }
                } catch {
                  setMcpArgsError(t("JSON 格式无效", "Invalid JSON"));
                }
              }}
            />
            {mcpArgsError && <p className="text-[9px] text-coral mt-1">{mcpArgsError}</p>}
          </EditorField>
        </div>
      )}

      {/* ===== Existing v1 Node Editors ===== */}
      {action.type === "create_todo" && (
        <>
          <EditorField label="待办标题">
            <input
              className="input"
              value={action.config.title ?? ""}
              onChange={(event) => patchConfig({ title: event.target.value })}
            />
          </EditorField>
          <EditorField label="负责人">
            <select
              className="input"
              value={action.config.assignee ?? "human"}
              onChange={(event) =>
                patchConfig({ assignee: event.target.value as "human" | "agent" })
              }
            >
              <option value="human">我</option>
              <option value="agent">Agent</option>
            </select>
          </EditorField>
        </>
      )}

      {action.type === "set_folder_status" && (
        <EditorField label="目标状态">
          <select
            className="input"
            value={action.config.status ?? "active"}
            onChange={(event) =>
              patchConfig({ status: event.target.value as WorkflowAction["config"]["status"] })
            }
          >
            <option value="active">进行中</option>
            <option value="paused">暂停</option>
            <option value="done">完成</option>
            <option value="archived">归档</option>
          </select>
        </EditorField>
      )}

      {(action.type === "write_timeline" || action.type === "notify") && (
        <EditorField label="内容">
          <textarea
            className="input min-h-24"
            value={action.config.message ?? ""}
            onChange={(event) => patchConfig({ message: event.target.value })}
          />
        </EditorField>
      )}

      {action.type === "send_feishu_message" &&
        (() => {
          const feishuAdapters = integrations.filter(
            (item) => item.config.mode === "feishu_app" || item.config.mode === "feishu_webhook",
          );
          const selectedAdapter = feishuAdapters.find(
            (item) => item.id === action.config.integrationId,
          );
          return (
            <>
              <EditorField label="飞书适配器">
                <select
                  className="input"
                  value={action.config.integrationId ?? ""}
                  onChange={(event) =>
                    patchConfig({
                      integrationId: event.target.value || null,
                      integrationTargetId: null,
                    })
                  }
                >
                  <option value="">请选择已配置适配器</option>
                  {feishuAdapters.map((integration) => (
                    <option key={integration.id} value={integration.id}>
                      {integration.name}
                      {integration.status === "connected" ? "" : "（未通过测试）"}
                    </option>
                  ))}
                </select>
                {selectedAdapter && selectedAdapter.status !== "connected" && (
                  <p className="text-[9px] text-amber-400 mt-1">
                    该适配器尚未通过测试连接，工作流不能启用。
                  </p>
                )}
              </EditorField>
              <EditorField label="授权目标群">
                <select
                  className="input"
                  value={action.config.integrationTargetId ?? ""}
                  onChange={(event) =>
                    patchConfig({ integrationTargetId: event.target.value || null })
                  }
                >
                  <option value="">请选择目标群</option>
                  {(selectedAdapter?.config.targets ?? []).map((target) => (
                    <option key={target.id} value={target.id}>
                      {target.name}
                    </option>
                  ))}
                </select>
              </EditorField>
              <EditorField label="纯文本消息模板">
                <textarea
                  className="input min-h-28"
                  value={action.config.messageTemplate ?? ""}
                  onChange={(event) => patchConfig({ messageTemplate: event.target.value })}
                  placeholder="例如：文案生成完成：{{data.title}}"
                />
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {["{{data}}", "{{data.title}}", "{{data.content}}", "{{meta.workflowId}}"].map(
                    (variable) => (
                      <button
                        key={variable}
                        type="button"
                        className="px-1.5 py-1 border border-white/10 text-[9px] data-mono text-ink-faint hover:text-phosphor-300"
                        onClick={() =>
                          patchConfig({
                            messageTemplate: `${action.config.messageTemplate ?? ""}${variable}`,
                          })
                        }
                      >
                        {variable}
                      </button>
                    ),
                  )}
                </div>
                <p className="text-[9px] text-ink-faint mt-1">
                  变量缺失时节点失败且不会发送残缺消息；不支持 JavaScript 表达式。
                </p>
              </EditorField>
            </>
          );
        })()}

      {action.type === "agent" && action.config.agent && (
        <>
          <EditorField label="模型配置">
            <select
              className="input"
              value={action.config.agent.modelProfileId ?? ""}
              onChange={(event) => patchAgent({ modelProfileId: event.target.value || null })}
            >
              <option value="">请选择模型</option>
              {modelProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} · {profile.model}
                  {profile.apiKeyConfigured ? "" : "（缺少 Key）"}
                </option>
              ))}
            </select>
            {action.config.agent.modelProfileId &&
              !modelProfiles.find(
                (profile) => profile.id === action.config.agent?.modelProfileId,
              )?.apiKeyConfigured && (
                <p className="text-[9px] text-amber-400 mt-1">
                  该模型尚未配置 API Key，运行前请
                  <Link to="/settings" className="underline ml-1">
                    前往设置
                  </Link>
                </p>
              )}
          </EditorField>
          <EditorField label="角色">
            <textarea
              className="input min-h-20"
              value={action.config.agent.role}
              onChange={(event) => patchAgent({ role: event.target.value })}
            />
          </EditorField>
          <EditorField label="任务提示词">
            <textarea
              className="input min-h-28"
              value={action.config.agent.prompt}
              onChange={(event) => patchAgent({ prompt: event.target.value })}
            />
          </EditorField>
          <EditorField label="输入来源">
            <select
              className="input"
              value={action.config.agent.inputSource}
              onChange={(event) =>
                patchAgent({
                  inputSource: event.target
                    .value as NonNullable<WorkflowAction["config"]["agent"]>["inputSource"],
                })
              }
            >
              <option value="previous">仅 Prompt + 上一节点 JSON（无需任务舱）</option>
              <option value="trigger_materials">触发事件新增图片</option>
              <option value="folder_images">任务舱全部图片</option>
              <option value="selected_materials">指定材料</option>
            </select>
          </EditorField>
          <EditorField label="输出格式">
            <select
              className="input"
              value={action.config.agent.outputFormat}
              onChange={(event) =>
                patchAgent({
                  outputFormat: event.target
                    .value as NonNullable<WorkflowAction["config"]["agent"]>["outputFormat"],
                })
              }
            >
              <option value="json">JSON</option>
              <option value="markdown">Markdown</option>
              <option value="text">纯文本</option>
            </select>
          </EditorField>
          {action.config.agent.outputFormat === "json" && (
            <EditorField label="JSON Schema（可选）">
              <textarea
                className="input min-h-24 data-mono"
                value={
                  action.config.agent.outputSchema
                    ? JSON.stringify(action.config.agent.outputSchema, null, 2)
                    : ""
                }
                onChange={(event) => {
                  try {
                    patchAgent({
                      outputSchema: event.target.value.trim()
                        ? JSON.parse(event.target.value)
                        : null,
                    });
                  } catch {
                    /* keep last valid schema */
                  }
                }}
                placeholder='{"type":"object"}'
              />
            </EditorField>
          )}
          <div className="grid grid-cols-2 gap-2">
            <EditorField label="Temperature">
              <input
                className="input"
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={action.config.agent.temperature ?? 0.2}
                onChange={(event) => patchAgent({ temperature: Number(event.target.value) })}
              />
            </EditorField>
            <EditorField label="最大输出 Token">
              <input
                className="input"
                type="number"
                min={128}
                value={action.config.agent.maxOutputTokens ?? 2048}
                onChange={(event) => patchAgent({ maxOutputTokens: Number(event.target.value) })}
              />
            </EditorField>
            <EditorField label="超时（秒）">
              <input
                className="input"
                type="number"
                min={5}
                value={(action.config.agent.timeoutMs ?? 60_000) / 1000}
                onChange={(event) => patchAgent({ timeoutMs: Number(event.target.value) * 1000 })}
              />
            </EditorField>
            <EditorField label="重试次数">
              <input
                className="input"
                type="number"
                min={0}
                max={3}
                value={action.config.agent.retryCount ?? 1}
                onChange={(event) => patchAgent({ retryCount: Number(event.target.value) })}
              />
            </EditorField>
          </div>
        </>
      )}

      {action.type === "save_artifact" && (
        <>
          <EditorField label="产物名称">
            <input
              className="input"
              value={action.config.artifactName ?? ""}
              onChange={(event) => patchConfig({ artifactName: event.target.value })}
            />
          </EditorField>
          <EditorField label="产物格式">
            <select
              className="input"
              value={action.config.artifactFormat ?? "markdown"}
              onChange={(event) =>
                patchConfig({
                  artifactFormat: event.target
                    .value as NonNullable<WorkflowAction["config"]["artifactFormat"]>,
                })
              }
            >
              <option value="markdown">Markdown</option>
              <option value="json">JSON</option>
              <option value="text">纯文本</option>
            </select>
          </EditorField>
          <p className="text-[10px] leading-relaxed text-ink-faint">
            只在该节点执行时写入任务舱材料库；上游 Agent 不会隐式创建文件。
          </p>
        </>
      )}

      {action.type === "run_agent" && (
        <p className="text-[10px] leading-relaxed text-ink-faint">
          目标任务舱需已启用 Agent；全局防重入仍然生效。
        </p>
      )}
    </div>
  );
}

function EditorField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-[10px] text-ink-muted mb-1.5">{label}</span>
      {children}
    </label>
  );
}
