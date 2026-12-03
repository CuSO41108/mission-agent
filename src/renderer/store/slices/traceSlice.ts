import type { StateCreator } from "zustand";
import type {
  AgentRunStatus,
  AgentRunStepRecord,
  AgentRunStepStatus,
  AgentRunStepType,
  RuntimeEvent,
  WorkflowRun,
} from "@/types";

export interface LiveRunStatusSnapshot {
  status: AgentRunStatus | WorkflowRun["status"];
  summary?: string | null;
  error?: string | null;
  errorCode?: string | null;
  updatedAt: number;
}

export interface TraceSlice {
  stepsByRunId: Record<string, AgentRunStepRecord[]>;
  loadingStepsByRunId: Record<string, boolean>;
  streamingTextByRunId: Record<string, string>;
  streamingReasoningByRunId: Record<string, string>;
  liveRunStatusByRunId: Record<string, LiveRunStatusSnapshot>;
  selectedRunId: string | null;
  runtimeVersion: number;

  setSelectedRunId: (runId: string | null) => void;
  loadRunSteps: (runId: string) => Promise<AgentRunStepRecord[]>;
  clearRunStream: (runId: string) => void;
  applyRuntimeEvent: (event: RuntimeEvent) => void;
}

function getBridge() {
  return typeof window !== "undefined" ? window.missionConsole : undefined;
}

const VALID_STEP_TYPES = new Set<AgentRunStepType>([
  "llm_turn",
  "tool_call",
  "approval_gate",
  "checkpoint",
]);

function normalizeStepType(stepType: string): AgentRunStepType {
  return VALID_STEP_TYPES.has(stepType as AgentRunStepType)
    ? (stepType as AgentRunStepType)
    : "tool_call";
}

function normalizeStepStatus(status: string): AgentRunStepStatus {
  if (status === "needs_review") return "waiting_approval";
  const allowed: AgentRunStepStatus[] = [
    "pending",
    "running",
    "waiting_approval",
    "succeeded",
    "failed",
    "skipped",
    "rejected",
  ];
  return allowed.includes(status as AgentRunStepStatus)
    ? (status as AgentRunStepStatus)
    : "running";
}

const TERMINAL_RUN_STATUSES = new Set<string>([
  "succeeded",
  "success",
  "failed",
  "cancelled",
  "interrupted",
  "skipped",
]);

function sortSteps(steps: AgentRunStepRecord[]): AgentRunStepRecord[] {
  return [...steps].sort((a, b) => {
    if (a.stepIndex !== b.stepIndex) return a.stepIndex - b.stepIndex;
    if (a.subIndex !== b.subIndex) return a.subIndex - b.subIndex;
    return (a.startedAt ?? 0) - (b.startedAt ?? 0);
  });
}

export const createTraceSlice: StateCreator<TraceSlice, [], [], TraceSlice> = (set, get) => {
  // Batch high-frequency token_delta / reasoning_delta updates to animation frames
  // so streaming never spams React renders or unrelated lists.
  const pendingTextDeltas = new Map<string, string>();
  const pendingReasoningDeltas = new Map<string, string>();
  let flushScheduled = false;

  const scheduleStreamFlush = () => {
    if (flushScheduled) return;
    flushScheduled = true;
    const flush = () => {
      flushScheduled = false;
      if (pendingTextDeltas.size === 0 && pendingReasoningDeltas.size === 0) return;

      const textEntries = Array.from(pendingTextDeltas.entries());
      const reasoningEntries = Array.from(pendingReasoningDeltas.entries());
      pendingTextDeltas.clear();
      pendingReasoningDeltas.clear();

      set((state) => {
        let nextText = state.streamingTextByRunId;
        let nextReasoning = state.streamingReasoningByRunId;

        if (textEntries.length > 0) {
          nextText = { ...state.streamingTextByRunId };
          for (const [runId, chunk] of textEntries) {
            nextText[runId] = (nextText[runId] ?? "") + chunk;
          }
        }
        if (reasoningEntries.length > 0) {
          nextReasoning = { ...state.streamingReasoningByRunId };
          for (const [runId, chunk] of reasoningEntries) {
            nextReasoning[runId] = (nextReasoning[runId] ?? "") + chunk;
          }
        }
        return {
          streamingTextByRunId: nextText,
          streamingReasoningByRunId: nextReasoning,
        };
      });
    };

    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(flush);
    } else {
      setTimeout(flush, 16);
    }
  };

  return {
    stepsByRunId: {},
    loadingStepsByRunId: {},
    streamingTextByRunId: {},
    streamingReasoningByRunId: {},
    liveRunStatusByRunId: {},
    selectedRunId: null,
    runtimeVersion: 0,

    setSelectedRunId: (runId) => {
      set({ selectedRunId: runId });
      if (runId) {
        void get().loadRunSteps(runId);
      }
    },

    loadRunSteps: async (runId) => {
      const api = getBridge();
      if (!api?.listRunSteps) return get().stepsByRunId[runId] ?? [];

      set((state) => ({
        loadingStepsByRunId: { ...state.loadingStepsByRunId, [runId]: true },
      }));
      try {
        const steps = sortSteps(await api.listRunSteps(runId));
        set((state) => ({
          stepsByRunId: { ...state.stepsByRunId, [runId]: steps },
          loadingStepsByRunId: { ...state.loadingStepsByRunId, [runId]: false },
        }));
        return steps;
      } catch {
        set((state) => ({
          loadingStepsByRunId: { ...state.loadingStepsByRunId, [runId]: false },
        }));
        return get().stepsByRunId[runId] ?? [];
      }
    },

    clearRunStream: (runId) => {
      pendingTextDeltas.delete(runId);
      pendingReasoningDeltas.delete(runId);
      set((state) => {
        if (!(runId in state.streamingTextByRunId) && !(runId in state.streamingReasoningByRunId)) {
          return state;
        }
        const nextText = { ...state.streamingTextByRunId };
        const nextReasoning = { ...state.streamingReasoningByRunId };
        delete nextText[runId];
        delete nextReasoning[runId];
        return {
          streamingTextByRunId: nextText,
          streamingReasoningByRunId: nextReasoning,
        };
      });
    },

    applyRuntimeEvent: (event) => {
      const { runId } = event;

      if (event.type === "token_delta") {
        pendingTextDeltas.set(runId, (pendingTextDeltas.get(runId) ?? "") + event.delta);
        scheduleStreamFlush();
        return;
      }

      if (event.type === "reasoning_delta") {
        pendingReasoningDeltas.set(
          runId,
          (pendingReasoningDeltas.get(runId) ?? "") + event.delta,
        );
        scheduleStreamFlush();
        return;
      }

      if (event.type === "step_started") {
        const stepId = event.stepId ?? `${runId}:${event.stepIndex ?? 0}:${event.timestamp}`;
        set((state) => {
          const existing = state.stepsByRunId[runId] ?? [];
          const stepType = normalizeStepType(event.stepType);
          const idx = existing.findIndex((item) => item.id === stepId);
          const draft: AgentRunStepRecord =
            idx >= 0
              ? {
                  ...existing[idx],
                  status: "running",
                  model: event.model ?? existing[idx].model,
                  toolName: event.toolName ?? existing[idx].toolName,
                  riskTier: event.riskTier ?? existing[idx].riskTier,
                  startedAt: existing[idx].startedAt ?? event.timestamp,
                }
              : {
                  id: stepId,
                  runId,
                  stepIndex: event.stepIndex ?? existing.length,
                  subIndex: 0,
                  stepType,
                  status: "running",
                  modelProfileId: null,
                  model: event.model ?? null,
                  toolCallId: null,
                  toolName: event.toolName ?? null,
                  argsJson: null,
                  argsHash: null,
                  idempotencyKey: null,
                  riskTier: event.riskTier ?? null,
                  outputJson: null,
                  outputRef: null,
                  error: null,
                  ttftMs: null,
                  latencyMs: null,
                  promptTokens: 0,
                  completionTokens: 0,
                  reusedFromRunId: null,
                  startedAt: event.timestamp,
                  finishedAt: null,
                };
          const nextList =
            idx >= 0
              ? existing.map((item, i) => (i === idx ? draft : item))
              : sortSteps([...existing, draft]);
          return {
            stepsByRunId: { ...state.stepsByRunId, [runId]: nextList },
          };
        });
        return;
      }

      if (event.type === "tool_call_started") {
        const stepId = event.stepId ?? event.toolCallId;
        set((state) => {
          const existing = state.stepsByRunId[runId] ?? [];
          const idx = existing.findIndex(
            (item) => item.id === stepId || item.toolCallId === event.toolCallId,
          );
          const draft: AgentRunStepRecord =
            idx >= 0
              ? {
                  ...existing[idx],
                  status: "running",
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  riskTier: event.riskTier,
                  argsJson: existing[idx].argsJson ?? event.argsPreview ?? null,
                }
              : {
                  id: stepId,
                  runId,
                  stepIndex: event.stepIndex ?? existing.length,
                  subIndex: 0,
                  stepType: "tool_call",
                  status: "running",
                  modelProfileId: null,
                  model: null,
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  argsJson: event.argsPreview ?? null,
                  argsHash: null,
                  idempotencyKey: null,
                  riskTier: event.riskTier,
                  outputJson: null,
                  outputRef: null,
                  error: null,
                  ttftMs: null,
                  latencyMs: null,
                  promptTokens: 0,
                  completionTokens: 0,
                  reusedFromRunId: null,
                  startedAt: event.timestamp,
                  finishedAt: null,
                };
          const nextList =
            idx >= 0
              ? existing.map((item, i) => (i === idx ? draft : item))
              : sortSteps([...existing, draft]);
          return {
            stepsByRunId: { ...state.stepsByRunId, [runId]: nextList },
          };
        });
        return;
      }

      if (event.type === "tool_call_finished") {
        set((state) => {
          const existing = state.stepsByRunId[runId] ?? [];
          const idx = existing.findIndex(
            (item) =>
              (event.stepId && item.id === event.stepId) ||
              item.toolCallId === event.toolCallId,
          );
          if (idx < 0) return state;
          const current = existing[idx];
          const updated: AgentRunStepRecord = {
            ...current,
            status: event.status,
            latencyMs: event.latencyMs ?? current.latencyMs,
            outputJson: event.outputPreview ?? current.outputJson,
            outputRef: event.outputRef ?? current.outputRef,
            error: event.error ?? current.error,
            finishedAt: event.timestamp,
          };
          return {
            stepsByRunId: {
              ...state.stepsByRunId,
              [runId]: existing.map((item, i) => (i === idx ? updated : item)),
            },
          };
        });
        return;
      }

      if (event.type === "step_finished") {
        set((state) => {
          const existing = state.stepsByRunId[runId] ?? [];
          const idx = event.stepId
            ? existing.findIndex((item) => item.id === event.stepId)
            : -1;
          const nextList =
            idx >= 0
              ? existing.map((item, i) =>
                  i === idx
                    ? {
                        ...item,
                        status: normalizeStepStatus(event.status),
                        ttftMs: event.ttftMs ?? item.ttftMs,
                        latencyMs: event.latencyMs ?? item.latencyMs,
                        promptTokens: event.usage?.promptTokens ?? item.promptTokens,
                        completionTokens:
                          event.usage?.completionTokens ?? item.completionTokens,
                        outputRef: event.outputRef ?? item.outputRef,
                        error: event.error ?? item.error,
                        finishedAt: event.timestamp,
                      }
                    : item,
                )
              : existing;
          return {
            stepsByRunId: { ...state.stepsByRunId, [runId]: nextList },
          };
        });
        if (event.stepType === "llm_turn") {
          get().clearRunStream(runId);
        }
        if (get().selectedRunId === runId) {
          void get().loadRunSteps(runId);
        }
        return;
      }

      if (event.type === "run_status_changed") {
        set((state) => ({
          liveRunStatusByRunId: {
            ...state.liveRunStatusByRunId,
            [runId]: {
              status: event.status,
              summary: event.summary,
              error: event.error,
              errorCode: event.errorCode,
              updatedAt: event.timestamp,
            },
          },
          runtimeVersion: state.runtimeVersion + 1,
        }));
        if (TERMINAL_RUN_STATUSES.has(event.status)) {
          get().clearRunStream(runId);
        }
        if (get().selectedRunId === runId) {
          void get().loadRunSteps(runId);
        }
        return;
      }

      if (event.type === "approval_required" || event.type === "approval_resolved") {
        set((state) => ({ runtimeVersion: state.runtimeVersion + 1 }));
        if (get().selectedRunId === runId) {
          void get().loadRunSteps(runId);
        }
      }
    },
  };
};
