import type {
  UpsertWorkflowInput,
  WorkflowAction,
  WorkflowActionType,
  WorkflowDataEdge,
  WorkflowGraph,
  WorkflowGraphNode,
  WorkflowNodeLayout,
  WorkflowRule,
  WorkflowStepStatus,
} from "@/types";
import type { ModelProfile } from "@core/config";

export const CANVAS_NODE_WIDTH = 176;
export const CANVAS_NODE_HEIGHT = 70;

export const TRIGGER_LABELS = {
  manual: "手动执行",
  schedule: "定时执行",
  todo_created: "待办创建",
  todo_completed: "待办完成",
  material_added: "材料添加",
  folder_status_changed: "任务舱状态变化",
} as const;

export const ACTION_LABELS: Record<WorkflowActionType, string> = {
  create_todo: "创建待办",
  set_folder_status: "修改任务舱状态",
  agent: "运行可配置 Agent",
  run_agent: "运行 Agent",
  write_timeline: "写入时间线",
  notify: "发送应用内通知",
  send_feishu_message: "发送飞书消息",
  save_artifact: "保存产物",
  router: "条件路由",
  join: "分支汇合",
  approval_gate: "人工审批门",
  mcp_tool: "调用 MCP 工具",
};

export const V2_NODE_TYPES = new Set<WorkflowActionType>([
  "router",
  "join",
  "approval_gate",
  "mcp_tool",
]);

export function genWorkflowId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function defaultActionConfig(
  type: WorkflowActionType,
  profiles: ModelProfile[],
): WorkflowAction["config"] {
  if (type === "agent") {
    return {
      agent: {
        modelProfileId: profiles[0]?.id ?? null,
        role: "你是一个严谨的任务处理 Agent。",
        prompt: "根据输入 JSON 完成任务，并严格遵守输出格式。",
        inputSource: "previous",
        outputFormat: "json",
        outputSchema: null,
        temperature: 0.2,
        maxOutputTokens: 2048,
        timeoutMs: 60_000,
        retryCount: 1,
      },
    };
  }
  if (type === "save_artifact") {
    return { artifactName: "工作流产物", artifactFormat: "markdown" };
  }
  if (type === "send_feishu_message") {
    return { integrationId: null, integrationTargetId: null, messageTemplate: "{{data}}" };
  }
  if (type === "write_timeline") {
    return { message: "工作流已执行" };
  }
  if (type === "router") {
    return {
      router: {
        mode: "expression",
        rules: [
          {
            port: "true",
            field: "data.priority",
            op: "eq",
            value: "high",
          },
        ],
        defaultPort: "false",
      },
    };
  }
  if (type === "join") {
    return {
      join: {
        mode: "all",
        onBranchError: "fail_fast",
      },
    };
  }
  if (type === "approval_gate") {
    return {
      approvalGate: {
        title: "人工确认继续执行",
        riskTier: "T2",
        previewTemplate: "{{data}}",
      },
    };
  }
  if (type === "mcp_tool") {
    return {
      mcpTool: {
        serverId: "",
        toolName: "",
        argsTemplate: {},
      },
    };
  }
  return {};
}

export function getSourcePortsForNode(node: WorkflowGraphNode): string[] {
  if (node.type === "router") {
    const router = node.config.router;
    const ports: string[] = [];
    for (const rule of router?.rules ?? []) {
      const trimmed = rule.port.trim();
      if (trimmed && !ports.includes(trimmed)) ports.push(trimmed);
    }
    const def = (router?.defaultPort ?? "false").trim();
    if (def && !ports.includes(def)) ports.push(def);
    return ports.length > 0 ? ports : ["true", "false"];
  }
  return ["output"];
}

export function buildLinearEdges(nodeIds: string[]): WorkflowDataEdge[] {
  const edges: WorkflowDataEdge[] = [];
  for (let i = 0; i < nodeIds.length - 1; i++) {
    const sourceNodeId = nodeIds[i];
    const targetNodeId = nodeIds[i + 1];
    edges.push({
      id: `edge-${sourceNodeId}-${targetNodeId}`,
      sourceNodeId,
      sourcePort: "output",
      targetNodeId,
      targetPort: "input",
      kind: "data",
    });
  }
  return edges;
}

export function computeSchemaVersion(
  nodes: WorkflowGraphNode[],
  edges: WorkflowDataEdge[],
): 1 | 2 {
  if (nodes.some((n) => n.type !== "trigger" && V2_NODE_TYPES.has(n.type))) {
    return 2;
  }
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  for (const edge of edges) {
    if (edge.sourcePort && edge.sourcePort !== "output") return 2;
    if (edge.label) return 2;
    outDegree.set(edge.sourceNodeId, (outDegree.get(edge.sourceNodeId) ?? 0) + 1);
    inDegree.set(edge.targetNodeId, (inDegree.get(edge.targetNodeId) ?? 0) + 1);
  }
  for (const count of outDegree.values()) {
    if (count > 1) return 2;
  }
  for (const count of inDegree.values()) {
    if (count > 1) return 2;
  }
  // Check if edges strictly form a single chain of all nodes starting from trigger
  if (nodes.length >= 2 && edges.length !== nodes.length - 1) {
    return 2;
  }
  return 1;
}

export function syncDraftGraph(draft: UpsertWorkflowInput): WorkflowGraph {
  const triggerLayout = draft.layout.find((item) => item.kind === "trigger");
  const existingNodesById = new Map<string, WorkflowGraphNode>(
    (draft.graph?.nodes ?? []).map((n) => [n.id, n]),
  );

  const triggerNode: WorkflowGraphNode = {
    id: "trigger",
    type: "trigger",
    label: draft.trigger.label,
    x: triggerLayout?.x ?? existingNodesById.get("trigger")?.x ?? 32,
    y: triggerLayout?.y ?? existingNodesById.get("trigger")?.y ?? 56,
    config: { folderId: draft.trigger.folderId ?? null },
  };

  const actionNodes: WorkflowGraphNode[] = draft.actions.map((action, index) => {
    const layout = draft.layout.find((item) => item.kind === "action" && item.refId === action.id);
    const prev = existingNodesById.get(action.id);
    return {
      id: action.id,
      type: action.type,
      label: action.label,
      x: layout?.x ?? prev?.x ?? 276 + index * 244,
      y: layout?.y ?? prev?.y ?? 56,
      config: { ...action.config },
    };
  });

  const nodes = [triggerNode, ...actionNodes];
  const validNodeIds = new Set(nodes.map((n) => n.id));

  let edges: WorkflowDataEdge[];
  if (draft.graph && Array.isArray(draft.graph.edges)) {
    edges = draft.graph.edges.filter(
      (e) =>
        validNodeIds.has(e.sourceNodeId) &&
        validNodeIds.has(e.targetNodeId) &&
        e.sourceNodeId !== e.targetNodeId,
    );
  } else {
    edges = buildLinearEdges(nodes.map((n) => n.id));
  }

  const schemaVersion = computeSchemaVersion(nodes, edges);
  return { schemaVersion, nodes, edges };
}

export function createEmptyDraft(): UpsertWorkflowInput {
  const actionId = genWorkflowId("action");
  const layout: WorkflowNodeLayout[] = [
    { id: "node-trigger", kind: "trigger", refId: "trigger", x: 32, y: 76 },
    { id: `node-${actionId}`, kind: "action", refId: actionId, x: 280, y: 76 },
  ];
  const draft: UpsertWorkflowInput = {
    name: "",
    enabled: false,
    trigger: { type: "manual", label: TRIGGER_LABELS.manual, folderId: null },
    conditions: [],
    actions: [
      {
        id: actionId,
        type: "write_timeline",
        label: ACTION_LABELS.write_timeline,
        config: { message: "工作流已执行" },
      },
    ],
    layout,
  };
  return { ...draft, graph: syncDraftGraph(draft) };
}

export function draftFromRule(rule: WorkflowRule): UpsertWorkflowInput {
  const clonedActions: WorkflowAction[] = rule.actions.map((action) => ({
    ...action,
    config: {
      ...action.config,
      ...(action.config.agent ? { agent: { ...action.config.agent } } : {}),
      ...(action.config.router
        ? {
            router: {
              ...action.config.router,
              rules: action.config.router.rules.map((r) => ({ ...r })),
            },
          }
        : {}),
      ...(action.config.join ? { join: { ...action.config.join } } : {}),
      ...(action.config.approvalGate
        ? { approvalGate: { ...action.config.approvalGate } }
        : {}),
      ...(action.config.mcpTool
        ? {
            mcpTool: {
              ...action.config.mcpTool,
              argsTemplate: action.config.mcpTool.argsTemplate
                ? { ...action.config.mcpTool.argsTemplate }
                : undefined,
            },
          }
        : {}),
    },
  }));

  // Ensure layout has entries for trigger + all conditions + all actions (merging positions from rule.graph if needed)
  const graphNodesById = new Map((rule.graph?.nodes ?? []).map((n) => [n.id, n]));
  const layout: WorkflowNodeLayout[] = rule.layout.map((node) => ({ ...node }));
  if (!layout.some((l) => l.kind === "trigger")) {
    const tn = graphNodesById.get("trigger");
    layout.unshift({
      id: "node-trigger",
      kind: "trigger",
      refId: "trigger",
      x: tn?.x ?? 32,
      y: tn?.y ?? 76,
    });
  }
  for (let i = 0; i < clonedActions.length; i++) {
    const action = clonedActions[i];
    if (!layout.some((l) => l.kind === "action" && l.refId === action.id)) {
      const gn = graphNodesById.get(action.id);
      layout.push({
        id: `node-${action.id}`,
        kind: "action",
        refId: action.id,
        x: gn?.x ?? 280 + i * 240,
        y: gn?.y ?? 76,
      });
    }
  }

  const baseDraft: UpsertWorkflowInput = {
    name: rule.name,
    enabled: rule.enabled,
    trigger: { ...rule.trigger },
    conditions: rule.conditions.map((c) => ({ ...c })),
    actions: clonedActions,
    layout,
    graph: rule.graph?.nodes?.length
      ? {
          schemaVersion: rule.graph.schemaVersion,
          nodes: rule.graph.nodes.map((n) => ({ ...n, config: { ...n.config } })),
          edges: rule.graph.edges.map((e) => ({ ...e })),
        }
      : undefined,
  };

  return {
    ...baseDraft,
    graph: syncDraftGraph(baseDraft),
  };
}

export function workflowStepStatusDot(status: WorkflowStepStatus): string {
  switch (status) {
    case "succeeded":
      return "bg-jade";
    case "running":
      return "bg-phosphor-400 animate-pulse-dot";
    case "needs_review":
      return "bg-amber-500 animate-pulse-dot";
    case "failed":
      return "bg-coral";
    case "skipped":
      return "bg-ink-faint";
    default:
      return "bg-obsidian-600";
  }
}

export function formatStepLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}
