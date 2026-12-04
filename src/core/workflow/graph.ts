import { createHash } from "node:crypto";
import type {
  UpsertWorkflowInput,
  WorkflowAction,
  WorkflowDataEdge,
  WorkflowGraph,
  WorkflowGraphNode,
  WorkflowGraphNodeType,
  WorkflowRule,
} from "../../shared/types";

const VALID_V2_NODE_TYPES = new Set<WorkflowGraphNodeType>([
  "trigger",
  "agent",
  "run_agent",
  "create_todo",
  "set_folder_status",
  "write_timeline",
  "notify",
  "send_feishu_message",
  "save_artifact",
  "router",
  "join",
  "approval_gate",
  "mcp_tool",
]);

function edgeId(sourceNodeId: string, targetNodeId: string): string {
  return `edge-${sourceNodeId}-${targetNodeId}`;
}

function actionNodeType(action: WorkflowAction): WorkflowGraphNodeType {
  return action.type;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** 确定性计算节点配置哈希（忽略画布坐标与展示标签，仅对节点类型与归一化配置做 SHA-256）。 */
export function computeNodeConfigHash(node: Pick<WorkflowGraphNode, "type" | "config">): string {
  return createHash("sha256")
    .update(canonicalJson({ type: node.type, config: node.config ?? {} }))
    .digest("hex");
}

/** 把旧的 trigger + ordered actions 非破坏地转换为单链路数据流图。 */
export function graphFromLegacy(
  workflow: Pick<UpsertWorkflowInput, "trigger" | "actions" | "layout">,
): WorkflowGraph {
  const triggerLayout = workflow.layout.find((item) => item.kind === "trigger");
  const triggerNode: WorkflowGraphNode = {
    id: "trigger",
    type: "trigger",
    label: workflow.trigger.label,
    x: triggerLayout?.x ?? 32,
    y: triggerLayout?.y ?? 56,
    config: { folderId: workflow.trigger.folderId ?? null },
  };
  const actionNodes = workflow.actions.map((action, index): WorkflowGraphNode => {
    const layout = workflow.layout.find((item) => item.kind === "action" && item.refId === action.id);
    return {
      id: action.id,
      type: actionNodeType(action),
      label: action.label,
      x: layout?.x ?? 276 + index * 244,
      y: layout?.y ?? 56,
      config: { ...action.config },
    };
  });
  const nodes = [triggerNode, ...actionNodes];
  const edges: WorkflowDataEdge[] = nodes.slice(0, -1).map((node, index) => ({
    id: edgeId(node.id, nodes[index + 1].id),
    sourceNodeId: node.id,
    sourcePort: "output",
    targetNodeId: nodes[index + 1].id,
    targetPort: "input",
  }));
  return { schemaVersion: 1, nodes, edges };
}

export function workflowGraph(workflow: Pick<WorkflowRule, "graph" | "trigger" | "actions" | "layout">): WorkflowGraph {
  return workflow.graph?.nodes?.length ? workflow.graph : graphFromLegacy(workflow);
}

export interface LinearGraphValidation {
  orderedNodes: WorkflowGraphNode[];
}

export interface WorkflowGraphValidation {
  schemaVersion: 1 | 2;
  orderedNodes: WorkflowGraphNode[];
  triggerNode: WorkflowGraphNode;
  nodesById: Map<string, WorkflowGraphNode>;
  incomingEdges: Map<string, WorkflowDataEdge[]>;
  outgoingEdges: Map<string, WorkflowDataEdge[]>;
}

export interface UpstreamSubgraph {
  /** 严格上游祖先节点 ID 集合（不包含 targetNodeId 自身）。 */
  nodeIds: Set<string>;
  /** 按拓扑顺序排列的严格上游祖先节点 ID 列表。 */
  orderedNodeIds: string[];
  nodes: WorkflowGraphNode[];
  edges: WorkflowDataEdge[];
}

function buildAdjacencyMaps(graph: WorkflowGraph): {
  nodesById: Map<string, WorkflowGraphNode>;
  incomingEdges: Map<string, WorkflowDataEdge[]>;
  outgoingEdges: Map<string, WorkflowDataEdge[]>;
} {
  const nodesById = new Map<string, WorkflowGraphNode>();
  const incomingEdges = new Map<string, WorkflowDataEdge[]>();
  const outgoingEdges = new Map<string, WorkflowDataEdge[]>();
  for (const node of graph.nodes) {
    nodesById.set(node.id, node);
    incomingEdges.set(node.id, []);
    outgoingEdges.set(node.id, []);
  }
  for (const edge of graph.edges) {
    outgoingEdges.get(edge.sourceNodeId)?.push(edge);
    incomingEdges.get(edge.targetNodeId)?.push(edge);
  }
  return { nodesById, incomingEdges, outgoingEdges };
}

/**
 * 第一阶段只接受一个入口、无环、无分支、无汇合的数据链。
 * 数据边同时承担执行顺序，避免控制边与数据边产生双重语义。
 */
export function validateLinearWorkflowGraph(graph: WorkflowGraph): LinearGraphValidation {
  if (graph.schemaVersion !== 1) throw new Error("不支持的工作流图版本");
  if (!Array.isArray(graph.nodes) || graph.nodes.length < 2) throw new Error("工作流至少需要触发器和一个执行节点");
  if (!Array.isArray(graph.edges)) throw new Error("工作流连线格式无效");

  const byId = new Map<string, WorkflowGraphNode>();
  for (const node of graph.nodes) {
    if (!node.id.trim() || byId.has(node.id)) throw new Error("工作流节点 ID 为空或重复");
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) throw new Error("工作流节点位置无效");
    byId.set(node.id, node);
  }
  const triggers = graph.nodes.filter((node) => node.type === "trigger");
  if (triggers.length !== 1) throw new Error("工作流必须且只能包含一个触发器");

  const incoming = new Map<string, WorkflowDataEdge[]>();
  const outgoing = new Map<string, WorkflowDataEdge[]>();
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (!edge.id.trim() || edgeIds.has(edge.id)) throw new Error("工作流连线 ID 为空或重复");
    edgeIds.add(edge.id);
    if (!byId.has(edge.sourceNodeId) || !byId.has(edge.targetNodeId)) throw new Error("工作流连线引用了不存在的节点");
    if (edge.sourceNodeId === edge.targetNodeId) throw new Error("工作流节点不能连接自身");
    outgoing.set(edge.sourceNodeId, [...(outgoing.get(edge.sourceNodeId) ?? []), edge]);
    incoming.set(edge.targetNodeId, [...(incoming.get(edge.targetNodeId) ?? []), edge]);
  }
  for (const node of graph.nodes) {
    const inCount = incoming.get(node.id)?.length ?? 0;
    const outCount = outgoing.get(node.id)?.length ?? 0;
    if (node.type === "trigger" && inCount !== 0) throw new Error("触发器不能有输入连线");
    if (node.type !== "trigger" && inCount !== 1) throw new Error(`节点“${node.label}”必须且只能有一条输入连线`);
    if (outCount > 1) throw new Error("第一版工作流暂不支持条件或并行分支");
  }

  const orderedNodes: WorkflowGraphNode[] = [];
  const visited = new Set<string>();
  let current: WorkflowGraphNode | undefined = triggers[0];
  while (current) {
    if (visited.has(current.id)) throw new Error("工作流不能包含循环");
    visited.add(current.id);
    orderedNodes.push(current);
    const nextEdge = outgoing.get(current.id)?.[0];
    current = nextEdge ? byId.get(nextEdge.targetNodeId) : undefined;
  }
  if (visited.size !== graph.nodes.length) throw new Error("工作流包含未连接或无法从触发器到达的节点");
  return { orderedNodes };
}

/**
 * Graph Schema v2 DAG 校验：
 * - 支持 router 条件分支（按 sourcePort 路由）、并行扇出、join 汇合（in-degree >= 2）、approval_gate、mcp_tool。
 * - 校验单触发器（in-degree === 0）、全节点可达性，以及 Kahn 拓扑排序严格无环性。
 */
export function validateWorkflowGraphV2(graph: WorkflowGraph): WorkflowGraphValidation {
  if (graph.schemaVersion !== 2) throw new Error("不支持的 DAG v2 工作流图版本");
  if (!Array.isArray(graph.nodes) || graph.nodes.length < 2) {
    throw new Error("工作流至少需要触发器和一个执行节点");
  }
  if (!Array.isArray(graph.edges)) throw new Error("工作流连线格式无效");

  const nodesById = new Map<string, WorkflowGraphNode>();
  const incomingEdges = new Map<string, WorkflowDataEdge[]>();
  const outgoingEdges = new Map<string, WorkflowDataEdge[]>();

  for (const node of graph.nodes) {
    if (!node.id || !node.id.trim() || nodesById.has(node.id)) {
      throw new Error("工作流节点 ID 为空或重复");
    }
    if (!VALID_V2_NODE_TYPES.has(node.type)) {
      throw new Error(`不支持的工作流节点类型：${String(node.type)}`);
    }
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) {
      throw new Error("工作流节点位置无效");
    }
    nodesById.set(node.id, node);
    incomingEdges.set(node.id, []);
    outgoingEdges.set(node.id, []);
  }

  const triggers = graph.nodes.filter((node) => node.type === "trigger");
  if (triggers.length !== 1) throw new Error("工作流必须且只能包含一个触发器");
  const triggerNode = triggers[0];

  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (!edge.id || !edge.id.trim() || edgeIds.has(edge.id)) {
      throw new Error("工作流连线 ID 为空或重复");
    }
    edgeIds.add(edge.id);
    if (!nodesById.has(edge.sourceNodeId) || !nodesById.has(edge.targetNodeId)) {
      throw new Error("工作流连线引用了不存在的节点");
    }
    if (edge.sourceNodeId === edge.targetNodeId) {
      throw new Error("工作流节点不能连接自身");
    }
    outgoingEdges.get(edge.sourceNodeId)!.push(edge);
    incomingEdges.get(edge.targetNodeId)!.push(edge);
  }

  for (const node of graph.nodes) {
    const inCount = incomingEdges.get(node.id)!.length;
    if (node.type === "trigger" && inCount !== 0) {
      throw new Error("触发器不能有输入连线");
    }
    if (node.type === "join" && inCount < 2) {
      throw new Error(`汇合节点“${node.label}”至少需要 2 条输入连线`);
    }
    if (node.type !== "trigger" && inCount === 0) {
      throw new Error(`节点“${node.label}”未连接到触发器，无法到达`);
    }
  }

  // BFS 可达性校验：确保所有非触发器节点都可从触发器沿前向边到达
  const reachable = new Set<string>([triggerNode.id]);
  const bfsQueue: string[] = [triggerNode.id];
  for (let head = 0; head < bfsQueue.length; head += 1) {
    const currentId = bfsQueue[head];
    for (const edge of outgoingEdges.get(currentId) ?? []) {
      if (!reachable.has(edge.targetNodeId)) {
        reachable.add(edge.targetNodeId);
        bfsQueue.push(edge.targetNodeId);
      }
    }
  }
  if (reachable.size !== graph.nodes.length) {
    throw new Error("工作流包含未连接或无法从触发器到达的节点");
  }

  // Kahn 拓扑排序：严格保证 DAG 前向无环
  const inDegree = new Map<string, number>();
  for (const node of graph.nodes) {
    inDegree.set(node.id, incomingEdges.get(node.id)!.length);
  }
  const kahnQueue: string[] = [];
  for (const node of graph.nodes) {
    if (inDegree.get(node.id) === 0) kahnQueue.push(node.id);
  }

  const orderedNodes: WorkflowGraphNode[] = [];
  for (let head = 0; head < kahnQueue.length; head += 1) {
    const currentId = kahnQueue[head];
    orderedNodes.push(nodesById.get(currentId)!);
    for (const edge of outgoingEdges.get(currentId) ?? []) {
      const nextDegree = (inDegree.get(edge.targetNodeId) ?? 0) - 1;
      inDegree.set(edge.targetNodeId, nextDegree);
      if (nextDegree === 0) {
        kahnQueue.push(edge.targetNodeId);
      }
    }
  }

  if (orderedNodes.length !== graph.nodes.length) {
    throw new Error("工作流不能包含循环（检测到 DAG 环路）");
  }

  return {
    schemaVersion: 2,
    orderedNodes,
    triggerNode,
    nodesById,
    incomingEdges,
    outgoingEdges,
  };
}

/** 统一校验入口：兼容 Graph Schema v1 单链路与 v2 DAG 图。 */
export function validateWorkflowGraph(graph: WorkflowGraph): WorkflowGraphValidation {
  if (graph.schemaVersion === 1) {
    const { orderedNodes } = validateLinearWorkflowGraph(graph);
    const { nodesById, incomingEdges, outgoingEdges } = buildAdjacencyMaps(graph);
    return {
      schemaVersion: 1,
      orderedNodes,
      triggerNode: orderedNodes[0],
      nodesById,
      incomingEdges,
      outgoingEdges,
    };
  }
  if (graph.schemaVersion === 2) {
    return validateWorkflowGraphV2(graph);
  }
  throw new Error("不支持的工作流图版本");
}

/**
 * 计算目标节点的严格上游祖先子图（不包含 targetNodeId 自身），用于 Time-Travel Fork 复用决策。
 */
export function computeUpstreamSubgraph(graph: WorkflowGraph, targetNodeId: string): UpstreamSubgraph {
  const validated = validateWorkflowGraph(graph);
  if (!validated.nodesById.has(targetNodeId)) {
    throw new Error(`工作流中不存在目标节点：${targetNodeId}`);
  }

  const nodeIds = new Set<string>();
  const queue: string[] = [targetNodeId];
  for (let head = 0; head < queue.length; head += 1) {
    const currentId = queue[head];
    for (const edge of validated.incomingEdges.get(currentId) ?? []) {
      if (!nodeIds.has(edge.sourceNodeId)) {
        nodeIds.add(edge.sourceNodeId);
        queue.push(edge.sourceNodeId);
      }
    }
  }

  const nodes = validated.orderedNodes.filter((node) => nodeIds.has(node.id));
  const orderedNodeIds = nodes.map((node) => node.id);
  const edges = graph.edges.filter(
    (edge) => nodeIds.has(edge.sourceNodeId) && nodeIds.has(edge.targetNodeId),
  );

  return { nodeIds, orderedNodeIds, nodes, edges };
}
