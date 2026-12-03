import type {
  ApprovalDecision,
  ApprovalResolveResult,
  RuntimeEvent,
} from "../../shared/types";
import type { DeepSeekConfig } from "../config/defaultConfig";
import { FolderRepository } from "../repositories/folderRepository";
import { AgentRunRepository } from "../repositories/agentRunRepository";
import { AgentRunStepRepository } from "../repositories/agentRunStepRepository";
import {
  ApprovalRepository,
  computeFolderStateEtag,
} from "../repositories/approvalRepository";
import type { ToolRegistry } from "../tools/ToolRegistry";
import { runAgentOnce, type AgentResult, type AgentRunOptions } from "./AgentService";
import type { AgentRunRecord, EnqueueAgentRunInput } from "./runTypes";

export interface AgentRunRuntime {
  config: DeepSeekConfig;
  options?: Omit<AgentRunOptions, "signal">;
}

type RuntimeProvider = () => AgentRunRuntime;
type RunExecutor = (
  folderId: string,
  config: DeepSeekConfig,
  options: AgentRunOptions,
) => Promise<AgentResult>;
type RunChanged = (run: AgentRunRecord) => void;
type RuntimeEventListener = (event: RuntimeEvent) => void;
type Waiter = (result: AgentResult) => void;

function resultFromRecord(run: AgentRunRecord): AgentResult {
  const folderName = FolderRepository.findById(run.folderId)?.name ?? "(未知)";
  return {
    folderId: run.folderId,
    folderName,
    summary:
      run.summary ??
      run.error ??
      (run.status === "waiting_approval"
        ? "等待人工审批"
        : run.status === "cancelled"
          ? "运行已取消"
          : "运行已结束"),
    action:
      run.status === "waiting_approval"
        ? "waiting_approval"
        : run.status === "cancelled"
          ? "run_cancelled"
          : "agent_run_finished",
    ok: run.status === "succeeded",
    pausedForApproval: run.status === "waiting_approval" || undefined,
    error: run.error ?? undefined,
    errorCode: run.errorCode ?? undefined,
    todoId: run.todoId ?? undefined,
  };
}

/**
 * 本地持久化 Agent Run Worker。
 * SQLite 是队列与资源锁的权威状态；内存仅保存执行器、取消信号、事件回调和调用方 waiter。
 */
export class AgentRunQueue {
  private readonly active = new Map<string, AbortController>();
  private readonly runtimeOverrides = new Map<string, AgentRunRuntime>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly cancelRequests = new Map<string, { reason: string; errorCode: string }>();
  private runtimeProvider: RuntimeProvider | null = null;
  private onChanged: RunChanged | null = null;
  private onRuntimeEvent: RuntimeEventListener | null = null;
  private defaultToolRegistry: ToolRegistry | null = null;
  private defaultStateRoot: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(private readonly executeRun: RunExecutor = runAgentOnce) {}

  configure(
    runtimeProvider: RuntimeProvider,
    onChanged?: RunChanged,
    options?: {
      onRuntimeEvent?: RuntimeEventListener;
      toolRegistry?: ToolRegistry;
      stateRoot?: string;
    },
  ): void {
    this.runtimeProvider = runtimeProvider;
    this.onChanged = onChanged ?? null;
    if (options?.onRuntimeEvent !== undefined) {
      this.onRuntimeEvent = options.onRuntimeEvent;
    }
    if (options?.toolRegistry !== undefined) {
      this.defaultToolRegistry = options.toolRegistry;
    }
    if (options?.stateRoot !== undefined) {
      this.defaultStateRoot = options.stateRoot;
    }
    this.stopped = false;
    this.pump();
  }

  setRuntimeEventListener(listener: RuntimeEventListener | null): void {
    this.onRuntimeEvent = listener;
  }

  setDefaultToolRegistry(toolRegistry: ToolRegistry | null): void {
    this.defaultToolRegistry = toolRegistry;
  }

  setDefaultStateRoot(stateRoot: string | undefined): void {
    this.defaultStateRoot = stateRoot;
  }

  start(): void {
    this.stopped = false;
    this.pump();
  }

  /** 停止认领新 Run；正在执行的 Run 会收到中止信号，重启时按步骤感知策略恢复。 */
  stop(): void {
    this.stopped = true;
    for (const controller of this.active.values()) {
      controller.abort(new Error("应用正在退出"));
    }
  }

  notifyRuntimeChanged(): void {
    this.pump();
  }

  enqueue(
    input: EnqueueAgentRunInput,
    runtime?: AgentRunRuntime,
  ): { run: AgentRunRecord; created: boolean } {
    const effectiveRuntime = runtime ?? this.runtimeProvider?.();
    const queued = AgentRunRepository.enqueue({
      ...input,
      model: input.model ?? effectiveRuntime?.config.model ?? null,
    });
    if (effectiveRuntime && !this.runtimeOverrides.has(queued.run.id)) {
      this.runtimeOverrides.set(queued.run.id, effectiveRuntime);
    }
    if (queued.created) {
      this.emit(queued.run);
      this.emitRunStatus(queued.run);
    }
    this.pump();
    return queued;
  }

  enqueueAndWait(
    input: EnqueueAgentRunInput,
    runtime?: AgentRunRuntime,
    signal?: AbortSignal,
  ): Promise<AgentResult> {
    const queued = this.enqueue(input, runtime);
    const current = AgentRunRepository.getById(queued.run.id);
    if (!current || !["queued", "running"].includes(current.status)) {
      return Promise.resolve(resultFromRecord(current ?? queued.run));
    }

    return new Promise((resolve) => {
      const waiter: Waiter = (result) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        this.removeWaiter(queued.run.id, waiter);
        // 调用方超时或应用退出只结束本次等待，不删除已经持久化的工作。
        // 真正取消必须走 cancel()，避免 queued Run 在重启前被意外丢弃。
        resolve({
          folderId: queued.run.folderId,
          folderName: FolderRepository.findById(queued.run.folderId)?.name ?? "(未知)",
          summary: "运行已取消",
          action: "run_cancelled",
          ok: false,
          error: "运行已取消",
          errorCode: "RUN_CANCELLED",
        });
      };
      const set = this.waiters.get(queued.run.id) ?? new Set<Waiter>();
      set.add(waiter);
      this.waiters.set(queued.run.id, set);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  cancel(id: string, reason = "用户取消了运行", errorCode = "USER_CANCELLED"): boolean {
    const run = AgentRunRepository.getById(id);
    if (!run || !["queued", "running", "waiting_approval"].includes(run.status)) {
      return false;
    }

    if (run.status === "queued") {
      if (!AgentRunRepository.cancelQueued(id, reason, errorCode)) return false;
      this.runtimeOverrides.delete(id);
      const cancelled = AgentRunRepository.getById(id);
      if (cancelled) {
        this.emit(cancelled);
        this.emitRunStatus(cancelled);
        this.settle(cancelled);
      }
      this.pump();
      return true;
    }

    if (run.status === "waiting_approval") {
      AgentRunRepository.finish(id, "cancelled", {
        summary: reason,
        error: reason,
        errorCode,
      });
      this.runtimeOverrides.delete(id);
      const cancelled = AgentRunRepository.getById(id);
      if (cancelled) {
        this.emit(cancelled);
        this.emitRunStatus(cancelled);
        this.settle(cancelled);
      }
      this.pump();
      return true;
    }

    const controller = this.active.get(id);
    if (!controller) return false;
    this.cancelRequests.set(id, { reason, errorCode });
    controller.abort(new Error(reason));
    return true;
  }

  retry(id: string): { run: AgentRunRecord; created: boolean } {
    const original = AgentRunRepository.getById(id);
    if (!original) throw new Error("Agent Run 不存在");
    if (["queued", "running", "waiting_approval"].includes(original.status)) {
      throw new Error("Agent Run 仍在等待、审批或执行中，不能重试");
    }
    return this.enqueue({
      folderId: original.folderId,
      todoId: original.todoId,
      source: "manual",
      lockKey: original.lockKey,
      retryOfRunId: original.id,
    });
  }

  /**
   * 原子处理 HITL 审批请求，并在需要时重新入队恢复暂停的 Agent Run。
   * - 支持 approve（可选 editedArgs + forceOverrideEtag）、reject（可选 abortRun）、mark_externally_completed。
   * - 当 Folder state_etag 发生漂移且 !forceOverrideEtag 时返回结构化 APPROVAL_STATE_DRIFT。
   */
  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<ApprovalResolveResult> {
    const existing = ApprovalRepository.getById(approvalId);
    if (!existing) {
      return {
        ok: false,
        errorCode: "APPROVAL_NOT_FOUND",
        error: "审批请求不存在",
      };
    }

    const run =
      existing.sourceType === "agent_run"
        ? AgentRunRepository.getById(existing.runId)
        : null;
    const currentStateEtag = run ? computeFolderStateEtag(run.folderId) : undefined;

    const runtime =
      (run ? this.runtimeOverrides.get(run.id) : undefined) ??
      this.runtimeProvider?.();
    const registry = runtime?.options?.toolRegistry ?? this.defaultToolRegistry;

    let validatedArgsError: string | null = null;
    if (
      decision.action === "approve" &&
      decision.editedArgs !== undefined &&
      registry
    ) {
      const resolvedTool = await registry.getTool(existing.toolName, {
        folderId: run?.folderId,
      });
      if (resolvedTool) {
        const validation = registry.validateToolArgs(
          resolvedTool.definition,
          decision.editedArgs,
        );
        if (!validation.ok) {
          validatedArgsError = validation.errors.join("; ");
        }
      }
    }

    if (validatedArgsError) {
      return {
        ok: false,
        errorCode: "INVALID_EDITED_ARGS",
        error: `修改后的工具参数校验失败：${validatedArgsError}`,
      };
    }

    const resolved = ApprovalRepository.resolve(
      approvalId,
      decision,
      currentStateEtag,
    );
    if (!resolved.ok) {
      return resolved;
    }

    const updatedApproval = resolved.approval;
    this.dispatchRuntimeEvent({
      type: "approval_resolved",
      runId: updatedApproval.runId,
      runKind: updatedApproval.sourceType === "agent_run" ? "agent" : "workflow",
      folderId: run?.folderId ?? null,
      stepId: updatedApproval.stepId,
      approvalId: updatedApproval.id,
      status: updatedApproval.status,
      decisionAction: decision.action,
      decisionNote: updatedApproval.decisionNote,
      timestamp: Date.now(),
    });

    if (updatedApproval.sourceType !== "agent_run" || !run) {
      return resolved;
    }

    if (decision.action === "approve") {
      AgentRunStepRepository.update(updatedApproval.stepId, {
        status: "pending",
        argsJson:
          updatedApproval.approvedArgsJson ?? updatedApproval.proposedArgsJson,
        argsHash: updatedApproval.argsHash,
        error: null,
      });
      const requeued = AgentRunRepository.requeueFromApproval(run.id);
      if (requeued) {
        this.emit(requeued);
        this.emitRunStatus(requeued);
        this.pump();
      }
      return {
        ok: true,
        approval: updatedApproval,
        resumed: Boolean(requeued),
      };
    }

    if (decision.action === "mark_externally_completed") {
      const note =
        decision.decisionNote?.trim() ||
        "用户已人工核对并确认该外部副作用已完成，跳过重发。";
      AgentRunStepRepository.update(updatedApproval.stepId, {
        status: "succeeded",
        outputJson: JSON.stringify({
          markedExternallyCompleted: true,
          toolName: updatedApproval.toolName,
          note,
        }),
        error: null,
        finishedAt: Date.now(),
      });
      const requeued = AgentRunRepository.requeueFromApproval(run.id);
      if (requeued) {
        this.emit(requeued);
        this.emitRunStatus(requeued);
        this.pump();
      }
      return {
        ok: true,
        approval: updatedApproval,
        resumed: Boolean(requeued),
      };
    }

    // decision.action === "reject"
    const rejectReason = decision.decisionNote?.trim() || "用户拒绝了该工具调用";
    AgentRunStepRepository.update(updatedApproval.stepId, {
      status: "rejected",
      outputJson: JSON.stringify({
        rejectedByUser: true,
        toolName: updatedApproval.toolName,
        reason: rejectReason,
      }),
      error: rejectReason,
      finishedAt: Date.now(),
    });

    if (decision.abortRun) {
      AgentRunRepository.finish(run.id, "cancelled", {
        summary: `审批被拒绝并中止运行：${rejectReason}`,
        error: rejectReason,
        errorCode: "APPROVAL_REJECTED",
      });
      this.runtimeOverrides.delete(run.id);
      const cancelled = AgentRunRepository.getById(run.id);
      if (cancelled) {
        this.emit(cancelled);
        this.emitRunStatus(cancelled);
        this.settle(cancelled);
      }
      return {
        ok: true,
        approval: updatedApproval,
        resumed: false,
      };
    }

    const requeued = AgentRunRepository.requeueFromApproval(run.id);
    if (requeued) {
      this.emit(requeued);
      this.emitRunStatus(requeued);
      this.pump();
    }
    return {
      ok: true,
      approval: updatedApproval,
      resumed: Boolean(requeued),
    };
  }

  private maxConcurrentRuns(): number {
    const configured = this.runtimeProvider?.().options?.modelConcurrency;
    const overrides = Array.from(this.runtimeOverrides.values(), (item) => item.options?.modelConcurrency ?? 1);
    return Math.max(1, Math.min(4, configured ?? Math.max(1, ...overrides)));
  }

  private pump(): void {
    if (this.stopped || this.pumping) return;
    this.pumping = true;
    try {
      while (this.active.size < this.maxConcurrentRuns()) {
        const claimed = AgentRunRepository.claimNext();
        if (!claimed) break;
        const runtime = this.runtimeOverrides.get(claimed.id) ?? this.runtimeProvider?.();
        if (!runtime) {
          AgentRunRepository.finish(claimed.id, "failed", {
            summary: "Agent 运行时尚未配置",
            error: "Agent 运行时尚未配置",
            errorCode: "RUNTIME_NOT_CONFIGURED",
          });
          const failed = AgentRunRepository.getById(claimed.id);
          if (failed) {
            this.emit(failed);
            this.emitRunStatus(failed);
            this.settle(failed);
          }
          continue;
        }
        const controller = new AbortController();
        this.active.set(claimed.id, controller);
        this.emit(claimed);
        this.emitRunStatus(claimed);
        void this.runClaimed(claimed, runtime, controller);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async runClaimed(
    run: AgentRunRecord,
    runtime: AgentRunRuntime,
    controller: AbortController,
  ): Promise<void> {
    let paused = false;
    const emitEvent: RuntimeEventListener = (event) => {
      runtime.options?.emitRuntimeEvent?.(event);
      this.dispatchRuntimeEvent(event);
    };

    try {
      const result = await this.executeRun(run.folderId, runtime.config, {
        ...runtime.options,
        signal: controller.signal,
        runId: run.id,
        todoId: run.todoId,
        emitRuntimeEvent: emitEvent,
        toolRegistry: runtime.options?.toolRegistry ?? this.defaultToolRegistry ?? undefined,
        stateRoot: runtime.options?.stateRoot ?? this.defaultStateRoot,
      });

      if (result.pausedForApproval) {
        paused = true;
        // 保留 runtimeOverrides 以便审批通过后恢复执行时复用原配置
        const current = AgentRunRepository.getById(run.id);
        if (current && current.status === "running") {
          AgentRunRepository.pauseForApproval(
            run.id,
            current.checkpointStepIndex,
            result.summary,
          );
        }
      } else {
        const status = result.ok
          ? "succeeded"
          : controller.signal.aborted || result.errorCode === "RUN_CANCELLED"
            ? "cancelled"
            : "failed";
        const cancellation = this.cancelRequests.get(run.id);
        AgentRunRepository.finish(run.id, status, {
          summary: result.summary,
          error: status === "cancelled" ? cancellation?.reason ?? result.error ?? null : result.error ?? null,
          errorCode: status === "cancelled" ? cancellation?.errorCode ?? "RUN_CANCELLED" : result.errorCode ?? null,
        });
      }
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : String(caught);
      const cancellation = this.cancelRequests.get(run.id);
      AgentRunRepository.finish(run.id, controller.signal.aborted ? "cancelled" : "failed", {
        summary: controller.signal.aborted ? "运行已取消" : `执行异常：${detail}`,
        error: controller.signal.aborted ? cancellation?.reason ?? detail : detail,
        errorCode: controller.signal.aborted ? cancellation?.errorCode ?? "RUN_CANCELLED" : "RUN_EXCEPTION",
      });
    } finally {
      this.active.delete(run.id);
      this.cancelRequests.delete(run.id);
      if (!paused) {
        this.runtimeOverrides.delete(run.id);
      }
      const updated = AgentRunRepository.getById(run.id);
      if (updated) {
        this.emit(updated);
        if (!paused) {
          this.emitRunStatus(updated);
        }
        this.settle(updated);
      }
      this.pump();
    }
  }

  private dispatchRuntimeEvent(event: RuntimeEvent): void {
    try {
      this.onRuntimeEvent?.(event);
    } catch {
      // ignore listener errors
    }
  }

  private emitRunStatus(run: AgentRunRecord): void {
    this.dispatchRuntimeEvent({
      type: "run_status_changed",
      runId: run.id,
      runKind: "agent",
      folderId: run.folderId,
      status: run.status,
      summary: run.summary,
      error: run.error,
      errorCode: run.errorCode,
      usage: {
        promptTokens: run.totalPromptTokens,
        completionTokens: run.totalCompletionTokens,
        totalTokens: run.totalPromptTokens + run.totalCompletionTokens,
      },
      estimatedCostUsd: run.estimatedCostUsd,
      timestamp: Date.now(),
    });
  }

  private emit(run: AgentRunRecord): void {
    this.onChanged?.(run);
  }

  private settle(run: AgentRunRecord): void {
    const waiters = this.waiters.get(run.id);
    if (!waiters) return;
    this.waiters.delete(run.id);
    const result = resultFromRecord(run);
    for (const waiter of waiters) waiter(result);
  }

  private removeWaiter(id: string, waiter: Waiter): void {
    const waiters = this.waiters.get(id);
    if (!waiters) return;
    waiters.delete(waiter);
    if (waiters.size === 0) this.waiters.delete(id);
  }
}

export const agentRunQueue = new AgentRunQueue();
