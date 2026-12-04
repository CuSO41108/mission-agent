import { useMemo } from "react";
import type { WorkflowDataEdge, WorkflowGraphNode, WorkflowStepRunRecord } from "@/types";
import {
  CANVAS_NODE_HEIGHT,
  CANVAS_NODE_WIDTH,
  getSourcePortsForNode,
} from "./dagHelpers";

interface DagEdgeLayerProps {
  nodes: WorkflowGraphNode[];
  edges: WorkflowDataEdge[];
  selectedEdgeId: string | null;
  onSelectEdge: (edgeId: string | null) => void;
  onDeleteEdge: (edgeId: string) => void;
  stepByNodeId?: Record<string, WorkflowStepRunRecord>;
  connectingPreview?: {
    sourceNodeId: string;
    sourcePort: string;
    cursorX: number;
    cursorY: number;
  } | null;
}

function getPortAnchorY(node: WorkflowGraphNode, port: string): number {
  const ports = getSourcePortsForNode(node);
  const idx = ports.indexOf(port);
  if (ports.length <= 1 || idx < 0) {
    return node.y + CANVAS_NODE_HEIGHT / 2;
  }
  const padding = 16;
  const usable = Math.max(12, CANVAS_NODE_HEIGHT - padding * 2);
  return node.y + padding + (usable * idx) / (ports.length - 1);
}

function edgeColor(
  edge: WorkflowDataEdge,
  isSelected: boolean,
  targetStep?: WorkflowStepRunRecord,
): { stroke: string; marker: string; badgeBg: string; badgeBorder: string; badgeText: string } {
  if (isSelected) {
    return {
      stroke: "rgb(var(--phosphor-400))",
      marker: "url(#dag-arrow-selected)",
      badgeBg: "rgb(var(--obsidian-800))",
      badgeBorder: "rgb(var(--phosphor-400))",
      badgeText: "rgb(var(--phosphor-400))",
    };
  }
  if (targetStep?.reusedFromRunId) {
    return {
      stroke: "rgb(var(--jade))",
      marker: "url(#dag-arrow-jade)",
      badgeBg: "rgb(var(--obsidian-800))",
      badgeBorder: "rgb(var(--jade))",
      badgeText: "rgb(var(--jade))",
    };
  }
  if (targetStep?.status === "failed") {
    return {
      stroke: "rgb(var(--coral))",
      marker: "url(#dag-arrow-coral)",
      badgeBg: "rgb(var(--obsidian-800))",
      badgeBorder: "rgb(var(--coral))",
      badgeText: "rgb(var(--coral))",
    };
  }
  if (edge.sourcePort === "true") {
    return {
      stroke: "rgb(var(--jade))",
      marker: "url(#dag-arrow-jade)",
      badgeBg: "rgb(var(--obsidian-800))",
      badgeBorder: "rgb(var(--jade))",
      badgeText: "rgb(var(--jade))",
    };
  }
  if (edge.sourcePort === "false") {
    return {
      stroke: "rgb(var(--amber-400))",
      marker: "url(#dag-arrow-amber)",
      badgeBg: "rgb(var(--obsidian-800))",
      badgeBorder: "rgb(var(--amber-400))",
      badgeText: "rgb(var(--amber-400))",
    };
  }
  if (edge.sourcePort && edge.sourcePort !== "output") {
    return {
      stroke: "rgb(var(--violet))",
      marker: "url(#dag-arrow-violet)",
      badgeBg: "rgb(var(--obsidian-800))",
      badgeBorder: "rgb(var(--violet))",
      badgeText: "rgb(var(--violet))",
    };
  }
  return {
    stroke: "rgb(var(--phosphor-400))",
    marker: "url(#dag-arrow-default)",
    badgeBg: "rgb(var(--obsidian-800))",
    badgeBorder: "rgb(var(--obsidian-600))",
    badgeText: "rgb(var(--ink-muted))",
  };
}

function buildBezier(x1: number, y1: number, x2: number, y2: number) {
  const dx = Math.abs(x2 - x1);
  const curve = Math.max(48, Math.min(180, dx * 0.55));
  const c1x = x1 + curve;
  const c2x = x2 - curve;
  const d = `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`;
  // Cubic bezier midpoint at t=0.5
  const midX = 0.125 * x1 + 0.375 * c1x + 0.375 * c2x + 0.125 * x2;
  const midY = 0.125 * y1 + 0.375 * y1 + 0.375 * y2 + 0.125 * y2;
  return { d, midX, midY };
}

export default function DagEdgeLayer({
  nodes,
  edges,
  selectedEdgeId,
  onSelectEdge,
  onDeleteEdge,
  stepByNodeId,
  connectingPreview,
}: DagEdgeLayerProps) {
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const renderedEdges = useMemo(() => {
    return edges
      .map((edge) => {
        const source = nodeById.get(edge.sourceNodeId);
        const target = nodeById.get(edge.targetNodeId);
        if (!source || !target) return null;
        const x1 = source.x + CANVAS_NODE_WIDTH;
        const y1 = getPortAnchorY(source, edge.sourcePort);
        const x2 = target.x - 4;
        const y2 = target.y + CANVAS_NODE_HEIGHT / 2;
        const { d, midX, midY } = buildBezier(x1, y1, x2, y2);
        return { edge, d, midX, midY };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [edges, nodeById]);

  const previewPath = useMemo(() => {
    if (!connectingPreview) return null;
    const source = nodeById.get(connectingPreview.sourceNodeId);
    if (!source) return null;
    const x1 = source.x + CANVAS_NODE_WIDTH;
    const y1 = getPortAnchorY(source, connectingPreview.sourcePort);
    return buildBezier(x1, y1, connectingPreview.cursorX, connectingPreview.cursorY).d;
  }, [connectingPreview, nodeById]);

  return (
    <svg className="absolute inset-0 w-full h-full overflow-visible pointer-events-none">
      <defs>
        <marker
          id="dag-arrow-default"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="rgb(var(--phosphor-400))" fillOpacity="0.7" />
        </marker>
        <marker
          id="dag-arrow-selected"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="rgb(var(--phosphor-400))" />
        </marker>
        <marker
          id="dag-arrow-jade"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="rgb(var(--jade))" />
        </marker>
        <marker
          id="dag-arrow-amber"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="rgb(var(--amber-400))" />
        </marker>
        <marker
          id="dag-arrow-coral"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="rgb(var(--coral))" />
        </marker>
        <marker
          id="dag-arrow-violet"
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="rgb(var(--violet))" />
        </marker>
      </defs>

      {renderedEdges.map(({ edge, d, midX, midY }) => {
        const isSelected = selectedEdgeId === edge.id;
        const targetStep = stepByNodeId?.[edge.targetNodeId];
        const palette = edgeColor(edge, isSelected, targetStep);
        const portLabel = edge.label || (edge.sourcePort && edge.sourcePort !== "output" ? edge.sourcePort : "");
        const showPill = Boolean(portLabel) || isSelected;
        const pillText = portLabel || edge.sourcePort || "output";
        const pillWidth = Math.max(44, pillText.length * 7 + (isSelected ? 28 : 16));

        return (
          <g key={edge.id} className="pointer-events-auto">
            {/* Wide invisible hit target for easy clicking */}
            <path
              d={d}
              fill="none"
              stroke="transparent"
              strokeWidth="14"
              className="cursor-pointer"
              onClick={(event) => {
                event.stopPropagation();
                onSelectEdge(isSelected ? null : edge.id);
              }}
            />
            {/* Visible curved bezier arrow */}
            <path
              d={d}
              fill="none"
              stroke={palette.stroke}
              strokeOpacity={isSelected ? 1 : 0.65}
              strokeWidth={isSelected ? 2.4 : 1.75}
              strokeDasharray={targetStep?.status === "skipped" ? "5 4" : undefined}
              markerEnd={palette.marker}
              className="pointer-events-none transition-all"
            />
            {showPill && (
              <g
                transform={`translate(${midX}, ${midY})`}
                className="cursor-pointer"
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectEdge(edge.id);
                }}
              >
                <rect
                  x={-pillWidth / 2}
                  y={-10}
                  width={pillWidth}
                  height={20}
                  rx={10}
                  fill={palette.badgeBg}
                  stroke={palette.badgeBorder}
                  strokeWidth={isSelected ? 1.4 : 1}
                />
                <text
                  x={isSelected ? -7 : 0}
                  y={3.5}
                  textAnchor="middle"
                  fontSize="9"
                  fontFamily="JetBrains Mono, monospace"
                  fontWeight="600"
                  fill={palette.badgeText}
                >
                  {pillText}
                </text>
                {isSelected && (
                  <g
                    transform={`translate(${pillWidth / 2 - 11}, 0)`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onDeleteEdge(edge.id);
                    }}
                  >
                    <circle r="7" fill="rgb(var(--coral))" fillOpacity="0.18" />
                    <text
                      x="0"
                      y="3.5"
                      textAnchor="middle"
                      fontSize="10"
                      fontWeight="700"
                      fill="rgb(var(--coral))"
                    >
                      ×
                    </text>
                  </g>
                )}
              </g>
            )}
          </g>
        );
      })}

      {previewPath && (
        <path
          d={previewPath}
          fill="none"
          stroke="rgb(var(--phosphor-400))"
          strokeWidth="2"
          strokeDasharray="6 4"
          markerEnd="url(#dag-arrow-selected)"
        />
      )}
    </svg>
  );
}
