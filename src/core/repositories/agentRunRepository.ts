import { getDb } from "../db/client";
import type {
  AgentRunRecord,
  AgentRunStatus,
  EnqueueAgentRunInput,
} from "../agent/runTypes";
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
      const existing = activeRunForTarget(input.folderId, todoId);
      if (existing) {
        db.exec("COMMIT;");
        return { run: existing, created: false };
      }

      const now = Date.now();
      const run: AgentRunRecord = {
        id: `ar-${now}-${Math.random().toString(36).slice(2, 8)}`,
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

  /** 应用非正常退出后不重放副作用；把遗留 running Run 标记为取消并释放锁。 */
  recoverInterruptedRuns(): number {
    const db = getDb();
    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = db.prepare(`
        UPDATE agent_runs
        SET status = 'cancelled', finished_at = ?, error = '应用在运行完成前退出', error_code = 'APP_INTERRUPTED', lease_owner = NULL
        WHERE status = 'running'
      `).run(Date.now());
      db.exec("DELETE FROM agent_resource_locks;");
      db.exec("COMMIT;");
      return Number(result.changes);
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  },
};
