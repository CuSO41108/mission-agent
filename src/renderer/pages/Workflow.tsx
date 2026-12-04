import { motion } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Workflow as WorkflowIcon,
  Plus,
  Zap,
  GitBranch,
  GitMerge,
  Filter,
  Play,
  Pencil,
  Trash2,
  Save,
  X,
  Loader2,
  History,
  ShieldAlert,
  Wrench,
  GitFork,
  Split,
} from "lucide-react";
import { useMissionStore } from "@/store/useMissionStore";
import { relativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/i18n";
import type {
  IntegrationAdapter,
  McpServerRecord,
  TaskFolder,
  UpsertWorkflowInput,
  WorkflowAction,
  WorkflowActionType,
  WorkflowCondition,
  WorkflowDataEdge,
  WorkflowGraphNode,
  WorkflowRule,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStepRunRecord,
} from "@/types";
import type { ModelProfile } from "@core/config";
import DagEdgeLayer from "@/components/workflow/DagEdgeLayer";
import WorkflowForkModal from "@/components/workflow/WorkflowForkModal";
import WorkflowNodeInspector from "@/components/workflow/WorkflowNodeInspector";
import WorkflowRunInspector from "@/components/workflow/WorkflowRunInspector";
import {
  ACTION_LABELS,
  CANVAS_NODE_HEIGHT,
  CANVAS_NODE_WIDTH,
  TRIGGER_LABELS,
  createEmptyDraft,
  defaultActionConfig,
  draftFromRule,
  formatStepLatency,
  genWorkflowId,
  getSourcePortsForNode,
  syncDraftGraph,
  workflowStepStatusDot,
} from "@/components/workflow/dagHelpers";

function nodeBorderTone(kind: string, actionType?: WorkflowActionType): string {
  if (kind === "trigger") return "border-amber-500/55";
  if (kind === "condition") return "border-violet/55";
  if (actionType === "router") return "border-violet/60";
  if (actionType === "join") return "border-phosphor-400/60";
  if (actionType === "approval_gate") return "border-amber-500/65";
  if (actionType === "mcp_tool") return "border-sky-400/60";
  return "border-jade/50";
}

function nodeTypeTag(kind: string, actionType?: WorkflowActionType): string {
  if (kind === "trigger") return "TRIGGER";
  if (kind === "condition") return "CONDITION";
  return (actionType ?? "action").toUpperCase();
}

export default function WorkflowPage() {
  const { locale, text: t } = usePreferences();
  const folders = useMissionStore((state) => state.folders);
  const workflows = useMissionStore((state) => state.workflows);
  const integrations = useMissionStore((state) => state.integrations);
  const toggle = useMissionStore((state) => state.toggleWorkflow);
  const createWorkflow = useMissionStore((state) => state.createWorkflow);
  const updateWorkflow = useMissionStore((state) => state.updateWorkflow);
  const deleteWorkflow = useMissionStore((state) => state.deleteWorkflow);
  const runWorkflow = useMissionStore((state) => state.runWorkflow);
  const requestCopilotMode = useMissionStore((state) => state.requestCopilotMode);
  const [searchParams, setSearchParams] = useSearchParams();
  const [editingId, setEditingId] = useState<string | null | "new">(null);
  const [draft, setDraft] = useState<UpsertWorkflowInput>(createEmptyDraft);
  const [selectedNodeId, setSelectedNodeId] = useState("node-trigger");
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [inspectedRunId, setInspectedRunId] = useState<string | null>(null);
  const [inspectedRunDetail, setInspectedRunDetail] = useState<WorkflowRunDetail | null>(null);
  const [loadingRunDetail, setLoadingRunDetail] = useState(false);
  const [forkTargetStep, setForkTargetStep] = useState<WorkflowStepRunRecord | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [modelProfiles, setModelProfiles] = useState<ModelProfile[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([]);

  useEffect(() => {
    void window.missionConsole
      .getConfig()
      .then((config) => setModelProfiles(config.models.profiles))
      .catch(() => setModelProfiles([]));
    if (typeof window.missionConsole?.listMcpServers === "function") {
      void window.missionConsole
        .listMcpServers()
        .then(setMcpServers)
        .catch(() => setMcpServers([]));
    }
  }, []);

  const enabledCount = useMemo(
    () => workflows.filter((workflow) => workflow.enabled).length,
    [workflows],
  );
  const totalRuns = useMemo(
    () => workflows.reduce((sum, workflow) => sum + workflow.runs, 0),
    [workflows],
  );

  const inspectRun = useCallback(
    async (runId: string, fallbackRun?: WorkflowRun) => {
      setInspectedRunId(runId);
      setLoadingRunDetail(true);
      try {
        const api = window.missionConsole;
        if (typeof api?.getWorkflowRunDetail === "function") {
          try {
            const detail = await api.getWorkflowRunDetail(runId);
            if (detail) {
              setInspectedRunDetail(detail);
              return;
            }
          } catch {
            // Fall through to legacy getWorkflowSteps when Wave 3 IPC handler is not yet registered
          }
        }
        const steps = await api.getWorkflowSteps(runId);
        const matchedRun = fallbackRun ?? runs.find((r) => r.id === runId);
        if (matchedRun) {
          setInspectedRunDetail({
            run: matchedRun,
            steps: steps.map((s) => ({
              ...s,
              nodeConfigHash: s.nodeConfigHash ?? null,
              reusedFromRunId: s.reusedFromRunId ?? null,
              latencyMs:
                s.latencyMs ??
                (s.startedAt && s.finishedAt ? Math.max(0, s.finishedAt - s.startedAt) : null),
              costUsd: s.costUsd ?? 0,
            })),
            checkpointStatus: null,
          });
        } else {
          setInspectedRunDetail(null);
        }
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
        setInspectedRunDetail(null);
      } finally {
        setLoadingRunDetail(false);
      }
    },
    [runs],
  );

  const openEditor = useCallback((rule?: WorkflowRule) => {
    setEditingId(rule?.id ?? "new");
    setDraft(rule ? draftFromRule(rule) : createEmptyDraft());
    setSelectedNodeId("node-trigger");
    setRuns([]);
    setInspectedRunId(null);
    setInspectedRunDetail(null);
    setForkTargetStep(null);
    setError("");
    setMessage("");
    if (rule) {
      void window.missionConsole.getWorkflowRuns(rule.id).then(setRuns);
    }
  }, []);

  useEffect(() => {
    const editId = searchParams.get("edit");
    if (!editId) return;
    const workflow = workflows.find((item) => item.id === editId);
    if (!workflow) return;
    openEditor(workflow);
    setSearchParams({}, { replace: true });
  }, [searchParams, setSearchParams, workflows, openEditor]);

  const save = async () => {
    if (busy) return;
    setBusy("save");
    setError("");
    const normalizedPayload: UpsertWorkflowInput = {
      ...draft,
      graph: syncDraftGraph(draft),
    };
    try {
      if (editingId === "new") {
        const created = await createWorkflow(normalizedPayload);
        setEditingId(created.id);
        setDraft(draftFromRule(created));
        setMessage(t("工作流已创建", "Workflow created"));
      } else if (editingId) {
        const updated = await updateWorkflow(editingId, normalizedPayload);
        setDraft(draftFromRule(updated));
        setMessage(t("工作流已保存", "Workflow saved"));
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const run = async (rule: WorkflowRule) => {
    if (busy) return;
    setBusy(`run:${rule.id}`);
    setError("");
    try {
      const result = await runWorkflow(rule.id, rule.trigger.folderId ?? null);
      setMessage(
        result.status === "success"
          ? `执行成功：${result.message}`
          : `执行失败：${result.message}`,
      );
      if (editingId === rule.id) {
        const latestRuns = await window.missionConsole.getWorkflowRuns(rule.id);
        setRuns(latestRuns);
        await inspectRun(result.id, result);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (rule: WorkflowRule) => {
    if (!window.confirm(`永久删除工作流“${rule.name}”？执行记录也会一并删除。`)) return;
    setBusy(`delete:${rule.id}`);
    try {
      await deleteWorkflow(rule.id);
      if (editingId === rule.id) setEditingId(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const resumeRun = async (runId: string) => {
    if (busy || !editingId || editingId === "new") return;
    setBusy(`resume:${runId}`);
    setError("");
    try {
      const result = await window.missionConsole.resumeWorkflow(runId);
      setMessage(
        result.status === "success"
          ? `恢复执行成功：${result.message}`
          : `恢复执行失败：${result.message}`,
      );
      const latestRuns = await window.missionConsole.getWorkflowRuns(editingId);
      setRuns(latestRuns);
      await inspectRun(result.id, result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const handleForkedRun = async (forkedRun: WorkflowRun) => {
    setForkTargetStep(null);
    setMessage(
      t(
        `分叉重放已创建：RUN ${forkedRun.id.slice(0, 10)} (${forkedRun.status})`,
        `Forked replay created: RUN ${forkedRun.id.slice(0, 10)} (${forkedRun.status})`,
      ),
    );
    if (editingId && editingId !== "new") {
      try {
        const latestRuns = await window.missionConsole.getWorkflowRuns(editingId);
        setRuns(latestRuns);
      } catch {
        setRuns((prev) => [forkedRun, ...prev.filter((r) => r.id !== forkedRun.id)]);
      }
    }
    await inspectRun(forkedRun.id, forkedRun);
  };

  const graph = useMemo(() => draft.graph ?? syncDraftGraph(draft), [draft]);

  return (
    <div className="p-5 space-y-5 max-w-[1500px] mx-auto">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <p className="text-[11px] text-ink-faint mb-1">
            {t("编排本地自动化规则 · 支持 DAG v2 分支与时间旅行重放", "Build local automation DAGs with branching & time-travel replay")}
          </p>
          <h1 className="font-display font-semibold text-2xl text-ink">
            {t("工作流", "Workflows")}{" "}
            <span className="text-ink-faint">
              {enabledCount}/{workflows.length}
            </span>
          </h1>
          <p className="text-[12px] text-ink-muted mt-1">
            {t(
              `${enabledCount} 条规则运行中 · 累计真实执行 ${totalRuns} 次`,
              `${enabledCount} enabled · ${totalRuns} recorded runs`,
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button className="btn-ghost" onClick={() => requestCopilotMode("draft")}>
            {t("让 Copilot 创建", "Create with Copilot")}
          </button>
          <button className="btn-phosphor" onClick={() => openEditor()}>
            <Plus className="w-3 h-3" /> {t("手动创建", "Create manually")}
          </button>
        </div>
      </div>

      {(error || message) && (
        <div
          className={cn(
            "border px-3 py-2 text-[11px] rounded",
            error
              ? "border-coral/35 bg-coral/8 text-coral"
              : "border-jade/35 bg-jade/8 text-jade",
          )}
        >
          {error || message}
        </div>
      )}

      {editingId && (
        <WorkflowEditor
          draft={draft}
          setDraft={setDraft}
          folders={folders}
          selectedNodeId={selectedNodeId}
          setSelectedNodeId={setSelectedNodeId}
          runs={runs}
          inspectedRunId={inspectedRunId}
          inspectedRunDetail={inspectedRunDetail}
          loadingRunDetail={loadingRunDetail}
          onInspectRun={(runId) => void inspectRun(runId)}
          onCloseInspector={() => {
            setInspectedRunId(null);
            setInspectedRunDetail(null);
          }}
          onForkStep={(step) => setForkTargetStep(step)}
          modelProfiles={modelProfiles}
          integrations={integrations}
          mcpServers={mcpServers}
          saving={busy === "save"}
          resumingRunId={busy?.startsWith("resume:") ? busy.slice("resume:".length) : null}
          onResumeRun={(runId) => void resumeRun(runId)}
          onSave={() => void save()}
          onClose={() => setEditingId(null)}
        />
      )}

      {forkTargetStep && inspectedRunDetail && (
        <WorkflowForkModal
          run={inspectedRunDetail.run}
          step={forkTargetStep}
          node={graph.nodes.find((n) => n.id === forkTargetStep.stepId) ?? null}
          modelProfiles={modelProfiles}
          onClose={() => setForkTargetStep(null)}
          onForked={(forkedRun) => void handleForkedRun(forkedRun)}
        />
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {workflows.map((workflow, index) => (
          <motion.article
            key={workflow.id}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: index * 0.035 }}
            className={cn(
              "panel p-4",
              workflow.enabled ? "border-phosphor-400/30" : "border-white/5 opacity-75",
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-8 h-8 shrink-0 grid place-items-center border border-phosphor-400/30 text-phosphor-400 rounded">
                  <WorkflowIcon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="font-display font-bold text-[13px] text-ink truncate">
                      {workflow.name}
                    </h3>
                    {workflow.graph?.schemaVersion === 2 && (
                      <span className="chip border-violet/40 bg-violet/10 text-violet data-mono">
                        DAG v2
                      </span>
                    )}
                  </div>
                  <p className="text-[9px] data-mono text-ink-faint mt-1">
                    RUNS {workflow.runs} · {TRIGGER_LABELS[workflow.trigger.type]}
                  </p>
                </div>
              </div>
              <button
                onClick={() => void toggle(workflow.id)}
                className={cn(
                  "relative w-9 h-5 rounded-full",
                  workflow.enabled ? "bg-phosphor-400/30" : "bg-white/8",
                )}
              >
                <span
                  className={cn(
                    "absolute top-0.5 w-4 h-4 rounded-full transition-all",
                    workflow.enabled ? "left-[20px] bg-phosphor-400" : "left-0.5 bg-ink-muted",
                  )}
                />
              </button>
            </div>
            <div className="mt-3 space-y-2 text-[11px] text-ink-muted">
              <FlowSummary icon={Zap} label="触发" value={workflow.trigger.label} />
              {workflow.conditions.length > 0 && (
                <FlowSummary
                  icon={Filter}
                  label="条件"
                  value={`${workflow.conditions.length} 个条件`}
                />
              )}
              <FlowSummary
                icon={GitBranch}
                label="动作"
                value={workflow.actions.map((action) => ACTION_LABELS[action.type]).join(" → ")}
              />
            </div>
            {workflow.lastStatus === "failed" && (
              <p className="mt-3 text-[10px] text-coral">最近失败：{workflow.lastError}</p>
            )}
            <div className="flex items-center justify-between mt-3 pt-3 border-t border-white/5">
              <span className="text-[10px] data-mono text-ink-faint">
                {workflow.enabled ? "RUNNING" : "PAUSED"} ·{" "}
                {workflow.lastRun ? relativeTime(workflow.lastRun, locale) : "NEVER"}
              </span>
              <div className="flex items-center gap-1">
                <button
                  className="btn-icon"
                  title="编辑"
                  onClick={() => openEditor(workflow)}
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  className="btn-icon"
                  title="手动运行"
                  disabled={busy !== null}
                  onClick={() => void run(workflow)}
                >
                  {busy === `run:${workflow.id}` ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Play className="w-3.5 h-3.5" />
                  )}
                </button>
                <button
                  className="btn-icon text-coral"
                  title="删除"
                  disabled={busy !== null}
                  onClick={() => void remove(workflow)}
                >
                  {busy === `delete:${workflow.id}` ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            </div>
          </motion.article>
        ))}
        {workflows.length === 0 && (
          <button
            onClick={() => openEditor()}
            className="panel min-h-40 border-dashed grid place-items-center text-ink-faint hover:text-phosphor-400"
          >
            <span className="flex items-center gap-2">
              <Plus className="w-4 h-4" />
              创建第一条本地工作流
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

function WorkflowEditor({
  draft,
  setDraft,
  folders,
  selectedNodeId,
  setSelectedNodeId,
  runs,
  inspectedRunId,
  inspectedRunDetail,
  loadingRunDetail,
  onInspectRun,
  onCloseInspector,
  onForkStep,
  modelProfiles,
  integrations,
  mcpServers,
  saving,
  resumingRunId,
  onResumeRun,
  onSave,
  onClose,
}: {
  draft: UpsertWorkflowInput;
  setDraft: React.Dispatch<React.SetStateAction<UpsertWorkflowInput>>;
  folders: TaskFolder[];
  selectedNodeId: string;
  setSelectedNodeId: (id: string) => void;
  runs: WorkflowRun[];
  inspectedRunId: string | null;
  inspectedRunDetail: WorkflowRunDetail | null;
  loadingRunDetail: boolean;
  onInspectRun: (runId: string) => void;
  onCloseInspector: () => void;
  onForkStep: (step: WorkflowStepRunRecord) => void;
  modelProfiles: ModelProfile[];
  integrations: IntegrationAdapter[];
  mcpServers: McpServerRecord[];
  saving: boolean;
  resumingRunId: string | null;
  onResumeRun: (runId: string) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const { text: t } = usePreferences();
  const canvasRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<{
    nodeId: string;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<{
    sourceNodeId: string;
    sourcePort: string;
    cursorX: number;
    cursorY: number;
  } | null>(null);

  const graph = useMemo(() => draft.graph ?? syncDraftGraph(draft), [draft]);
  const selectedLayout = draft.layout.find((node) => node.id === selectedNodeId) ?? null;

  const stepByNodeId = useMemo(() => {
    const map: Record<string, WorkflowStepRunRecord> = {};
    if (inspectedRunDetail) {
      for (const step of inspectedRunDetail.steps) {
        map[step.stepId] = step;
      }
    }
    return map;
  }, [inspectedRunDetail]);

  const addCondition = () => {
    const condition: WorkflowCondition = {
      id: genWorkflowId("condition"),
      field: "folder_status",
      op: "eq",
      value: "active",
    };
    setDraft((current) => ({
      ...current,
      conditions: [...current.conditions, condition],
      layout: [
        ...current.layout,
        {
          id: `node-${condition.id}`,
          kind: "condition",
          refId: condition.id,
          x: 240,
          y: 190 + current.conditions.length * 80,
        },
      ],
    }));
    setSelectedNodeId(`node-${condition.id}`);
  };

  const addAction = (type: WorkflowActionType = "write_timeline") => {
    const action: WorkflowAction = {
      id: genWorkflowId("action"),
      type,
      label: ACTION_LABELS[type],
      config: defaultActionConfig(type, modelProfiles),
    };
    setDraft((current) => {
      const currentGraph = current.graph ?? syncDraftGraph(current);
      const prevNode = currentGraph.nodes[currentGraph.nodes.length - 1];
      const nextX = prevNode ? Math.min(720, prevNode.x + 220) : 280;
      const nextY = 64 + ((current.actions.length % 4) * 92);
      const nextEdge: WorkflowDataEdge | null = prevNode
        ? {
            id: genWorkflowId("edge"),
            sourceNodeId: prevNode.id,
            sourcePort: getSourcePortsForNode(prevNode)[0] ?? "output",
            targetNodeId: action.id,
            targetPort: "input",
            kind: "data",
          }
        : null;
      const nextDraft: UpsertWorkflowInput = {
        ...current,
        actions: [...current.actions, action],
        layout: [
          ...current.layout,
          { id: `node-${action.id}`, kind: "action", refId: action.id, x: nextX, y: nextY },
        ],
        graph: {
          ...currentGraph,
          edges: nextEdge ? [...currentGraph.edges, nextEdge] : currentGraph.edges,
        },
      };
      return { ...nextDraft, graph: syncDraftGraph(nextDraft) };
    });
    setSelectedNodeId(`node-${action.id}`);
  };

  const addEdge = (
    sourceNodeId: string,
    sourcePort: string,
    targetNodeId: string,
    label?: string,
  ) => {
    if (sourceNodeId === targetNodeId || targetNodeId === "trigger") return;
    setDraft((current) => {
      const currentGraph = current.graph ?? syncDraftGraph(current);
      const duplicate = currentGraph.edges.some(
        (e) =>
          e.sourceNodeId === sourceNodeId &&
          e.sourcePort === sourcePort &&
          e.targetNodeId === targetNodeId,
      );
      if (duplicate) return current;
      const edge: WorkflowDataEdge = {
        id: genWorkflowId("edge"),
        sourceNodeId,
        sourcePort: sourcePort || "output",
        targetNodeId,
        targetPort: "input",
        ...(label ? { label } : {}),
        kind: "data",
      };
      const nextDraft: UpsertWorkflowInput = {
        ...current,
        graph: {
          ...currentGraph,
          edges: [...currentGraph.edges, edge],
        },
      };
      return { ...nextDraft, graph: syncDraftGraph(nextDraft) };
    });
  };

  const deleteEdge = (edgeId: string) => {
    setDraft((current) => {
      const currentGraph = current.graph ?? syncDraftGraph(current);
      const nextDraft: UpsertWorkflowInput = {
        ...current,
        graph: {
          ...currentGraph,
          edges: currentGraph.edges.filter((e) => e.id !== edgeId),
        },
      };
      return { ...nextDraft, graph: syncDraftGraph(nextDraft) };
    });
    if (selectedEdgeId === edgeId) setSelectedEdgeId(null);
  };

  const removeSelected = () => {
    if (!selectedLayout || selectedLayout.kind === "trigger") return;
    setDraft((current) => {
      const currentGraph = current.graph ?? syncDraftGraph(current);
      const nextDraft: UpsertWorkflowInput = {
        ...current,
        conditions: current.conditions.filter((c) => c.id !== selectedLayout.refId),
        actions: current.actions.filter((a) => a.id !== selectedLayout.refId),
        layout: current.layout.filter((node) => node.id !== selectedLayout.id),
        graph: {
          ...currentGraph,
          edges: currentGraph.edges.filter(
            (e) =>
              e.sourceNodeId !== selectedLayout.refId && e.targetNodeId !== selectedLayout.refId,
          ),
        },
      };
      return { ...nextDraft, graph: syncDraftGraph(nextDraft) };
    });
    setSelectedNodeId("node-trigger");
  };

  const pointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    if (connecting) {
      setConnecting((prev) =>
        prev
          ? {
              ...prev,
              cursorX: event.clientX - rect.left + canvasRef.current!.scrollLeft,
              cursorY: event.clientY - rect.top + canvasRef.current!.scrollTop,
            }
          : null,
      );
      return;
    }
    if (!dragging) return;
    const x = Math.max(
      12,
      Math.round(event.clientX - rect.left + canvasRef.current.scrollLeft - dragging.offsetX),
    );
    const y = Math.max(
      12,
      Math.round(event.clientY - rect.top + canvasRef.current.scrollTop - dragging.offsetY),
    );
    setDraft((current) => {
      const nextLayout = current.layout.map((node) =>
        node.id === dragging.nodeId ? { ...node, x, y } : node,
      );
      const nextDraft = { ...current, layout: nextLayout };
      return { ...nextDraft, graph: syncDraftGraph(nextDraft) };
    });
  };

  const graphNodeById = useMemo(
    () => new Map<string, WorkflowGraphNode>(graph.nodes.map((n) => [n.id, n])),
    [graph.nodes],
  );

  return (
    <section className="panel overflow-hidden">
      <header className="px-4 py-3 border-b border-white/5 flex items-center gap-3 flex-wrap">
        <input
          value={draft.name}
          onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
          placeholder="工作流名称"
          className="input flex-1 max-w-md"
        />
        <span
          className={cn(
            "chip data-mono font-semibold",
            graph.schemaVersion === 2
              ? "border-violet/40 bg-violet/10 text-violet"
              : "border-obsidian-700 bg-obsidian-850 text-ink-faint",
          )}
        >
          SCHEMA v{graph.schemaVersion} · {graph.nodes.length}N / {graph.edges.length}E
        </span>
        <label className="flex items-center gap-2 text-[11px] text-ink-muted">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) =>
              setDraft((current) => ({ ...current, enabled: event.target.checked }))
            }
          />
          保存后启用
        </label>
        <div className="ml-auto flex items-center gap-2">
          <button className="btn-ghost" onClick={onClose}>
            <X className="w-3 h-3" />
            关闭
          </button>
          <button className="btn-phosphor" disabled={saving} onClick={onSave}>
            {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
            保存
          </button>
        </div>
      </header>

      <div className="grid grid-cols-[196px_minmax(420px,1fr)_300px] min-h-[480px]">
        {/* Left Palette + Run History */}
        <aside className="p-3 border-r border-white/5 space-y-2.5 overflow-y-auto max-h-[600px]">
          <p className="text-[10px] data-mono text-ink-faint uppercase">
            {t("DAG v2 控制与扩展节点", "DAG v2 Nodes")}
          </p>
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => addAction("router")}
              className="w-full p-2 rounded border border-violet/35 text-[11px] text-violet flex items-center gap-2 hover:bg-violet/8 transition-colors"
            >
              <Split className="w-3 h-3 shrink-0" />
              {t("条件路由 (Router)", "Router Branch")}
            </button>
            <button
              type="button"
              onClick={() => addAction("join")}
              className="w-full p-2 rounded border border-phosphor-400/35 text-[11px] text-phosphor-400 flex items-center gap-2 hover:bg-phosphor-400/8 transition-colors"
            >
              <GitMerge className="w-3 h-3 shrink-0" />
              {t("分支汇合 (Join)", "Join Merge")}
            </button>
            <button
              type="button"
              onClick={() => addAction("approval_gate")}
              className="w-full p-2 rounded border border-amber-500/40 text-[11px] text-amber-500 flex items-center gap-2 hover:bg-amber-500/8 transition-colors"
            >
              <ShieldAlert className="w-3 h-3 shrink-0" />
              {t("审批门 (Approval)", "Approval Gate")}
            </button>
            <button
              type="button"
              onClick={() => addAction("mcp_tool")}
              className="w-full p-2 rounded border border-sky-400/40 text-[11px] text-sky-400 flex items-center gap-2 hover:bg-sky-400/8 transition-colors"
            >
              <Wrench className="w-3 h-3 shrink-0" />
              {t("MCP 工具节点", "MCP Tool")}
            </button>
          </div>

          <p className="text-[10px] data-mono text-ink-faint uppercase pt-2 border-t border-white/5">
            {t("基础执行节点", "Core Nodes")}
          </p>
          <div className="space-y-1.5">
            <div className="p-1.5 rounded border border-amber-500/30 text-[10px] text-amber-500 flex items-center gap-2">
              <Zap className="w-3 h-3" />
              单一触发器
            </div>
            <button
              type="button"
              onClick={addCondition}
              className="w-full p-1.5 rounded border border-violet/30 text-[11px] text-violet flex items-center gap-2 hover:bg-violet/5"
            >
              <Plus className="w-3 h-3" />
              添加前置条件
            </button>
            <button
              type="button"
              onClick={() => addAction("agent")}
              className="w-full p-1.5 rounded border border-phosphor-400/35 text-[11px] text-phosphor-400 flex items-center gap-2 hover:bg-phosphor-400/5"
            >
              <Plus className="w-3 h-3" />
              添加 Agent
            </button>
            <button
              type="button"
              onClick={() => addAction("save_artifact")}
              className="w-full p-1.5 rounded border border-jade/30 text-[11px] text-jade flex items-center gap-2 hover:bg-jade/5"
            >
              <Plus className="w-3 h-3" />
              添加保存产物
            </button>
            <button
              type="button"
              onClick={() => addAction("send_feishu_message")}
              className="w-full p-1.5 rounded border border-sky-400/30 text-[11px] text-sky-400 flex items-center gap-2 hover:bg-sky-400/5"
            >
              <Plus className="w-3 h-3" />
              添加飞书消息
            </button>
            <button
              type="button"
              onClick={() => addAction("write_timeline")}
              className="w-full p-1.5 rounded border border-jade/30 text-[11px] text-jade flex items-center gap-2 hover:bg-jade/5"
            >
              <Plus className="w-3 h-3" />
              添加本地动作
            </button>
          </div>

          <div className="pt-3 border-t border-white/5">
            <p className="text-[10px] data-mono text-ink-faint uppercase flex items-center gap-1">
              <History className="w-3 h-3" />
              {t("执行历史（点击叠加）", "Run History")}
            </p>
            <div className="mt-2 space-y-1.5 max-h-52 overflow-auto">
              {runs.map((run) => {
                const isInspected = inspectedRunId === run.id;
                return (
                  <div
                    key={run.id}
                    onClick={() => onInspectRun(run.id)}
                    className={cn(
                      "text-[9px] rounded border p-2 cursor-pointer transition-colors",
                      isInspected
                        ? "border-phosphor-400/60 bg-phosphor-400/10"
                        : "border-white/5 hover:border-phosphor-400/30 bg-obsidian-850/40",
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        className={cn(
                          "data-mono font-semibold",
                          run.status === "success"
                            ? "text-jade"
                            : run.status === "running"
                              ? "text-amber-400"
                              : "text-coral",
                        )}
                      >
                        {run.status.toUpperCase()}
                      </span>
                      <span className="data-mono text-ink-faint">{run.id.slice(0, 7)}</span>
                    </div>
                    {run.forkFromStepId && (
                      <div className="mt-1 inline-flex items-center gap-1 text-violet data-mono">
                        <GitFork className="w-2.5 h-2.5" />
                        FORK @ {run.forkFromStepId}
                      </div>
                    )}
                    <p className="text-ink-faint mt-1 line-clamp-2">{run.message}</p>
                    {(run.status === "failed" || run.status === "interrupted") && (
                      <div className="mt-1.5" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="text-phosphor-400 hover:underline"
                          onClick={() => onResumeRun(run.id)}
                          disabled={Boolean(resumingRunId)}
                        >
                          {resumingRunId === run.id ? "恢复中…" : "断点续跑"}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
              {runs.length === 0 && (
                <p className="text-[10px] text-ink-faint">尚无执行记录</p>
              )}
            </div>
          </div>
        </aside>

        {/* Center Interactive DAG Canvas */}
        <div
          ref={canvasRef}
          onPointerMove={pointerMove}
          onPointerUp={() => {
            setDragging(null);
            setConnecting(null);
          }}
          onClick={() => {
            setSelectedEdgeId(null);
            setConnecting(null);
          }}
          className="relative bg-grid-faint bg-[length:24px_24px] overflow-auto min-h-[480px]"
        >
          {/* Canvas Hint Strip */}
          <div className="sticky top-2 left-2 z-20 inline-flex items-center gap-2 ml-2 mt-2 px-2.5 py-1 rounded border border-obsidian-700 bg-obsidian-800/90 text-[10px] text-ink-faint backdrop-blur-xs">
            <span>
              {connecting
                ? t(
                    `连线中：点击目标节点完成 [${connecting.sourcePort}] 连接（点击空白取消）`,
                    `Connecting [${connecting.sourcePort}]: click target node to finish`,
                  )
                : t(
                    "拖拽节点排布 · 点击右侧端口圆点连线 · 点击连线可删除",
                    "Drag nodes · Click output port to connect · Click edge to delete",
                  )}
            </span>
          </div>

          <div className="relative min-w-[960px] min-h-[520px]">
            <DagEdgeLayer
              nodes={graph.nodes}
              edges={graph.edges}
              selectedEdgeId={selectedEdgeId}
              onSelectEdge={setSelectedEdgeId}
              onDeleteEdge={deleteEdge}
              stepByNodeId={stepByNodeId}
              connectingPreview={connecting}
            />

            {draft.layout.map((node) => {
              const condition =
                node.kind === "condition"
                  ? draft.conditions.find((item) => item.id === node.refId)
                  : null;
              const action =
                node.kind === "action"
                  ? draft.actions.find((item) => item.id === node.refId)
                  : null;
              const graphNode =
                node.kind === "trigger"
                  ? graphNodeById.get("trigger")
                  : node.kind === "action"
                    ? graphNodeById.get(node.refId)
                    : undefined;
              const label =
                node.kind === "trigger"
                  ? draft.trigger.label
                  : condition
                    ? `${condition.field} ${condition.op}`
                    : action
                      ? action.label
                      : "未知节点";
              const ports = graphNode ? getSourcePortsForNode(graphNode) : [];
              const liveStep =
                node.kind === "trigger"
                  ? stepByNodeId["trigger"]
                  : node.kind === "action"
                    ? stepByNodeId[node.refId]
                    : undefined;
              const isReused = Boolean(liveStep?.reusedFromRunId);
              const isConnectTarget =
                Boolean(connecting) &&
                node.kind === "action" &&
                connecting?.sourceNodeId !== node.refId;

              return (
                <div
                  key={node.id}
                  data-node-id={node.id}
                  style={{
                    left: node.x,
                    top: node.y,
                    width: CANVAS_NODE_WIDTH,
                    minHeight: CANVAS_NODE_HEIGHT,
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (connecting && node.kind === "action" && connecting.sourceNodeId !== node.refId) {
                      addEdge(connecting.sourceNodeId, connecting.sourcePort, node.refId);
                      setConnecting(null);
                      return;
                    }
                    setSelectedNodeId(node.id);
                    setSelectedEdgeId(null);
                  }}
                  onPointerDown={(event) => {
                    if (connecting) return;
                    if (!canvasRef.current) return;
                    const rect = canvasRef.current.getBoundingClientRect();
                    setDragging({
                      nodeId: node.id,
                      offsetX: event.clientX - rect.left + canvasRef.current.scrollLeft - node.x,
                      offsetY: event.clientY - rect.top + canvasRef.current.scrollTop - node.y,
                    });
                    setSelectedNodeId(node.id);
                  }}
                  className={cn(
                    "absolute px-2.5 py-2 text-left border rounded bg-obsidian-800/95 select-none cursor-grab active:cursor-grabbing shadow-sm transition-shadow",
                    nodeBorderTone(node.kind, action?.type),
                    selectedNodeId === node.id && "ring-2 ring-phosphor-400/75",
                    isConnectTarget && "ring-2 ring-jade/70 cursor-crosshair",
                  )}
                >
                  {/* Input Port Handle */}
                  {node.kind !== "trigger" && (
                    <span
                      className={cn(
                        "absolute -left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full border-2 bg-obsidian-900",
                        isConnectTarget
                          ? "border-jade scale-125"
                          : "border-phosphor-400",
                      )}
                      title={t("输入端口 (input)", "Input port")}
                    />
                  )}

                  {/* Output Port Handles (supports multiple ports on Router!) */}
                  {graphNode &&
                    ports.map((port, idx) => {
                      const topPct =
                        ports.length <= 1
                          ? 50
                          : 22 + (56 * idx) / (ports.length - 1);
                      return (
                        <button
                          key={port}
                          type="button"
                          style={{ top: `${topPct}%` }}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (!canvasRef.current) return;
                            const rect = canvasRef.current.getBoundingClientRect();
                            setConnecting({
                              sourceNodeId: graphNode.id,
                              sourcePort: port,
                              cursorX:
                                event.clientX - rect.left + canvasRef.current.scrollLeft,
                              cursorY:
                                event.clientY - rect.top + canvasRef.current.scrollTop,
                            });
                          }}
                          title={t(`点击从端口 [${port}] 拉出连线`, `Connect from port [${port}]`)}
                          className={cn(
                            "absolute -right-2 -translate-y-1/2 w-3.5 h-3.5 rounded-full border-2 bg-obsidian-900 hover:scale-125 transition-transform z-10",
                            port === "true"
                              ? "border-jade"
                              : port === "false"
                                ? "border-amber-400"
                                : "border-phosphor-400",
                          )}
                        />
                      );
                    })}

                  {/* Node Header: type tag + live run status dot */}
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-[9px] data-mono text-ink-faint truncate">
                      {nodeTypeTag(node.kind, action?.type)}
                    </span>
                    {liveStep && (
                      <span
                        className={cn(
                          "w-2 h-2 rounded-full shrink-0",
                          workflowStepStatusDot(liveStep.status),
                        )}
                        title={`Step status: ${liveStep.status}`}
                      />
                    )}
                  </div>

                  {/* Node Title */}
                  <span className="block text-[11px] font-medium text-ink truncate mt-0.5">
                    {label}
                  </span>

                  {/* Live Run Telemetry Overlay on Canvas Node */}
                  {liveStep ? (
                    <div className="mt-1.5 pt-1 border-t border-obsidian-700/70 flex items-center justify-between gap-1 text-[9px] data-mono">
                      {isReused ? (
                        <span className="px-1 py-0.5 rounded border border-jade/40 bg-jade/12 text-jade font-semibold">
                          REUSED · $0
                        </span>
                      ) : (
                        <span className="text-ink-faint truncate">
                          {formatStepLatency(liveStep.latencyMs)} · $
                          {(liveStep.costUsd ?? 0).toFixed(4)}
                        </span>
                      )}
                      {node.kind !== "trigger" && (
                        <button
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            onForkStep(liveStep);
                          }}
                          title={t("从此节点分叉重放", "Fork & Replay from this step")}
                          className="inline-flex items-center gap-0.5 text-phosphor-400 hover:underline shrink-0"
                        >
                          <GitFork className="w-2.5 h-2.5" />
                          Fork
                        </button>
                      )}
                    </div>
                  ) : (
                    action?.type === "router" && (
                      <div className="mt-1 text-[9px] data-mono text-violet truncate">
                        ports: {ports.join(", ")}
                      </div>
                    )
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Right Inspector Panel */}
        <WorkflowNodeInspector
          draft={draft}
          setDraft={setDraft}
          selectedLayout={selectedLayout}
          selectedEdgeId={selectedEdgeId}
          folders={folders}
          modelProfiles={modelProfiles}
          integrations={integrations}
          mcpServers={mcpServers}
          onAddEdge={addEdge}
          onDeleteEdge={deleteEdge}
          onRemoveSelectedNode={removeSelected}
        />
      </div>

      {/* Bottom Live Run Inspector Overlay */}
      {(inspectedRunId || loadingRunDetail) && (
        <WorkflowRunInspector
          detail={inspectedRunDetail}
          loading={loadingRunDetail}
          nodes={graph.nodes}
          resuming={resumingRunId === inspectedRunId}
          onResumeRun={onResumeRun}
          onForkStep={onForkStep}
          onClose={onCloseInspector}
        />
      )}
    </section>
  );
}

function FlowSummary({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Zap;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <Icon className="w-3 h-3 text-phosphor-400 shrink-0" />
      <span className="text-[9px] uppercase data-mono text-ink-faint w-8">{label}</span>
      <span className="truncate">{value}</span>
    </div>
  );
}
