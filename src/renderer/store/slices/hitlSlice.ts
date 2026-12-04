import type { StateCreator } from "zustand";
import type {
  ApprovalDecision,
  ApprovalRequestRecord,
  ApprovalResolveResult,
  ApprovalStateDriftInfo,
  RuntimeEvent,
} from "@/types";

export interface ApprovalDriftWarning {
  approvalId: string;
  error: string;
  drift?: ApprovalStateDriftInfo;
  pendingDecision: ApprovalDecision;
}

export interface HitlSlice {
  pendingApprovals: ApprovalRequestRecord[];
  approvalDrawerOpen: boolean;
  loadingApprovals: boolean;
  resolvingApprovalIds: Record<string, boolean>;
  driftWarning: ApprovalDriftWarning | null;
  approvalError: string | null;

  loadPendingApprovals: () => Promise<ApprovalRequestRecord[]>;
  openApprovalDrawer: () => void;
  closeApprovalDrawer: () => void;
  clearDriftWarning: () => void;
  resolveApproval: (
    approvalId: string,
    decision: ApprovalDecision,
  ) => Promise<ApprovalResolveResult>;
  applyApprovalEvent: (event: RuntimeEvent) => void;
}

function getBridge() {
  return typeof window !== "undefined" ? window.missionConsole : undefined;
}

export const createHitlSlice: StateCreator<HitlSlice, [], [], HitlSlice> = (set, get) => ({
  pendingApprovals: [],
  approvalDrawerOpen: false,
  loadingApprovals: false,
  resolvingApprovalIds: {},
  driftWarning: null,
  approvalError: null,

  loadPendingApprovals: async () => {
    const api = getBridge();
    if (!api?.listPendingApprovals) return get().pendingApprovals;
    set({ loadingApprovals: true, approvalError: null });
    try {
      const items = await api.listPendingApprovals();
      const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt);
      set({ pendingApprovals: sorted, loadingApprovals: false });
      return sorted;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ loadingApprovals: false, approvalError: message });
      return get().pendingApprovals;
    }
  },

  openApprovalDrawer: () => {
    set({ approvalDrawerOpen: true, approvalError: null });
    void get().loadPendingApprovals();
  },

  closeApprovalDrawer: () => {
    set({ approvalDrawerOpen: false });
  },

  clearDriftWarning: () => {
    set({ driftWarning: null });
  },

  resolveApproval: async (approvalId, decision) => {
    const api = getBridge();
    if (!api?.resolveApproval) {
      const fallback: ApprovalResolveResult = {
        ok: false,
        errorCode: "INTERNAL_ERROR",
        error: "Approval IPC bridge is unavailable",
      };
      set({ approvalError: fallback.error });
      return fallback;
    }

    set((state) => ({
      resolvingApprovalIds: { ...state.resolvingApprovalIds, [approvalId]: true },
      approvalError: null,
    }));

    try {
      const result = await api.resolveApproval(approvalId, decision);
      if (result.ok) {
        set((state) => {
          const nextResolving = { ...state.resolvingApprovalIds };
          delete nextResolving[approvalId];
          return {
            resolvingApprovalIds: nextResolving,
            pendingApprovals: state.pendingApprovals.filter((item) => item.id !== approvalId),
            driftWarning:
              state.driftWarning?.approvalId === approvalId ? null : state.driftWarning,
            approvalError: null,
          };
        });
        return result;
      }

      if (result.errorCode === "APPROVAL_STATE_DRIFT") {
        set((state) => {
          const nextResolving = { ...state.resolvingApprovalIds };
          delete nextResolving[approvalId];
          return {
            resolvingApprovalIds: nextResolving,
            driftWarning: {
              approvalId,
              error: result.error,
              drift: result.drift,
              pendingDecision: decision,
            },
            approvalError: null,
          };
        });
        return result;
      }

      set((state) => {
        const nextResolving = { ...state.resolvingApprovalIds };
        delete nextResolving[approvalId];
        return {
          resolvingApprovalIds: nextResolving,
          approvalError: result.error,
        };
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set((state) => {
        const nextResolving = { ...state.resolvingApprovalIds };
        delete nextResolving[approvalId];
        return {
          resolvingApprovalIds: nextResolving,
          approvalError: message,
        };
      });
      return {
        ok: false,
        errorCode: "INTERNAL_ERROR",
        error: message,
      };
    }
  },

  applyApprovalEvent: (event) => {
    if (event.type === "approval_required") {
      const incoming = event.approval;
      set((state) => {
        if (incoming.status !== "pending") return state;
        const exists = state.pendingApprovals.some((item) => item.id === incoming.id);
        const updated = exists
          ? state.pendingApprovals.map((item) => (item.id === incoming.id ? incoming : item))
          : [incoming, ...state.pendingApprovals];
        updated.sort((a, b) => b.createdAt - a.createdAt);
        return { pendingApprovals: updated };
      });
      return;
    }

    if (event.type === "approval_resolved") {
      set((state) => ({
        pendingApprovals: state.pendingApprovals.filter((item) => item.id !== event.approvalId),
        driftWarning:
          state.driftWarning?.approvalId === event.approvalId ? null : state.driftWarning,
      }));
    }
  },
});
