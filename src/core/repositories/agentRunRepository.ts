import { createHash } from "node:crypto";
import { getDb } from "../db/client";
import type {
  AgentRunRecord,
  AgentRunStatus,
  EnqueueAgentRunInput,
} from "../agent/runTypes";
import { computeArgsHash, computeFolderStateEtag } from "./approvalRepository";
import { toNumberOrNull, type DbRow } from "./base";

type AgentRunRow = DbRow & {
  id: string;
  folder_id: string;
  todo_id: string | null;
  source: AgentRunRecord["source"];
  status: AgentRunStatus;
  lock_key: string;
  queued_at: number;
  started_at: number | null;
  finished_at: number | null;
  summary: string | null;
  error: string | null;
  error_code: string | null;
  model: string | null;
  retry_of_run_id: string | null;
  lease_owner: string | null;
  lease_epoch: number;
  checkpoint_step_index: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  estimated_cost_usd: number;
  parent_run_id: string | null;
  fork_from_step_index: number | null;
};

type RecoveryStepRow = DbRow & {
  id: string;
  run_id: string;
  step_index: number;
  sub_index: number;
  step_type: string;
  status: string;
  tool_name: string | null;
  args_json: string | null;
  args_hash: string | null;
  idempotency_key: string | null;
  risk_tier: string | null;
};

export function mapAgentRun(row: AgentRunRow): AgentRunRecord {
  return {
    id: row.id,
    folderId: row.folder_id,
    todoId: row.todo_id,
    source: row.source,
    status: row.status,
    lockKey: row.lock_key,
    queuedAt: Number(row.queued_at),
    startedAt: toNumberOrNull(row.started_at),
    finishedAt: toNumberOrNull(row.finished_at),
    summary: row.summary,
    error: row.error,
    errorCode: row.error_code,
    model: row.model,
    retryOfRunId: row.retry_of_run_id,
    leaseOwner: row.lease_owner ?? null,
    leaseEpoch: Number(row.lease_epoch ?? 0),
    checkpointStepIndex: Number(row.checkpoint_step_index ?? 0),
    totalPromptTokens: Number(row.total_prompt_tokens ?? 0),
    totalCompletionTokens: Number(row.total_completion_tokens ?? 0),
    estimatedCostUsd: Number(row.estimated_cost_usd ?? 0),
    parentRunId: row.parent_run_id ?? null,
    forkFromStepIndex: toNumberOrNull(row.fork_from_step_index),
  };
}

function activeRunForTarget(folderId: string, todoId: string | null): AgentRunRecord | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT * FROM agent_runs
    WHERE folder_id = ?
      AND ((todo_id IS NULL AND ? IS NULL) OR todo_id = ?)
      AND status IN ('queued', 'running', 'waiting_approval')
    ORDER BY queued_at ASC
    LIMIT 1
  `).get(folderId, todoId, todoId) as AgentRunRow | undefined;
  return row ? mapAgentRun(row) : null;
}

export const AgentRunRepository = {
  enqueue(input: EnqueueAgentRunInput): { run: AgentRunRecord; created: boolean } {
    const db = getDb();
    const todoId = input.todoId ?? null;
    db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = input.workflowStepRunId
        ? this.getById(input.workflowStepRunId)
        : activeRunForTarget(input.folderId, todoId);
      if (existing) {
        db.exec("COMMIT;");
        return { run: existing, created: false };
      }

      const now = Date.now();
      const run: AgentRunRecord = {
        id: input.workflowStepRunId ?? `ar-${now}-${Math.random().toString(36).slice(2, 8)}`,
        folderId: input.folderId,
        todoId,
        source: input.source,
        status: "queued",
        lockKey: input.lockKey ?? `folder:${input.folderId}`,
        queuedAt: now,
        startedAt: null,
        finishedAt: null,
        summary: null,
        error: null,
        errorCode: null,
        model: input.model ?? null,
        retryOfRunId: input.retryOfRunId ?? null,
        leaseOwner: null,
        leaseEpoch: 0,
        checkpointStepIndex: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        estimatedCostUsd: 0,
        parentRunId: input.parentRunId ?? null,
        forkFromStepIndex: input.forkFromStepIndex ?? null,
      };
      db.prepare(`
        INSERT INTO agent_runs (
          id, folder_id, todo_id, source, status, lock_key, queued_at,
          started_at, finished_at, summary, error, error_code, model, retry_of_run_id,
          lease_owner, lease_epoch, checkpoint_step_index,
          total_prompt_tokens, total_completion_tokens, estimated_cost_usd,
          parent_run_id, fork_from_step_index
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        run.id, run.folderId, run.todoId, run.source, run.status, run.lockKey,
        run.queuedAt, null, null, null, null, null, run.model, run.retryOfRunId,
        run.leaseOwner, run.leaseEpoch, run.checkpointStepIndex,
        run.totalPromptTokens, run.totalCompletionTokens, run.estimatedCostUsd,
        run.parentRunId, run.forkFromStepIndex,
      );
      db.exec("COMMIT;");
      return { run, created: true };
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },

  listActive(): AgentRunRecord[] {
    const db = getDb();
    return (db.prepare(`
      SELECT * FROM agent_runs
      WHERE status IN ('queued', 'running', 'waiting_approval')
      ORDER BY queued_at ASC
    `).all() as AgentRunRow[]).map(mapAgentRun);
  },

  listRecent(limit = 50): AgentRunRecord[] {
    const db = getDb();
    return (db.prepare("SELECT * FROM agent_runs ORDER BY queued_at DESC LIMIT ?").all(limit) as AgentRunRow[]).map(mapAgentRun);
  },

  listRecentByFolder(folderId: string, limit = 20): AgentRunRecord[] {
    const db = getDb();
    return (db.prepare(`
      SELECT * FROM agent_runs
      WHERE folder_id = ?
      ORDER BY queued_at DESC
      LIMIT ?
    `).all(folderId, limit) as AgentRunRow[]).map(mapAgentRun);
  },

  getById(id: string): AgentRunRecord | null {
    const row = getDb().prepare("SELECT * FROM agent_runs WHERE id = ?;").get(id) as AgentRunRow | undefined;
    return row ? mapAgentRun(row) : null;
  },

  /**
   * 原子地取得指定 Run 的资源租约。租约过期后可由下一次调度回收，
   * 不依赖内存 Mutex，因此同一任务舱不会被手动执行与心跳同时处理。
   */
  claim(id: string, leaseMs = 15 * 60_000, leaseOwner: string | null = null): AgentRunRecord | null {
    const db = getDb();
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.prepare("DELETE FROM agent_resource_locks WHERE expires_at <= ?;").run(now);
      const row = db.prepare("SELECT * FROM agent_runs WHERE id = ? AND status = 'queued';").get(id) as AgentRunRow | undefined;
      if (!row) {
        db.exec("COMMIT;");
        return null;
      }
      const run = mapAgentRun(row);
      const lock = db.prepare(`
        INSERT INTO agent_resource_locks (lock_key, run_id, expires_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(lock_key) DO UPDATE SET
          run_id = excluded.run_id,
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at
        WHERE agent_resource_locks.expires_at <= ?
      `).run(run.lockKey, run.id, now + leaseMs, now, now);
      if (Number(lock.changes) !== 1) {
        db.exec("COMMIT;");
        return null;
      }
      const nextEpoch = run.leaseEpoch + 1;
      db.prepare(`
        UPDATE agent_runs
        SET status = 'running', started_at = COALESCE(started_at, ?), lease_owner = ?, lease_epoch = ?
        WHERE id = ?;
      `).run(now, leaseOwner, nextEpoch, run.id);
      db.exec("COMMIT;");
      return {
        ...run,
        status: "running",
        startedAt: run.startedAt ?? now,
        leaseOwner,
        leaseEpoch: nextEpoch,
      };
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },

  /** 认领指定 Run（支持 queued 或 waiting_approval 状态），常用于审批通过后的精准恢复。 */
  claimSpecific(
    runId: string,
    leaseMs = 15 * 60_000,
    leaseOwner: string | null = null,
  ): AgentRunRecord | null {
    const db = getDb();
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.prepare("DELETE FROM agent_resource_locks WHERE expires_at <= ?;").run(now);
      const row = db
        .prepare("SELECT * FROM agent_runs WHERE id = ? AND status IN ('queued', 'waiting_approval');")
        .get(runId) as AgentRunRow | undefined;
      if (!row) {
        db.exec("COMMIT;");
        return null;
      }
      const run = mapAgentRun(row);
      const lock = db.prepare(`
        INSERT INTO agent_resource_locks (lock_key, run_id, expires_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(lock_key) DO UPDATE SET
          run_id = excluded.run_id,
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at
        WHERE agent_resource_locks.expires_at <= ?
      `).run(run.lockKey, run.id, now + leaseMs, now, now);
      if (Number(lock.changes) !== 1) {
        db.exec("COMMIT;");
        return null;
      }
      const nextEpoch = run.leaseEpoch + 1;
      const changed = db.prepare(`
        UPDATE agent_runs
        SET status = 'running', started_at = COALESCE(started_at, ?), lease_owner = ?, lease_epoch = ?, error = NULL, error_code = NULL, finished_at = NULL
        WHERE id = ? AND status IN ('queued', 'waiting_approval');
      `).run(now, leaseOwner, nextEpoch, run.id);
      if (Number(changed.changes) !== 1) {
        db.prepare("DELETE FROM agent_resource_locks WHERE run_id = ?;").run(run.id);
        db.exec("COMMIT;");
        return null;
      }
      db.exec("COMMIT;");
      return {
        ...run,
        status: "running",
        startedAt: run.startedAt ?? now,
        finishedAt: null,
        error: null,
        errorCode: null,
        leaseOwner,
        leaseEpoch: nextEpoch,
      };
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },

  /** 按 FIFO 扫描队列，跳过资源冲突项并原子认领第一个可运行的 Run。 */
  claimNext(leaseMs = 24 * 60 * 60_000, leaseOwner: string | null = null): AgentRunRecord | null {
    const db = getDb();
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.prepare("DELETE FROM agent_resource_locks WHERE expires_at <= ?;").run(now);
      const rows = db.prepare(`
        SELECT * FROM agent_runs
        WHERE status = 'queued'
        ORDER BY queued_at ASC, id ASC
      `).all() as AgentRunRow[];
      for (const row of rows) {
        const run = mapAgentRun(row);
        const lock = db.prepare(`
          INSERT INTO agent_resource_locks (lock_key, run_id, expires_at, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(lock_key) DO NOTHING
        `).run(run.lockKey, run.id, now + leaseMs, now);
        if (Number(lock.changes) !== 1) continue;
        const nextEpoch = run.leaseEpoch + 1;
        const changed = db.prepare(`
          UPDATE agent_runs
          SET status = 'running', started_at = COALESCE(started_at, ?), lease_owner = ?, lease_epoch = ?
          WHERE id = ? AND status = 'queued'
        `).run(now, leaseOwner, nextEpoch, run.id);
        if (Number(changed.changes) === 1) {
          db.exec("COMMIT;");
          return {
            ...run,
            status: "running",
            startedAt: run.startedAt ?? now,
            leaseOwner,
            leaseEpoch: nextEpoch,
          };
        }
        db.prepare("DELETE FROM agent_resource_locks WHERE run_id = ?;").run(run.id);
      }
      db.exec("COMMIT;");
      return null;
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },

  /**
   * 原子暂停进入 HITL 等待审批态：
   * - 将 agent_runs.status 更新为 waiting_approval 并记录 checkpoint_step_index。
   * - 立即释放 agent_resource_locks，避免长时间审批阻塞同一任务舱的其他操作。
   */
  pauseForApproval(
    runId: string,
    checkpointStepIndex: number,
    summary?: string | null,
    withinTransaction?: () => void,
  ): AgentRunRecord | null {
    const db = getDb();
    db.exec("BEGIN IMMEDIATE;");
    try {
      const updated = db.prepare(`
        UPDATE agent_runs
        SET status = 'waiting_approval',
            checkpoint_step_index = ?,
            summary = COALESCE(?, summary),
            lease_owner = NULL
        WHERE id = ? AND status = 'running';
      `).run(checkpointStepIndex, summary ?? null, runId);
      if (withinTransaction) {
        if (!updated.changes) throw new Error("运行已不处于执行中，无法暂停审批");
        withinTransaction();
      }
      db.prepare("DELETE FROM agent_resource_locks WHERE run_id = ?;").run(runId);
      const row = db
        .prepare("SELECT * FROM agent_runs WHERE id = ?;")
        .get(runId) as AgentRunRow | undefined;
      db.exec("COMMIT;");
      if (Number(updated.changes) === 0 && !row) return null;
      return row ? mapAgentRun(row) : null;
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },

  /** 审批通过/决策后将 waiting_approval 或 interrupted 的 Run 重新放回队列等待认领恢复。 */
  requeueFromApproval(
    runId: string,
    options?: { checkpointStepIndex?: number },
  ): AgentRunRecord | null {
    const db = getDb();
    db.exec("BEGIN IMMEDIATE;");
    try {
      const updated = db.prepare(`
        UPDATE agent_runs
        SET status = 'queued',
            checkpoint_step_index = COALESCE(?, checkpoint_step_index),
            error = NULL,
            error_code = NULL,
            finished_at = NULL
        WHERE id = ? AND status IN ('waiting_approval', 'interrupted');
      `).run(options?.checkpointStepIndex ?? null, runId);
      const row = db
        .prepare("SELECT * FROM agent_runs WHERE id = ?;")
        .get(runId) as AgentRunRow | undefined;
      db.exec("COMMIT;");
      if (Number(updated.changes) !== 1) return null;
      return row ? mapAgentRun(row) : null;
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },

  /** 累加单次或累计 Token 消耗与预估成本（USD）。 */
  updateUsage(
    runId: string,
    promptTokens: number,
    completionTokens: number,
    costUsd = 0,
  ): void {
    const db = getDb();
    db.prepare(`
      UPDATE agent_runs
      SET total_prompt_tokens = total_prompt_tokens + ?,
          total_completion_tokens = total_completion_tokens + ?,
          estimated_cost_usd = estimated_cost_usd + ?
      WHERE id = ?;
    `).run(promptTokens, completionTokens, costUsd, runId);
  },

  updateCheckpoint(runId: string, checkpointStepIndex: number): void {
    const db = getDb();
    db.prepare(`
      UPDATE agent_runs
      SET checkpoint_step_index = ?
      WHERE id = ?;
    `).run(checkpointStepIndex, runId);
  },

  hasLockForKey(lockKey: string): boolean {
    const row = getDb()
      .prepare("SELECT 1 FROM agent_resource_locks WHERE lock_key = ? AND expires_at > ? LIMIT 1;")
      .get(lockKey, Date.now());
    return Boolean(row);
  },

  finish(
    id: string,
    status: Extract<AgentRunStatus, "succeeded" | "failed" | "cancelled" | "interrupted">,
    result: Pick<AgentRunRecord, "summary" | "error" | "errorCode">,
  ): void {
    const db = getDb();
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.prepare(`
        UPDATE agent_runs
        SET status = ?, finished_at = ?, summary = ?, error = ?, error_code = ?, lease_owner = NULL
        WHERE id = ? AND status IN ('running', 'waiting_approval')
      `).run(status, Date.now(), result.summary, result.error, result.errorCode, id);
      db.prepare("DELETE FROM agent_resource_locks WHERE run_id = ?;").run(id);
      if (status === "cancelled") {
        db.prepare(`UPDATE approval_requests SET status='expired', decided_at=?, decision_note=?
          WHERE source_type='agent_run' AND run_id=? AND status='pending'`)
          .run(Date.now(), result.summary, id);
      }
      db.exec("COMMIT;");
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },

  cancelQueued(id: string, error: string, errorCode: string): boolean {
    const db = getDb();
    const result = db.prepare(`
      UPDATE agent_runs
      SET status = 'cancelled', finished_at = ?, error = ?, error_code = ?
      WHERE id = ? AND status = 'queued'
    `).run(Date.now(), error, errorCode, id);
    return Number(result.changes) === 1;
  },

  /**
   * 步骤感知崩溃恢复：
   * - 若存在 status='running' 且 risk_tier IN ('T2','T3') 的副作用步骤：
   *   不盲目重放，自动将该步骤与 Run 升级为 waiting_approval，并创建 T3 UNCERTAIN_SIDE_EFFECT_ON_CRASH 审批单。
   * - 若存在已持久化步骤（非副作用运行中步骤）：
   *   仅将中断的 llm_turn/T0/T1 running 步骤标为 failed，保留所有已完成步骤，Run 标为 interrupted。
   * - 若无任何持久化步骤（旧版/启动前中断）：
   *   保持兼容语义标记为 cancelled（APP_INTERRUPTED）。
   */
  recoverInterruptedRuns(): number {
    const db = getDb();
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE;");
    try {
      const runningRuns = db
        .prepare("SELECT * FROM agent_runs WHERE status = 'running';")
        .all() as AgentRunRow[];

      for (const runRow of runningRuns) {
        const steps = db
          .prepare(`
            SELECT id, run_id, step_index, sub_index, step_type, status,
                   tool_name, args_json, args_hash, idempotency_key, risk_tier
            FROM agent_run_steps
            WHERE run_id = ?
            ORDER BY step_index ASC, sub_index ASC;
          `)
          .all(runRow.id) as RecoveryStepRow[];

        const runningSideEffectSteps = steps.filter(
          (step) =>
            step.status === "running" &&
            (step.risk_tier === "T2" || step.risk_tier === "T3"),
        );

        if (runningSideEffectSteps.length > 0) {
          const stateEtag = computeFolderStateEtag(runRow.folder_id);
          let maxStepIndex = Number(runRow.checkpoint_step_index ?? 0);

          for (const step of runningSideEffectSteps) {
            maxStepIndex = Math.max(maxStepIndex, Number(step.step_index));
            db.prepare(`
              UPDATE agent_run_steps
              SET status = 'waiting_approval',
                  error = '应用在副作用步骤执行期间中断，需人工核对外部是否已完成',
                  finished_at = ?
              WHERE id = ?;
            `).run(now, step.id);

            const proposedArgsJson = step.args_json ?? "{}";
            const argsHash = step.args_hash ?? computeArgsHash(proposedArgsJson);
            const idempotencyKey =
              step.idempotency_key ??
              createHash("sha256")
                .update(`${runRow.id}:${step.id}:${step.step_index}`)
                .digest("hex");
            const approvalId = `apr-crash-${now}-${Math.random().toString(36).slice(2, 8)}`;
            const toolName = step.tool_name ?? "unknown_tool";
            const previewText = `应用在执行副作用工具 ${toolName} 期间发生中断，请核对外部是否已送达后选择「标记外部已完成」或「批准重试」。`;

            db.prepare(`
              INSERT OR IGNORE INTO approval_requests (
                id, source_type, run_id, step_id, iteration,
                risk_tier, reason_code, tool_name,
                proposed_args_json, approved_args_json, args_hash,
                preview_text, idempotency_key, state_etag,
                status, decision_note, created_at, decided_at, expires_at
              ) VALUES (?, 'agent_run', ?, ?, ?, 'T3', 'UNCERTAIN_SIDE_EFFECT_ON_CRASH', ?, ?, NULL, ?, ?, ?, ?, 'pending', NULL, ?, NULL, NULL);
            `).run(
              approvalId,
              runRow.id,
              step.id,
              Number(step.step_index),
              toolName,
              proposedArgsJson,
              argsHash,
              previewText,
              idempotencyKey,
              stateEtag,
              now,
            );
          }

          db.prepare(`
            UPDATE agent_runs
            SET status = 'waiting_approval',
                checkpoint_step_index = ?,
                error = '应用在副作用步骤执行期间中断，已转为 T3 人工对账审批',
                error_code = 'UNCERTAIN_SIDE_EFFECT_ON_CRASH',
                lease_owner = NULL
            WHERE id = ?;
          `).run(maxStepIndex, runRow.id);
        } else if (steps.length > 0) {
          db.prepare(`
            UPDATE agent_run_steps
            SET status = 'failed',
                error = '应用在运行完成前退出',
                finished_at = ?
            WHERE run_id = ? AND status = 'running';
          `).run(now, runRow.id);

          const lastSucceeded = steps
            .filter((s) => s.status === "succeeded")
            .reduce((max, s) => Math.max(max, Number(s.step_index)), 0);

          db.prepare(`
            UPDATE agent_runs
            SET status = 'interrupted',
                checkpoint_step_index = ?,
                finished_at = ?,
                error = '应用在运行完成前退出',
                error_code = 'APP_INTERRUPTED',
                lease_owner = NULL
            WHERE id = ?;
          `).run(lastSucceeded, now, runRow.id);
        } else {
          db.prepare(`
            UPDATE agent_runs
            SET status = 'cancelled',
                finished_at = ?,
                error = '应用在运行完成前退出',
                error_code = 'APP_INTERRUPTED',
                lease_owner = NULL
            WHERE id = ?;
          `).run(now, runRow.id);
        }
      }

      db.exec("DELETE FROM agent_resource_locks;");
      db.exec("COMMIT;");
      return runningRuns.length;
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },
};
