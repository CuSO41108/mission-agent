// Agent Run Step Repository · agent_run_steps CRUD（Schema v9）
// 负责记录 Durable ReAct 循环中每轮 LLM 调用与每个 Tool 调用的步骤级状态与指标。

import { getDb } from "../db/client";
import type {
  AgentRunStepRecord,
  AgentRunStepStatus,
  AgentRunStepType,
  RiskTier,
} from "../../shared/types";
import { toNumberOrNull, type DbRow } from "./base";

type AgentRunStepRow = DbRow & {
  id: string;
  run_id: string;
  step_index: number;
  sub_index: number;
  step_type: AgentRunStepType;
  status: AgentRunStepStatus;
  model_profile_id: string | null;
  model: string | null;
  tool_call_id: string | null;
  tool_name: string | null;
  args_json: string | null;
  args_hash: string | null;
  idempotency_key: string | null;
  risk_tier: RiskTier | null;
  output_json: string | null;
  output_ref: string | null;
  error: string | null;
  ttft_ms: number | null;
  latency_ms: number | null;
  prompt_tokens: number;
  completion_tokens: number;
  reused_from_run_id: string | null;
  started_at: number | null;
  finished_at: number | null;
};

export interface InsertAgentRunStepInput {
  id?: string;
  runId: string;
  stepIndex: number;
  subIndex?: number;
  stepType: AgentRunStepType;
  status: AgentRunStepStatus;
  modelProfileId?: string | null;
  model?: string | null;
  toolCallId?: string | null;
  toolName?: string | null;
  argsJson?: string | null;
  argsHash?: string | null;
  idempotencyKey?: string | null;
  riskTier?: RiskTier | null;
  outputJson?: string | null;
  outputRef?: string | null;
  error?: string | null;
  ttftMs?: number | null;
  latencyMs?: number | null;
  promptTokens?: number;
  completionTokens?: number;
  reusedFromRunId?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
}

export interface UpdateAgentRunStepPatch {
  status?: AgentRunStepStatus;
  modelProfileId?: string | null;
  model?: string | null;
  argsJson?: string | null;
  argsHash?: string | null;
  idempotencyKey?: string | null;
  riskTier?: RiskTier | null;
  outputJson?: string | null;
  outputRef?: string | null;
  error?: string | null;
  ttftMs?: number | null;
  latencyMs?: number | null;
  promptTokens?: number;
  completionTokens?: number;
  startedAt?: number | null;
  finishedAt?: number | null;
}

export function mapAgentRunStep(row: AgentRunStepRow): AgentRunStepRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stepIndex: Number(row.step_index),
    subIndex: Number(row.sub_index ?? 0),
    stepType: row.step_type,
    status: row.status,
    modelProfileId: row.model_profile_id ? String(row.model_profile_id) : null,
    model: row.model ? String(row.model) : null,
    toolCallId: row.tool_call_id ? String(row.tool_call_id) : null,
    toolName: row.tool_name ? String(row.tool_name) : null,
    argsJson: row.args_json !== null && row.args_json !== undefined ? String(row.args_json) : null,
    argsHash: row.args_hash ? String(row.args_hash) : null,
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    riskTier: (row.risk_tier as RiskTier | null) ?? null,
    outputJson:
      row.output_json !== null && row.output_json !== undefined
        ? String(row.output_json)
        : null,
    outputRef: row.output_ref ? String(row.output_ref) : null,
    error: row.error !== null && row.error !== undefined ? String(row.error) : null,
    ttftMs: toNumberOrNull(row.ttft_ms),
    latencyMs: toNumberOrNull(row.latency_ms),
    promptTokens: Number(row.prompt_tokens ?? 0),
    completionTokens: Number(row.completion_tokens ?? 0),
    reusedFromRunId: row.reused_from_run_id ? String(row.reused_from_run_id) : null,
    startedAt: toNumberOrNull(row.started_at),
    finishedAt: toNumberOrNull(row.finished_at),
  };
}

export const AgentRunStepRepository = {
  insert(input: InsertAgentRunStepInput): AgentRunStepRecord {
    const db = getDb();
    const now = Date.now();
    const record: AgentRunStepRecord = {
      id: input.id ?? `ars-${now}-${Math.random().toString(36).slice(2, 8)}`,
      runId: input.runId,
      stepIndex: input.stepIndex,
      subIndex: input.subIndex ?? 0,
      stepType: input.stepType,
      status: input.status,
      modelProfileId: input.modelProfileId ?? null,
      model: input.model ?? null,
      toolCallId: input.toolCallId ?? null,
      toolName: input.toolName ?? null,
      argsJson: input.argsJson ?? null,
      argsHash: input.argsHash ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      riskTier: input.riskTier ?? null,
      outputJson: input.outputJson ?? null,
      outputRef: input.outputRef ?? null,
      error: input.error ?? null,
      ttftMs: input.ttftMs ?? null,
      latencyMs: input.latencyMs ?? null,
      promptTokens: input.promptTokens ?? 0,
      completionTokens: input.completionTokens ?? 0,
      reusedFromRunId: input.reusedFromRunId ?? null,
      startedAt: input.startedAt ?? null,
      finishedAt: input.finishedAt ?? null,
    };

    db.prepare(`
      INSERT INTO agent_run_steps (
        id, run_id, step_index, sub_index, step_type, status,
        model_profile_id, model, tool_call_id, tool_name,
        args_json, args_hash, idempotency_key, risk_tier,
        output_json, output_ref, error,
        ttft_ms, latency_ms, prompt_tokens, completion_tokens,
        reused_from_run_id, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      record.id,
      record.runId,
      record.stepIndex,
      record.subIndex,
      record.stepType,
      record.status,
      record.modelProfileId,
      record.model,
      record.toolCallId,
      record.toolName,
      record.argsJson,
      record.argsHash,
      record.idempotencyKey,
      record.riskTier,
      record.outputJson,
      record.outputRef,
      record.error,
      record.ttftMs,
      record.latencyMs,
      record.promptTokens,
      record.completionTokens,
      record.reusedFromRunId,
      record.startedAt,
      record.finishedAt,
    );
    return record;
  },

  update(id: string, patch: UpdateAgentRunStepPatch): AgentRunStepRecord | null {
    const db = getDb();
    const sets: string[] = [];
    const values: Array<string | number | null> = [];

    const add = (column: string, value: string | number | null | undefined) => {
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        values.push(value);
      }
    };

    add("status", patch.status);
    add("model_profile_id", patch.modelProfileId);
    add("model", patch.model);
    add("args_json", patch.argsJson);
    add("args_hash", patch.argsHash);
    add("idempotency_key", patch.idempotencyKey);
    add("risk_tier", patch.riskTier);
    add("output_json", patch.outputJson);
    add("output_ref", patch.outputRef);
    add("error", patch.error);
    add("ttft_ms", patch.ttftMs);
    add("latency_ms", patch.latencyMs);
    add("prompt_tokens", patch.promptTokens);
    add("completion_tokens", patch.completionTokens);
    add("started_at", patch.startedAt);
    add("finished_at", patch.finishedAt);

    if (sets.length > 0) {
      values.push(id);
      db.prepare(`UPDATE agent_run_steps SET ${sets.join(", ")} WHERE id = ?;`).run(
        ...values,
      );
    }

    return this.getById(id);
  },

  getById(id: string): AgentRunStepRecord | null {
    const row = getDb()
      .prepare("SELECT * FROM agent_run_steps WHERE id = ?;")
      .get(id) as AgentRunStepRow | undefined;
    return row ? mapAgentRunStep(row) : null;
  },

  listByRun(runId: string): AgentRunStepRecord[] {
    const rows = getDb()
      .prepare(
        "SELECT * FROM agent_run_steps WHERE run_id = ? ORDER BY step_index ASC, sub_index ASC;",
      )
      .all(runId) as AgentRunStepRow[];
    return rows.map(mapAgentRunStep);
  },

  findRunningSideEffectSteps(runId?: string): AgentRunStepRecord[] {
    const db = getDb();
    if (runId) {
      const rows = db
        .prepare(`
          SELECT * FROM agent_run_steps
          WHERE run_id = ?
            AND status = 'running'
            AND risk_tier IN ('T2', 'T3')
          ORDER BY step_index ASC, sub_index ASC;
        `)
        .all(runId) as AgentRunStepRow[];
      return rows.map(mapAgentRunStep);
    }
    const rows = db
      .prepare(`
        SELECT * FROM agent_run_steps
        WHERE status = 'running'
          AND risk_tier IN ('T2', 'T3')
        ORDER BY started_at ASC;
      `)
      .all() as AgentRunStepRow[];
    return rows.map(mapAgentRunStep);
  },

  nextStepIndex(runId: string): number {
    const row = getDb()
      .prepare(
        "SELECT COALESCE(MAX(step_index), -1) + 1 AS next_index FROM agent_run_steps WHERE run_id = ?;",
      )
      .get(runId) as { next_index: number } | undefined;
    return Number(row?.next_index ?? 0);
  },
};
