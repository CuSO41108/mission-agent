// Agent Time-Travel Fork · 从历史 Agent Run 指定步骤分叉并零成本复用前置轨迹

import { getDb } from "../db/client";
import { AgentRunRepository } from "../repositories/agentRunRepository";
import { AgentRunStepRepository } from "../repositories/agentRunStepRepository";
import type {
  AgentRunRecord,
  AgentRunStepRecord,
  ForkAgentRunInput,
} from "../../shared/types";

export interface ForkCheckpointPayload {
  forkCheckpoint: true;
  sourceRunId: string;
  fromStepIndex: number;
  overrideMessage: string | null;
  modelProfileOverride: string | null;
  dryRunSideEffects: boolean;
}

export type ForkAgentEnqueueFn = (run: AgentRunRecord) => void;

/** 从 Agent Run 的持久化步骤中提取 Fork 注入的 Checkpoint 元数据（供恢复执行读取 overrideMessage 等）。 */
export function extractForkCheckpoint(
  steps: AgentRunStepRecord[],
): ForkCheckpointPayload | null {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.stepType !== "checkpoint" || !step.outputJson) continue;
    try {
      const parsed = JSON.parse(step.outputJson) as Partial<ForkCheckpointPayload>;
      if (parsed && parsed.forkCheckpoint === true && typeof parsed.sourceRunId === "string") {
        return {
          forkCheckpoint: true,
          sourceRunId: parsed.sourceRunId,
          fromStepIndex: Number(parsed.fromStepIndex ?? step.stepIndex),
          overrideMessage:
            typeof parsed.overrideMessage === "string" ? parsed.overrideMessage : null,
          modelProfileOverride:
            typeof parsed.modelProfileOverride === "string"
              ? parsed.modelProfileOverride
              : null,
          dryRunSideEffects: Boolean(parsed.dryRunSideEffects),
        };
      }
    } catch {
      // ignore malformed json
    }
  }
  return null;
}

/**
 * 从历史 Agent Run 的第 `fromStepIndex` 步创建 Time-Travel Fork：
 * - 原子创建新的 `queued` 状态 `agent_runs`（记录 `parent_run_id`、`fork_from_step_index`、`checkpoint_step_index`）；
 * - 将 `step_index < fromStepIndex` 的所有历史步骤零成本克隆（`reused_from_run_id = sourceRunId`、`latency_ms = 0`、`prompt_tokens = 0`、`completion_tokens = 0`）；
 * - 若提供了 `overrideMessage`（或 `dryRunSideEffects` / `modelProfileOverride`），写入合成 `checkpoint` 步骤供后续 `AgentLoop` 续跑读取；
 * - 若提供 `enqueueFn`，在事务提交后调用以触发 `agentRunQueue.pump()`。
 */
export function forkAgentRun(
  input: ForkAgentRunInput,
  enqueueFn?: ForkAgentEnqueueFn,
): AgentRunRecord {
  const sourceRun = AgentRunRepository.getById(input.sourceRunId);
  if (!sourceRun) {
    throw new Error(`源 Agent Run 不存在：${input.sourceRunId}`);
  }
  if (!Number.isInteger(input.fromStepIndex) || input.fromStepIndex < 0) {
    throw new Error("fromStepIndex 必须为非负整数");
  }

  const sourceSteps = AgentRunStepRepository.listByRun(input.sourceRunId);
  const priorSteps = sourceSteps.filter((step) => step.stepIndex < input.fromStepIndex);

  const now = Date.now();
  const forkedRunId = `ar-fork-${now}-${Math.random().toString(36).slice(2, 8)}`;
  const overrideMessage = input.overrideMessage?.trim() || null;
  const resolvedModel =
    input.modelProfileOverride !== undefined
      ? input.modelProfileOverride
      : sourceRun.model;

  const forkedRun: AgentRunRecord = {
    id: forkedRunId,
    folderId: sourceRun.folderId,
    todoId: sourceRun.todoId,
    source: "manual",
    status: "queued",
    lockKey: sourceRun.lockKey,
    queuedAt: now,
    startedAt: null,
    finishedAt: null,
    summary: overrideMessage
      ? `从步骤 #${input.fromStepIndex} 分叉回放（已注入覆盖指令）`
      : `从步骤 #${input.fromStepIndex} 分叉回放`,
    error: null,
    errorCode: null,
    model: resolvedModel,
    retryOfRunId: null,
    leaseOwner: null,
    leaseEpoch: 0,
    checkpointStepIndex: input.fromStepIndex,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    estimatedCostUsd: 0,
    parentRunId: sourceRun.id,
    forkFromStepIndex: input.fromStepIndex,
  };

  const db = getDb();
  db.exec("BEGIN IMMEDIATE;");
  try {
    db.prepare(`
      INSERT INTO agent_runs (
        id, folder_id, todo_id, source, status, lock_key, queued_at,
        started_at, finished_at, summary, error, error_code, model, retry_of_run_id,
        lease_owner, lease_epoch, checkpoint_step_index,
        total_prompt_tokens, total_completion_tokens, estimated_cost_usd,
        parent_run_id, fork_from_step_index
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      forkedRun.id,
      forkedRun.folderId,
      forkedRun.todoId,
      forkedRun.source,
      forkedRun.status,
      forkedRun.lockKey,
      forkedRun.queuedAt,
      forkedRun.startedAt,
      forkedRun.finishedAt,
      forkedRun.summary,
      forkedRun.error,
      forkedRun.errorCode,
      forkedRun.model,
      forkedRun.retryOfRunId,
      forkedRun.leaseOwner,
      forkedRun.leaseEpoch,
      forkedRun.checkpointStepIndex,
      forkedRun.totalPromptTokens,
      forkedRun.totalCompletionTokens,
      forkedRun.estimatedCostUsd,
      forkedRun.parentRunId,
      forkedRun.forkFromStepIndex,
    );

    const insertStepStmt = db.prepare(`
      INSERT INTO agent_run_steps (
        id, run_id, step_index, sub_index, step_type, status,
        model_profile_id, model, tool_call_id, tool_name,
        args_json, args_hash, idempotency_key, risk_tier,
        output_json, output_ref, error,
        ttft_ms, latency_ms, prompt_tokens, completion_tokens,
        reused_from_run_id, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `);

    for (let i = 0; i < priorSteps.length; i += 1) {
      const step = priorSteps[i];
      const clonedStepId = `ars-fork-${now}-${i}-${Math.random().toString(36).slice(2, 7)}`;
      insertStepStmt.run(
        clonedStepId,
        forkedRun.id,
        step.stepIndex,
        step.subIndex,
        step.stepType,
        step.status,
        step.modelProfileId,
        step.model,
        step.toolCallId,
        step.toolName,
        step.argsJson,
        step.argsHash,
        step.idempotencyKey ? `${forkedRun.id}:reused:${step.idempotencyKey}` : null,
        step.riskTier,
        step.outputJson,
        step.outputRef,
        step.error,
        0, // ttft_ms = 0 (reused)
        0, // latency_ms = 0 (reused)
        0, // prompt_tokens = 0 ($0 cost)
        0, // completion_tokens = 0 ($0 cost)
        sourceRun.id,
        now,
        now,
      );
    }

    if (
      overrideMessage !== null ||
      input.dryRunSideEffects ||
      input.modelProfileOverride !== undefined
    ) {
      const checkpointPayload: ForkCheckpointPayload = {
        forkCheckpoint: true,
        sourceRunId: sourceRun.id,
        fromStepIndex: input.fromStepIndex,
        overrideMessage,
        modelProfileOverride: input.modelProfileOverride ?? null,
        dryRunSideEffects: Boolean(input.dryRunSideEffects),
      };
      const cpStepId = `ars-fork-cp-${now}-${Math.random().toString(36).slice(2, 7)}`;
      insertStepStmt.run(
        cpStepId,
        forkedRun.id,
        input.fromStepIndex,
        0,
        "checkpoint",
        "succeeded",
        input.modelProfileOverride ?? null,
        resolvedModel,
        null,
        null,
        null,
        null,
        `${forkedRun.id}:fork-checkpoint`,
        null,
        JSON.stringify(checkpointPayload),
        null,
        null,
        0,
        0,
        0,
        0,
        null,
        now,
        now,
      );
    }

    db.exec("COMMIT;");
  } catch (caught) {
    db.exec("ROLLBACK;");
    throw caught;
  }

  enqueueFn?.(forkedRun);
  return AgentRunRepository.getById(forkedRun.id) ?? forkedRun;
}
