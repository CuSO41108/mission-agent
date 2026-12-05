// Approval Repository · HITL 人工审批请求持久化与原子 CAS 决策（Schema v9）
// 支持 OCC 乐观并发校验（state_etag 漂移检测与 forceOverrideEtag 二次确认）。

import { createHash } from "node:crypto";
import { getDb } from "../db/client";
import type {
  ApprovalDecision,
  ApprovalReasonCode,
  ApprovalRequestRecord,
  ApprovalResolveResult,
  ApprovalRiskTier,
  ApprovalSourceType,
  ApprovalStatus,
} from "../../shared/types";
import { toNumberOrNull, type DbRow } from "./base";

type ApprovalRequestRow = DbRow & {
  id: string;
  source_type: ApprovalSourceType;
  run_id: string;
  step_id: string;
  iteration: number;
  risk_tier: ApprovalRiskTier;
  reason_code: ApprovalReasonCode;
  tool_name: string;
  proposed_args_json: string;
  approved_args_json: string | null;
  args_hash: string;
  preview_text: string;
  idempotency_key: string;
  state_etag: string | null;
  status: ApprovalStatus;
  decision_note: string | null;
  created_at: number;
  decided_at: number | null;
  expires_at: number | null;
};

export interface CreatePendingApprovalInput {
  id?: string;
  sourceType: ApprovalSourceType;
  runId: string;
  stepId: string;
  iteration?: number;
  riskTier: ApprovalRiskTier;
  reasonCode: ApprovalReasonCode;
  toolName: string;
  proposedArgsJson: string;
  argsHash?: string;
  previewText: string;
  idempotencyKey: string;
  stateEtag?: string | null;
  expiresAt?: number | null;
}

export interface ResolveApprovalOptions {
  applyDecision?: (approval: ApprovalRequestRecord) => void;
  validateEditedArgs?: (
    toolName: string,
    editedArgs: Record<string, unknown>,
  ) => { ok: boolean; error?: string };
  driftSummary?: string;
  changedFields?: string[];
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(obj[key])}`)
    .join(",")}}`;
}

export function computeArgsHash(argsOrJson: unknown): string {
  let canonical: string;
  if (typeof argsOrJson === "string") {
    try {
      canonical = canonicalJsonStringify(JSON.parse(argsOrJson));
    } catch {
      canonical = argsOrJson;
    }
  } else {
    canonical = canonicalJsonStringify(argsOrJson);
  }
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * 计算任务舱关键状态快照的乐观并发 ETag（OCC）。
 * 当审批等待期间任务舱信息、待办、材料或 Agent 配置发生变化时，ETag 将立刻变化。
 */
export function computeFolderStateEtag(folderId: string): string {
  const db = getDb();
  const folder = db
    .prepare(
      "SELECT id, name, category, priority, status, deadline, progress, updated_at FROM folders WHERE id = ?;",
    )
    .get(folderId) as DbRow | undefined;
  const todos = db
    .prepare(
      "SELECT id, parent_id, title, done, assignee, agent_task_type, artifact_format FROM todos WHERE folder_id = ? ORDER BY id ASC;",
    )
    .all(folderId) as DbRow[];
  const materials = db
    .prepare(
      "SELECT id, type, name, content, added_at FROM materials WHERE folder_id = ? ORDER BY id ASC;",
    )
    .all(folderId) as DbRow[];
  const agentConfig = db
    .prepare(
      "SELECT enabled, strategy, permissions, workflow_id FROM agent_configs WHERE folder_id = ?;",
    )
    .get(folderId) as DbRow | undefined;

  const snapshot = canonicalJsonStringify({
    folder: folder ?? null,
    todos,
    materials,
    agentConfig: agentConfig ?? null,
  });
  return createHash("sha256").update(snapshot).digest("hex").slice(0, 24);
}

export function mapApprovalRequest(row: ApprovalRequestRow): ApprovalRequestRecord {
  return {
    id: String(row.id),
    sourceType: row.source_type,
    runId: String(row.run_id),
    stepId: String(row.step_id),
    iteration: Number(row.iteration ?? 0),
    riskTier: row.risk_tier,
    reasonCode: row.reason_code,
    toolName: String(row.tool_name),
    proposedArgsJson: String(row.proposed_args_json),
    approvedArgsJson:
      row.approved_args_json !== null && row.approved_args_json !== undefined
        ? String(row.approved_args_json)
        : null,
    argsHash: String(row.args_hash),
    previewText: String(row.preview_text),
    idempotencyKey: String(row.idempotency_key),
    stateEtag: row.state_etag ? String(row.state_etag) : null,
    status: row.status,
    decisionNote:
      row.decision_note !== null && row.decision_note !== undefined
        ? String(row.decision_note)
        : null,
    createdAt: Number(row.created_at),
    decidedAt: toNumberOrNull(row.decided_at),
    expiresAt: toNumberOrNull(row.expires_at),
  };
}

export const ApprovalRepository = {
  createPending(input: CreatePendingApprovalInput): ApprovalRequestRecord {
    const db = getDb();
    const now = Date.now();
    const record: ApprovalRequestRecord = {
      id: input.id ?? `apr-${now}-${Math.random().toString(36).slice(2, 8)}`,
      sourceType: input.sourceType,
      runId: input.runId,
      stepId: input.stepId,
      iteration: input.iteration ?? 0,
      riskTier: input.riskTier,
      reasonCode: input.reasonCode,
      toolName: input.toolName,
      proposedArgsJson: input.proposedArgsJson,
      approvedArgsJson: null,
      argsHash: input.argsHash ?? computeArgsHash(input.proposedArgsJson),
      previewText: input.previewText,
      idempotencyKey: input.idempotencyKey,
      stateEtag: input.stateEtag ?? null,
      status: "pending",
      decisionNote: null,
      createdAt: now,
      decidedAt: null,
      expiresAt: input.expiresAt ?? null,
    };

    db.prepare(`
      INSERT INTO approval_requests (
        id, source_type, run_id, step_id, iteration,
        risk_tier, reason_code, tool_name,
        proposed_args_json, approved_args_json, args_hash,
        preview_text, idempotency_key, state_etag,
        status, decision_note, created_at, decided_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      record.id,
      record.sourceType,
      record.runId,
      record.stepId,
      record.iteration,
      record.riskTier,
      record.reasonCode,
      record.toolName,
      record.proposedArgsJson,
      record.approvedArgsJson,
      record.argsHash,
      record.previewText,
      record.idempotencyKey,
      record.stateEtag,
      record.status,
      record.decisionNote,
      record.createdAt,
      record.decidedAt,
      record.expiresAt,
    );

    return record;
  },

  listPending(limit = 100): ApprovalRequestRecord[] {
    const rows = getDb()
      .prepare(`
        SELECT * FROM approval_requests
        WHERE status = 'pending'
        ORDER BY created_at ASC
        LIMIT ?;
      `)
      .all(limit) as ApprovalRequestRow[];
    return rows.map(mapApprovalRequest);
  },

  listByRun(runId: string): ApprovalRequestRecord[] {
    const rows = getDb()
      .prepare(
        "SELECT * FROM approval_requests WHERE run_id = ? ORDER BY created_at ASC;",
      )
      .all(runId) as ApprovalRequestRow[];
    return rows.map(mapApprovalRequest);
  },

  getById(id: string): ApprovalRequestRecord | null {
    const row = getDb()
      .prepare("SELECT * FROM approval_requests WHERE id = ?;")
      .get(id) as ApprovalRequestRow | undefined;
    return row ? mapApprovalRequest(row) : null;
  },

  findPendingByStep(
    sourceType: ApprovalSourceType,
    runId: string,
    stepId: string,
    iteration = 0,
  ): ApprovalRequestRecord | null {
    const row = getDb()
      .prepare(`
        SELECT * FROM approval_requests
        WHERE source_type = ? AND run_id = ? AND step_id = ? AND iteration = ? AND status = 'pending'
        LIMIT 1;
      `)
      .get(sourceType, runId, stepId, iteration) as ApprovalRequestRow | undefined;
    return row ? mapApprovalRequest(row) : null;
  },

  /**
   * 原子 BEGIN IMMEDIATE CAS 决策：
   * - 防 UI 双击重入（WHERE id = ? AND status = 'pending'）。
   * - 校验过期时间。
   * - 当 state_etag 发生变化且 !decision.forceOverrideEtag 时返回结构化 APPROVAL_STATE_DRIFT。
   */
  resolve(
    approvalId: string,
    decision: ApprovalDecision,
    currentStateEtag?: string | null,
    options?: ResolveApprovalOptions,
  ): ApprovalResolveResult {
    const db = getDb();
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE;");
    try {
      const row = db
        .prepare("SELECT * FROM approval_requests WHERE id = ?;")
        .get(approvalId) as ApprovalRequestRow | undefined;

      if (!row) {
        db.exec("COMMIT;");
        return {
          ok: false,
          errorCode: "APPROVAL_NOT_FOUND",
          error: "审批请求不存在",
        };
      }

      const existing = mapApprovalRequest(row);
      if (existing.status !== "pending") {
        db.exec("COMMIT;");
        return {
          ok: false,
          errorCode: "APPROVAL_ALREADY_DECIDED",
          error: `审批请求已被处理（当前状态：${existing.status}）`,
        };
      }

      if (existing.expiresAt !== null && existing.expiresAt <= now) {
        db.prepare(`
          UPDATE approval_requests
          SET status = 'expired', decided_at = ?
          WHERE id = ? AND status = 'pending';
        `).run(now, approvalId);
        db.exec("COMMIT;");
        return {
          ok: false,
          errorCode: "APPROVAL_EXPIRED",
          error: "审批请求已过期",
        };
      }

      if (decision.action === "approve" && decision.editedArgs !== undefined) {
        if (
          typeof decision.editedArgs !== "object" ||
          decision.editedArgs === null ||
          Array.isArray(decision.editedArgs)
        ) {
          db.exec("COMMIT;");
          return {
            ok: false,
            errorCode: "INVALID_EDITED_ARGS",
            error: "修改后的参数必须是 JSON 对象",
          };
        }
        if (options?.validateEditedArgs) {
          const validation = options.validateEditedArgs(
            existing.toolName,
            decision.editedArgs,
          );
          if (!validation.ok) {
            db.exec("COMMIT;");
            return {
              ok: false,
              errorCode: "INVALID_EDITED_ARGS",
              error: validation.error || "修改后的工具参数未通过 Schema 校验",
            };
          }
        }
      }

      if (
        decision.action === "approve" &&
        currentStateEtag !== undefined &&
        existing.stateEtag !== null &&
        currentStateEtag !== existing.stateEtag &&
        !decision.forceOverrideEtag
      ) {
        db.exec("COMMIT;");
        return {
          ok: false,
          errorCode: "APPROVAL_STATE_DRIFT",
          error:
            options?.driftSummary ??
            "任务舱状态在等待审批期间已发生变更，请复核后开启强制覆盖确认",
          drift: {
            expectedEtag: existing.stateEtag,
            actualEtag: currentStateEtag ?? null,
            summary: options?.driftSummary,
            changedFields: options?.changedFields,
          },
        };
      }

      const nextStatus: ApprovalStatus =
        decision.action === "approve"
          ? "approved"
          : decision.action === "reject"
            ? "rejected"
            : "marked_completed";

      const approvedArgsJson =
        decision.action === "approve"
          ? decision.editedArgs !== undefined
            ? JSON.stringify(decision.editedArgs)
            : existing.proposedArgsJson
          : null;

      const nextArgsHash =
        decision.action === "approve" && decision.editedArgs !== undefined
          ? computeArgsHash(decision.editedArgs)
          : existing.argsHash;

      const updated = db
        .prepare(`
          UPDATE approval_requests
          SET status = ?, approved_args_json = ?, args_hash = ?, decision_note = ?, decided_at = ?
          WHERE id = ? AND status = 'pending';
        `)
        .run(
          nextStatus,
          approvedArgsJson,
          nextArgsHash,
          decision.decisionNote ?? null,
          now,
          approvalId,
        );

      if (Number(updated.changes) !== 1) {
        db.exec("COMMIT;");
        return {
          ok: false,
          errorCode: "APPROVAL_ALREADY_DECIDED",
          error: "审批请求已被并发处理",
        };
      }

      const freshRow = db
        .prepare("SELECT * FROM approval_requests WHERE id = ?;")
        .get(approvalId) as ApprovalRequestRow;
      options?.applyDecision?.(mapApprovalRequest(freshRow));
      db.exec("COMMIT;");
      return {
        ok: true,
        approval: mapApprovalRequest(freshRow),
        resumed: false,
      };
    } catch (error) {
      db.exec("ROLLBACK;");
      return {
        ok: false,
        errorCode: "INTERNAL_ERROR",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
};
