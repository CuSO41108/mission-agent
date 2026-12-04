// Workflow Repository · 工作流规则、运行、步骤与 Fencing Lease Checkpoint 持久化

import { getDb } from "../db/client";
import type {
  WorkflowCheckpoint,
  WorkflowDataEnvelope,
  WorkflowGraph,
  WorkflowGraphNode,
  WorkflowRule,
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowStepRunRecord,
  WorkflowStepStatus,
  WorkflowTrigger,
} from "../../shared/types";
import { toBool, toNumberOrNull, parseJson, type DbRow } from "./base";
import { graphFromLegacy } from "../workflow/graph";

export type WorkflowDagEdgeState = "pending" | "active" | "inactive";

export interface WorkflowDagSchedulerState {
  readyQueue: string[];
  edgeStates: Record<string, WorkflowDagEdgeState>;
  stepOutputs: Record<string, WorkflowDataEnvelope>;
  dryRunSideEffects?: boolean;
  overrideNodeConfigs?: Record<string, Record<string, unknown>>;
  overrideInputs?: Record<string, WorkflowDataEnvelope>;
  modelProfileOverride?: string | null;
  branchErrors?: Record<string, string>;
}

export interface AtomicStepUpdate {
  stepId: string;
  status: WorkflowStepStatus;
  inputHash?: string | null;
  output?: WorkflowDataEnvelope | null;
  outputRef?: string | null;
  error?: string | null;
  nodeConfigHash?: string | null;
  latencyMs?: number | null;
  costUsd?: number;
  finishedAt?: number | null;
}

export interface SaveStepAndCheckpointAtomicInput {
  runId: string;
  leaseOwner: string;
  leaseEpoch: number;
  stepUpdates?: AtomicStepUpdate[];
  context: WorkflowDataEnvelope;
  nextStepId: string | null;
  checkpointStatus: WorkflowCheckpoint["status"];
  state?: WorkflowDagSchedulerState | null;
  releaseLease?: boolean;
  withinTransaction?: () => void;
}

export class FencingLeaseLostError extends Error {
  readonly runId: string;
  readonly leaseOwner: string;
  readonly leaseEpoch: number;

  constructor(runId: string, leaseOwner: string, leaseEpoch: number) {
    super(
      `工作流运行 ${runId} 的租约已失效（owner=${leaseOwner}, epoch=${leaseEpoch}），已拒绝过期写入`,
    );
    this.name = "FencingLeaseLostError";
    this.runId = runId;
    this.leaseOwner = leaseOwner;
    this.leaseEpoch = leaseEpoch;
  }
}

export interface StepExecutionMetrics {
  latencyMs?: number | null;
  costUsd?: number;
  nodeConfigHash?: string | null;
}

export type WorkflowNodeConfigOverride = Partial<WorkflowGraphNode["config"]>;

export function mapWorkflow(row: DbRow): WorkflowRule {
  const trigger = parseJson<WorkflowTrigger>(row.trigger, { type: "manual", label: "手动执行" });
  const safeTrigger: WorkflowTrigger = "type" in trigger
    ? trigger
    : { type: "manual", label: "手动执行" };
  const base: Omit<WorkflowRule, "graph"> = {
    id: String(row.id),
    name: String(row.name ?? ""),
    enabled: toBool(row.enabled),
    trigger: safeTrigger,
    conditions: parseJson(row.conditions, []),
    actions: parseJson(row.actions, []),
    layout: parseJson(row.layout, []),
    version: Number(row.version ?? 1),
    runs: Number(row.runs ?? 0),
    lastRun: toNumberOrNull(row.last_run),
    lastStatus: row.last_status === "success" || row.last_status === "failed"
      ? row.last_status
      : null,
    lastError: row.last_error ? String(row.last_error) : null,
  };
  const storedGraph = parseJson<WorkflowGraph | null>(row.graph, null);
  return {
    ...base,
    graph:
      (storedGraph?.schemaVersion === 1 || storedGraph?.schemaVersion === 2) &&
      Array.isArray(storedGraph.nodes)
        ? storedGraph
        : graphFromLegacy(base),
  };
}

export const WorkflowRepository = {
  list(): WorkflowRule[] {
    const db = getDb();
    const rows = db.prepare("SELECT * FROM workflows ORDER BY name;").all() as DbRow[];
    return rows.map(mapWorkflow);
  },

  findById(id: string): WorkflowRule | null {
    const db = getDb();
    const row = db.prepare("SELECT * FROM workflows WHERE id = ?;").get(id) as DbRow | undefined;
    return row ? mapWorkflow(row) : null;
  },

  insert(workflow: WorkflowRule): void {
    const db = getDb();
    db.prepare(
      `INSERT INTO workflows
        (id, name, enabled, trigger, conditions, actions, layout, graph, version, runs, last_run, last_status, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         enabled = excluded.enabled,
         trigger = excluded.trigger,
         conditions = excluded.conditions,
         actions = excluded.actions,
         layout = excluded.layout,
         graph = excluded.graph,
         version = excluded.version,
         runs = excluded.runs,
         last_run = excluded.last_run,
         last_status = excluded.last_status,
         last_error = excluded.last_error;`,
    ).run(
      workflow.id,
      workflow.name,
      workflow.enabled ? 1 : 0,
      JSON.stringify(workflow.trigger),
      JSON.stringify(workflow.conditions),
      JSON.stringify(workflow.actions),
      JSON.stringify(workflow.layout),
      JSON.stringify(workflow.graph),
      workflow.version,
      workflow.runs,
      workflow.lastRun,
      workflow.lastStatus,
      workflow.lastError,
    );
    db.prepare(
      `INSERT OR IGNORE INTO workflow_versions (id, workflow_id, version, graph, created_at)
       VALUES (?, ?, ?, ?, ?);`,
    ).run(
      `wfv-${workflow.id}-${workflow.version}`,
      workflow.id,
      workflow.version,
      JSON.stringify(workflow.graph),
      Date.now(),
    );
  },

  ensureGraphSnapshot(id: string, graph: WorkflowGraph, version: number): void {
    const db = getDb();
    db.prepare("UPDATE workflows SET graph = ?, version = ? WHERE id = ?;").run(JSON.stringify(graph), version, id);
    db.prepare(
      `INSERT OR IGNORE INTO workflow_versions (id, workflow_id, version, graph, created_at)
       VALUES (?, ?, ?, ?, ?);`,
    ).run(`wfv-${id}-${version}`, id, version, JSON.stringify(graph), Date.now());
  },

  setEnabled(id: string, enabled: boolean): void {
    const db = getDb();
    db.prepare("UPDATE workflows SET enabled = ? WHERE id = ?;").run(enabled ? 1 : 0, id);
  },

  delete(id: string): boolean {
    const db = getDb();
    const result = db.prepare("DELETE FROM workflows WHERE id = ?;").run(id);
    return Number(result.changes) === 1;
  },

  recordResult(id: string, status: "success" | "failed", error: string | null): void {
    const db = getDb();
    db.prepare(
      `UPDATE workflows
       SET runs = runs + 1, last_run = ?, last_status = ?, last_error = ?
       WHERE id = ?;`,
    ).run(Date.now(), status, error, id);
  },

  updateLastResult(id: string, status: "success" | "failed", error: string | null): void {
    getDb().prepare(
      "UPDATE workflows SET last_run = ?, last_status = ?, last_error = ? WHERE id = ?;",
    ).run(Date.now(), status, error, id);
  },
};

export const WorkflowRunRepository = {
  insert(run: WorkflowRun): void {
    const db = getDb();
    db.prepare(
      `INSERT INTO workflow_runs
        (id, workflow_id, status, trigger_type, folder_id, message, started_at, finished_at, plan_version, resumed_from_run_id, fork_from_step_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    ).run(
      run.id,
      run.workflowId,
      run.status,
      run.triggerType,
      run.folderId,
      run.message,
      run.startedAt,
      run.finishedAt,
      run.planVersion ?? 1,
      run.resumedFromRunId ?? null,
      run.forkFromStepId ?? null,
    );
  },

  update(run: WorkflowRun): void {
    getDb().prepare(
      `UPDATE workflow_runs
       SET status = ?, message = ?, finished_at = ?, plan_version = ?, resumed_from_run_id = ?, fork_from_step_id = ?
       WHERE id = ?;`,
    ).run(
      run.status,
      run.message,
      run.finishedAt,
      run.planVersion ?? 1,
      run.resumedFromRunId ?? null,
      run.forkFromStepId ?? null,
      run.id,
    );
  },

  findById(id: string): WorkflowRun | null {
    const row = getDb().prepare("SELECT * FROM workflow_runs WHERE id = ?;").get(id) as DbRow | undefined;
    return row ? mapRun(row) : null;
  },

  listByWorkflow(workflowId: string, limit = 20): WorkflowRun[] {
    const db = getDb();
    const rows = db.prepare(
      `SELECT * FROM workflow_runs WHERE workflow_id = ? ORDER BY started_at DESC LIMIT ?;`,
    ).all(workflowId, limit) as DbRow[];
    return rows.map(mapRun);
  },

  getRunDetail(runId: string): WorkflowRunDetail | null {
    const run = this.findById(runId);
    if (!run) return null;
    const steps = WorkflowStepRunRepository.list(runId);
    const checkpoint = WorkflowCheckpointRepository.find(runId);
    return {
      run,
      steps,
      checkpointStatus: checkpoint?.status ?? null,
    };
  },
};

function mapRun(row: DbRow): WorkflowRun {
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    status: String(row.status) as WorkflowRun["status"],
    triggerType: String(row.trigger_type) as WorkflowRun["triggerType"],
    folderId: row.folder_id ? String(row.folder_id) : null,
    message: String(row.message ?? ""),
    startedAt: Number(row.started_at),
    finishedAt: Number(row.finished_at),
    planVersion: Number(row.plan_version ?? 1),
    resumedFromRunId: row.resumed_from_run_id ? String(row.resumed_from_run_id) : null,
    forkFromStepId: row.fork_from_step_id ? String(row.fork_from_step_id) : null,
  };
}

function mapStep(row: DbRow): WorkflowStepRunRecord {
  return {
    runId: String(row.run_id),
    stepId: String(row.step_id),
    status: String(row.status) as WorkflowStepStatus,
    idempotencyKey: String(row.idempotency_key),
    inputHash: row.input_hash ? String(row.input_hash) : null,
    output: parseJson<WorkflowDataEnvelope | null>(row.output_json, null),
    outputRef: row.output_ref ? String(row.output_ref) : null,
    error: row.error ? String(row.error) : null,
    attempts: Number(row.attempts ?? 0),
    startedAt: toNumberOrNull(row.started_at),
    finishedAt: toNumberOrNull(row.finished_at),
    nodeConfigHash: row.node_config_hash ? String(row.node_config_hash) : null,
    reusedFromRunId: row.reused_from_run_id ? String(row.reused_from_run_id) : null,
    latencyMs: toNumberOrNull(row.latency_ms),
    costUsd: Number(row.cost_usd ?? 0),
  };
}

export const WorkflowStepRunRepository = {
  initialize(runId: string, stepIds: string[], nodeConfigHashes?: Record<string, string>): void {
    const statement = getDb().prepare(
      `INSERT OR IGNORE INTO workflow_step_runs
       (run_id, step_id, status, idempotency_key, attempts, node_config_hash, cost_usd)
       VALUES (?, ?, 'pending', ?, 0, ?, 0);`,
    );
    for (const stepId of stepIds) {
      statement.run(runId, stepId, `${runId}:${stepId}`, nodeConfigHashes?.[stepId] ?? null);
    }
  },

  list(runId: string): WorkflowStepRunRecord[] {
    return (getDb().prepare("SELECT * FROM workflow_step_runs WHERE run_id = ? ORDER BY rowid;").all(runId) as DbRow[]).map(mapStep);
  },

  find(runId: string, stepId: string): WorkflowStepRunRecord | null {
    const row = getDb().prepare("SELECT * FROM workflow_step_runs WHERE run_id = ? AND step_id = ?;").get(runId, stepId) as DbRow | undefined;
    return row ? mapStep(row) : null;
  },

  markRunning(runId: string, stepId: string, inputHash: string, nodeConfigHash?: string | null): void {
    getDb().prepare(
      `UPDATE workflow_step_runs
       SET status = 'running',
           input_hash = ?,
           node_config_hash = COALESCE(?, node_config_hash),
           error = NULL,
           attempts = attempts + 1,
           started_at = COALESCE(started_at, ?),
           finished_at = NULL
       WHERE run_id = ? AND step_id = ?;`,
    ).run(inputHash, nodeConfigHash ?? null, Date.now(), runId, stepId);
  },

  markSucceeded(
    runId: string,
    stepId: string,
    output: WorkflowDataEnvelope,
    outputRef: string | null = null,
    metrics?: StepExecutionMetrics,
  ): void {
    getDb().prepare(
      `UPDATE workflow_step_runs
       SET status = 'succeeded',
           output_json = ?,
           output_ref = ?,
           error = NULL,
           node_config_hash = COALESCE(?, node_config_hash),
           latency_ms = COALESCE(?, latency_ms),
           cost_usd = COALESCE(?, cost_usd),
           finished_at = ?
       WHERE run_id = ? AND step_id = ?;`,
    ).run(
      JSON.stringify(output),
      outputRef,
      metrics?.nodeConfigHash ?? null,
      metrics?.latencyMs ?? null,
      metrics?.costUsd ?? null,
      Date.now(),
      runId,
      stepId,
    );
  },

  markFailed(
    runId: string,
    stepId: string,
    error: string,
    needsReview = false,
    metrics?: StepExecutionMetrics,
  ): void {
    getDb().prepare(
      `UPDATE workflow_step_runs
       SET status = ?,
           error = ?,
           latency_ms = COALESCE(?, latency_ms),
           cost_usd = COALESCE(?, cost_usd),
           finished_at = ?
       WHERE run_id = ? AND step_id = ?;`,
    ).run(
      needsReview ? "needs_review" : "failed",
      error,
      metrics?.latencyMs ?? null,
      metrics?.costUsd ?? null,
      Date.now(),
      runId,
      stepId,
    );
  },

  markSkipped(runId: string, stepId: string, reason: string | null = null): void {
    const now = Date.now();
    getDb().prepare(
      `UPDATE workflow_step_runs
       SET status = 'skipped',
           error = ?,
           latency_ms = 0,
           cost_usd = 0,
           started_at = COALESCE(started_at, ?),
           finished_at = ?
       WHERE run_id = ? AND step_id = ?;`,
    ).run(reason, now, now, runId, stepId);
  },

  markWaitingApproval(runId: string, stepId: string, reason: string | null = null): void {
    getDb().prepare(
      `UPDATE workflow_step_runs
       SET status = 'needs_review',
           error = ?,
           started_at = COALESCE(started_at, ?),
           finished_at = NULL
       WHERE run_id = ? AND step_id = ?;`,
    ).run(reason, Date.now(), runId, stepId);
  },

  resetPending(runId: string, stepId: string): void {
    getDb().prepare(
      `UPDATE workflow_step_runs
       SET status = 'pending', error = NULL, finished_at = NULL
       WHERE run_id = ? AND step_id = ?;`,
    ).run(runId, stepId);
  },

  /** Time-Travel Fork 复用：从源运行复制已完成步骤（0ms / $0），保留 output 与 output_ref。 */
  insertReused(
    runId: string,
    sourceStep: WorkflowStepRunRecord,
    nodeConfigHash?: string | null,
  ): void {
    const now = Date.now();
    const resolvedConfigHash = nodeConfigHash ?? sourceStep.nodeConfigHash ?? null;
    getDb().prepare(
      `INSERT INTO workflow_step_runs (
         run_id, step_id, status, idempotency_key, input_hash,
         output_json, output_ref, error, attempts, started_at, finished_at,
         node_config_hash, reused_from_run_id, latency_ms, cost_usd
       ) VALUES (?, ?, 'succeeded', ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, 0, 0)
       ON CONFLICT(run_id, step_id) DO UPDATE SET
         status = 'succeeded',
         input_hash = excluded.input_hash,
         output_json = excluded.output_json,
         output_ref = excluded.output_ref,
         error = NULL,
         attempts = 0,
         started_at = excluded.started_at,
         finished_at = excluded.finished_at,
         node_config_hash = excluded.node_config_hash,
         reused_from_run_id = excluded.reused_from_run_id,
         latency_ms = 0,
         cost_usd = 0;`,
    ).run(
      runId,
      sourceStep.stepId,
      `${runId}:${sourceStep.stepId}`,
      sourceStep.inputHash,
      sourceStep.output ? JSON.stringify(sourceStep.output) : null,
      sourceStep.outputRef,
      now,
      now,
      resolvedConfigHash,
      sourceStep.runId,
    );
  },
};

function mapCheckpoint(row: DbRow): WorkflowCheckpoint {
  return {
    runId: String(row.run_id),
    workflowId: String(row.workflow_id),
    planVersion: Number(row.plan_version),
    event: parseJson(row.event_json, {}),
    context: parseJson<WorkflowDataEnvelope>(row.context_json, { version: 1, data: null }),
    nextStepId: row.next_step_id ? String(row.next_step_id) : null,
    status: String(row.status) as WorkflowCheckpoint["status"],
    leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
    leaseExpiresAt: toNumberOrNull(row.lease_expires_at),
    updatedAt: Number(row.updated_at),
    stateJson: row.state_json ? String(row.state_json) : null,
    leaseEpoch: Number(row.lease_epoch ?? 0),
  };
}

function applyAtomicStepUpdate(
  db: ReturnType<typeof getDb>,
  runId: string,
  update: AtomicStepUpdate,
  now: number,
): void {
  const sets: string[] = ["status = ?"];
  const params: Array<string | number | null> = [update.status];

  if (update.inputHash !== undefined) {
    sets.push("input_hash = ?");
    params.push(update.inputHash);
  }
  if (update.output !== undefined) {
    sets.push("output_json = ?");
    params.push(update.output ? JSON.stringify(update.output) : null);
  }
  if (update.outputRef !== undefined) {
    sets.push("output_ref = ?");
    params.push(update.outputRef);
  }
  if (update.error !== undefined) {
    sets.push("error = ?");
    params.push(update.error);
  }
  if (update.nodeConfigHash !== undefined) {
    sets.push("node_config_hash = ?");
    params.push(update.nodeConfigHash);
  }
  if (update.latencyMs !== undefined) {
    sets.push("latency_ms = ?");
    params.push(update.latencyMs);
  }
  if (update.costUsd !== undefined) {
    sets.push("cost_usd = ?");
    params.push(update.costUsd);
  }
  if (update.status === "skipped") {
    sets.push("started_at = COALESCE(started_at, ?)");
    params.push(now);
    sets.push("finished_at = ?");
    params.push(update.finishedAt ?? now);
  } else if (update.finishedAt !== undefined) {
    sets.push("finished_at = ?");
    params.push(update.finishedAt);
  } else if (update.status === "succeeded" || update.status === "failed") {
    sets.push("finished_at = ?");
    params.push(now);
  } else if (update.status === "needs_review") {
    sets.push("started_at = COALESCE(started_at, ?)");
    params.push(now);
  }

  params.push(runId, update.stepId);
  db.prepare(
    `UPDATE workflow_step_runs SET ${sets.join(", ")} WHERE run_id = ? AND step_id = ?;`,
  ).run(...params);
}

export const WorkflowCheckpointRepository = {
  create(checkpoint: WorkflowCheckpoint): void {
    getDb().prepare(
      `INSERT INTO workflow_checkpoints
       (run_id, workflow_id, plan_version, event_json, context_json, next_step_id, status, lease_owner, lease_expires_at, updated_at, state_json, lease_epoch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    ).run(
      checkpoint.runId,
      checkpoint.workflowId,
      checkpoint.planVersion,
      JSON.stringify(checkpoint.event),
      JSON.stringify(checkpoint.context),
      checkpoint.nextStepId,
      checkpoint.status,
      checkpoint.leaseOwner,
      checkpoint.leaseExpiresAt,
      checkpoint.updatedAt,
      checkpoint.stateJson ?? null,
      checkpoint.leaseEpoch ?? 0,
    );
  },

  find(runId: string): WorkflowCheckpoint | null {
    const row = getDb().prepare("SELECT * FROM workflow_checkpoints WHERE run_id = ?;").get(runId) as DbRow | undefined;
    return row ? mapCheckpoint(row) : null;
  },

  parseState(checkpoint: WorkflowCheckpoint | null): WorkflowDagSchedulerState | null {
    if (!checkpoint?.stateJson) return null;
    const parsed = parseJson<WorkflowDagSchedulerState | null>(checkpoint.stateJson, null);
    if (!parsed || typeof parsed !== "object") return null;
    return {
      readyQueue: Array.isArray(parsed.readyQueue) ? parsed.readyQueue : [],
      edgeStates: parsed.edgeStates && typeof parsed.edgeStates === "object" ? parsed.edgeStates : {},
      stepOutputs: parsed.stepOutputs && typeof parsed.stepOutputs === "object" ? parsed.stepOutputs : {},
      dryRunSideEffects: parsed.dryRunSideEffects,
      overrideNodeConfigs: parsed.overrideNodeConfigs,
      overrideInputs: parsed.overrideInputs,
      modelProfileOverride: parsed.modelProfileOverride,
      branchErrors: parsed.branchErrors,
    };
  },

  saveBoundary(
    runId: string,
    context: WorkflowDataEnvelope,
    nextStepId: string | null,
    status: WorkflowCheckpoint["status"],
    state?: WorkflowDagSchedulerState | null,
  ): void {
    if (state !== undefined) {
      getDb().prepare(
        `UPDATE workflow_checkpoints
         SET context_json = ?, next_step_id = ?, status = ?, state_json = ?, updated_at = ?
         WHERE run_id = ?;`,
      ).run(
        JSON.stringify(context),
        nextStepId,
        status,
        state ? JSON.stringify(state) : null,
        Date.now(),
        runId,
      );
      return;
    }
    getDb().prepare(
      `UPDATE workflow_checkpoints
       SET context_json = ?, next_step_id = ?, status = ?, updated_at = ?
       WHERE run_id = ?;`,
    ).run(JSON.stringify(context), nextStepId, status, Date.now(), runId);
  },

  /**
   * 原子抢占工作流运行租约并单调递增 lease_epoch（Fencing Token）。
   * 返回 { acquired, leaseEpoch }；调用方后续所有提交必须携带该 leaseEpoch。
   */
  tryAcquireLease(
    runId: string,
    leaseOwner: string,
    ttlMs: number,
    now = Date.now(),
  ): { acquired: boolean; leaseEpoch: number } {
    const db = getDb();
    const row = db.prepare(
      `UPDATE workflow_checkpoints
       SET lease_owner = ?,
           lease_expires_at = ?,
           lease_epoch = lease_epoch + 1,
           updated_at = ?
       WHERE run_id = ?
         AND (lease_owner IS NULL OR lease_owner = ? OR lease_expires_at IS NULL OR lease_expires_at <= ?)
       RETURNING lease_epoch;`,
    ).get(leaseOwner, now + ttlMs, now, runId, leaseOwner, now) as { lease_epoch: number } | undefined;

    if (row) {
      return { acquired: true, leaseEpoch: Number(row.lease_epoch) };
    }
    const existing = db
      .prepare("SELECT lease_epoch FROM workflow_checkpoints WHERE run_id = ?;")
      .get(runId) as { lease_epoch: number } | undefined;
    return { acquired: false, leaseEpoch: Number(existing?.lease_epoch ?? 0) };
  },

  /** Fencing Token 保护的租约续期：只有 owner 与 epoch 同时匹配时才续期。 */
  renewLease(
    runId: string,
    leaseOwner: string,
    leaseEpoch: number,
    ttlMs: number,
    now = Date.now(),
  ): boolean {
    const result = getDb().prepare(
      `UPDATE workflow_checkpoints
       SET lease_expires_at = ?, updated_at = ?
       WHERE run_id = ? AND lease_owner = ? AND lease_epoch = ?;`,
    ).run(now + ttlMs, now, runId, leaseOwner, leaseEpoch);
    return Number(result.changes) === 1;
  },

  /** Fencing Token 保护的标记步骤运行中（在真正触发外部动作前即验证租约未丢失）。 */
  markStepRunningAtomic(
    runId: string,
    stepId: string,
    inputHash: string,
    nodeConfigHash: string | null,
    leaseOwner: string,
    leaseEpoch: number,
  ): void {
    const db = getDb();
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE;");
    try {
      const leaseCheck = db.prepare(
        `UPDATE workflow_checkpoints
         SET updated_at = ?
         WHERE run_id = ? AND lease_owner = ? AND lease_epoch = ?;`,
      ).run(now, runId, leaseOwner, leaseEpoch);
      if (Number(leaseCheck.changes) !== 1) {
        db.exec("ROLLBACK;");
        throw new FencingLeaseLostError(runId, leaseOwner, leaseEpoch);
      }
      db.prepare(
        `UPDATE workflow_step_runs
         SET status = 'running',
             input_hash = ?,
             node_config_hash = COALESCE(?, node_config_hash),
             error = NULL,
             attempts = attempts + 1,
             started_at = COALESCE(started_at, ?),
             finished_at = NULL
         WHERE run_id = ? AND step_id = ?;`,
      ).run(inputHash, nodeConfigHash, now, runId, stepId);
      db.exec("COMMIT;");
    } catch (error) {
      if (!(error instanceof FencingLeaseLostError)) {
        db.exec("ROLLBACK;");
      }
      throw error;
    }
  },

  /**
   * 单事务原子提交：将步骤结果更新 + Checkpoint 更新 + 可选审批记录写入封装在同一个 BEGIN IMMEDIATE 事务中，
   * 并严格受 WHERE run_id = ? AND lease_owner = ? AND lease_epoch = ? 保护；
   * 若租约已被新接管者抢占（changes !== 1），则回滚并抛出 FencingLeaseLostError，杜绝脑裂与脏覆盖。
   */
  saveStepAndCheckpointAtomic(input: SaveStepAndCheckpointAtomicInput): void {
    const db = getDb();
    const now = Date.now();
    const stateJson = input.state === undefined ? undefined : input.state ? JSON.stringify(input.state) : null;
    const releaseFlag = input.releaseLease ? 1 : 0;

    db.exec("BEGIN IMMEDIATE;");
    try {
      const cpResult =
        stateJson !== undefined
          ? db.prepare(
              `UPDATE workflow_checkpoints
               SET context_json = ?,
                   next_step_id = ?,
                   status = ?,
                   state_json = ?,
                   lease_owner = CASE WHEN ? = 1 THEN NULL ELSE lease_owner END,
                   lease_expires_at = CASE WHEN ? = 1 THEN NULL ELSE lease_expires_at END,
                   updated_at = ?
               WHERE run_id = ? AND lease_owner = ? AND lease_epoch = ?;`,
            ).run(
              JSON.stringify(input.context),
              input.nextStepId,
              input.checkpointStatus,
              stateJson,
              releaseFlag,
              releaseFlag,
              now,
              input.runId,
              input.leaseOwner,
              input.leaseEpoch,
            )
          : db.prepare(
              `UPDATE workflow_checkpoints
               SET context_json = ?,
                   next_step_id = ?,
                   status = ?,
                   lease_owner = CASE WHEN ? = 1 THEN NULL ELSE lease_owner END,
                   lease_expires_at = CASE WHEN ? = 1 THEN NULL ELSE lease_expires_at END,
                   updated_at = ?
               WHERE run_id = ? AND lease_owner = ? AND lease_epoch = ?;`,
            ).run(
              JSON.stringify(input.context),
              input.nextStepId,
              input.checkpointStatus,
              releaseFlag,
              releaseFlag,
              now,
              input.runId,
              input.leaseOwner,
              input.leaseEpoch,
            );

      if (Number(cpResult.changes) !== 1) {
        db.exec("ROLLBACK;");
        throw new FencingLeaseLostError(input.runId, input.leaseOwner, input.leaseEpoch);
      }

      for (const stepUpdate of input.stepUpdates ?? []) {
        applyAtomicStepUpdate(db, input.runId, stepUpdate, now);
      }

      input.withinTransaction?.();
      db.exec("COMMIT;");
    } catch (error) {
      if (!(error instanceof FencingLeaseLostError)) {
        db.exec("ROLLBACK;");
      }
      throw error;
    }
  },

  releaseLease(runId: string, owner: string, leaseEpoch?: number): void {
    if (leaseEpoch !== undefined) {
      getDb().prepare(
        `UPDATE workflow_checkpoints SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE run_id = ? AND lease_owner = ? AND lease_epoch = ?;`,
      ).run(Date.now(), runId, owner, leaseEpoch);
      return;
    }
    getDb().prepare(
      `UPDATE workflow_checkpoints SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE run_id = ? AND lease_owner = ?;`,
    ).run(Date.now(), runId, owner);
  },
};

export const WorkflowVersionRepository = {
  findGraph(workflowId: string, version: number): WorkflowGraph | null {
    const row = getDb().prepare(
      "SELECT graph FROM workflow_versions WHERE workflow_id = ? AND version = ?;",
    ).get(workflowId, version) as DbRow | undefined;
    return row ? parseJson<WorkflowGraph | null>(row.graph, null) : null;
  },
};
