// 数据库迁移 · 幂等执行建表与版本演进（含 Schema v9 SQLite 12-Step Table Rebuild）
// 机制：schema_version 表记录已应用的版本号
// 每次启动比对 SCHEMA_VERSION 常量，按版本段安全升级

import type { DatabaseSync } from "node:sqlite";
import { getDb } from "./client";
import {
  ALL_SCHEMA_SQL,
  BASE_SCHEMA_SQL,
  CREATE_AGENT_RUNS_V9_INDEXES,
  CREATE_WORKFLOW_CHECKPOINTS_TABLE,
  CREATE_WORKFLOW_RUNS_TABLE,
  CREATE_WORKFLOW_STEP_RUNS_TABLE,
  CREATE_WORKFLOWS_TABLE,
  SCHEMA_VERSION,
  V10_NEW_SCHEMA_SQL,
  V9_NEW_SCHEMA_SQL,
} from "./schema";

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table});`).all() as Array<{ name: string }>;
  return columns.some((item) => item.name === column);
}

function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  definition: string,
): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

function applyLegacyMigrationsThroughV8(db: DatabaseSync, currentVersion: number): void {
  db.exec("BEGIN IMMEDIATE;");
  try {
    for (const sql of BASE_SCHEMA_SQL) {
      db.exec(sql);
    }

    if (currentVersion < 2) {
      db.exec(`
        DELETE FROM integrations
        WHERE id IN (
          'int-email', 'int-feishu', 'int-calendar', 'int-wechat',
          'int-slack', 'int-xhs', 'int-notion', 'int-telegram'
        );
      `);
    }

    if (currentVersion < 3) {
      ensureColumn(db, "todos", "agent_task_type", "TEXT DEFAULT 'analysis'");
      ensureColumn(db, "todos", "artifact_format", "TEXT DEFAULT 'markdown'");
      ensureColumn(db, "todos", "workflow_id", "TEXT");
      ensureColumn(db, "agent_configs", "workflow_id", "TEXT");
      ensureColumn(db, "workflows", "layout", "TEXT");
      ensureColumn(db, "workflows", "last_status", "TEXT");
      ensureColumn(db, "workflows", "last_error", "TEXT");
      db.exec(`
        UPDATE todos SET agent_task_type = 'analysis' WHERE agent_task_type IS NULL;
        UPDATE todos SET artifact_format = 'markdown' WHERE artifact_format IS NULL;
        DELETE FROM workflows WHERE id IN ('wf-001', 'wf-002', 'wf-003', 'wf-004');
        UPDATE workflows SET runs = 0, last_run = NULL, last_status = NULL, last_error = NULL;
      `);
    }

    if (currentVersion < 4) {
      db.exec(`
        DELETE FROM timeline
        WHERE id IN (
          'tl-001', 'tl-002', 'tl-003', 'tl-004',
          'tl-101', 'tl-102', 'tl-103',
          'tl-201', 'tl-202',
          'tl-301', 'tl-302',
          'tl-401', 'tl-402',
          'tl-501', 'tl-502'
        );
        UPDATE agent_configs
        SET last_action = NULL
        WHERE folder_id IN ('f-001', 'f-002', 'f-003', 'f-004', 'f-005', 'f-006')
          AND NOT EXISTS (
            SELECT 1 FROM timeline
            WHERE timeline.folder_id = agent_configs.folder_id
              AND timeline.actor = 'agent'
          );
        UPDATE folders
        SET progress = CASE
          WHEN (SELECT COUNT(*) FROM todos WHERE todos.folder_id = folders.id) = 0 THEN 0
          ELSE CAST(ROUND(
            100.0 * (SELECT COUNT(*) FROM todos WHERE todos.folder_id = folders.id AND todos.done = 1)
            / (SELECT COUNT(*) FROM todos WHERE todos.folder_id = folders.id)
          ) AS INTEGER)
        END;
      `);
    }

    if (currentVersion < 5) {
      db.exec(`
        UPDATE todos
        SET done = 1
        WHERE done = 0
          AND folder_id IN (SELECT id FROM folders WHERE status = 'done');
        UPDATE folders
        SET progress = 100, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE status = 'done';
      `);
    }

    if (currentVersion < 7) {
      ensureColumn(db, "agent_runs", "retry_of_run_id", "TEXT");
      ensureColumn(db, "agent_runs", "model", "TEXT");
    }

    if (currentVersion < 8) {
      ensureColumn(db, "workflows", "graph", "TEXT");
      ensureColumn(db, "workflows", "version", "INTEGER NOT NULL DEFAULT 1");
      ensureColumn(db, "workflow_runs", "plan_version", "INTEGER NOT NULL DEFAULT 1");
      ensureColumn(db, "workflow_runs", "resumed_from_run_id", "TEXT");
    }

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
}

/**
 * Schema v9 升级（适用于已有 v1..v8 数据库）：
 * 严格遵循 SQLite 12-Step Table Rebuild 规程：
 * 1. 事务外关闭外键约束（PRAGMA foreign_keys = OFF 在活跃事务内是 no-op）
 * 2. BEGIN IMMEDIATE 开启独占写事务
 * 3. 创建 agent_runs_v9_new → 迁移旧数据 → DROP 旧表 → RENAME 新表 → 重建索引
 * 4. 创建 v9 新表 / 双 FTS5 虚表 / 触发器
 * 5. PRAGMA foreign_key_check 验真
 * 6. 写入 schema_version = 9 并 COMMIT
 * 7. finally 块在事务外恢复 PRAGMA foreign_keys = ON
 */
function applyV9Migration(db: DatabaseSync): void {
  db.exec("PRAGMA foreign_keys = OFF;");
  let inTx = false;
  try {
    db.exec("BEGIN IMMEDIATE;");
    inTx = true;

    const existingCols = new Set(
      (db.prepare("PRAGMA table_info(agent_runs);").all() as Array<{ name: string }>).map(
        (col) => col.name,
      ),
    );

    db.exec("DROP TABLE IF EXISTS agent_runs_v9_new;");
    db.exec(`
      CREATE TABLE agent_runs_v9_new (
        id TEXT PRIMARY KEY,
        folder_id TEXT NOT NULL,
        todo_id TEXT,
        source TEXT NOT NULL CHECK(source IN ('heartbeat','manual','workflow')),
        status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_approval','succeeded','failed','cancelled','interrupted')),
        lock_key TEXT NOT NULL,
        queued_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        summary TEXT,
        error TEXT,
        error_code TEXT,
        model TEXT,
        retry_of_run_id TEXT,
        lease_owner TEXT,
        lease_epoch INTEGER NOT NULL DEFAULT 0,
        checkpoint_step_index INTEGER NOT NULL DEFAULT 0,
        total_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        total_completion_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        parent_run_id TEXT,
        fork_from_step_index INTEGER,
        FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE,
        FOREIGN KEY(todo_id) REFERENCES todos(id) ON DELETE SET NULL,
        FOREIGN KEY(retry_of_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL,
        FOREIGN KEY(parent_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL
      );
    `);

    const modelExpr = existingCols.has("model") ? "model" : "NULL";
    const retryExpr = existingCols.has("retry_of_run_id") ? "retry_of_run_id" : "NULL";
    const leaseOwnerExpr = existingCols.has("lease_owner") ? "lease_owner" : "NULL";
    const leaseEpochExpr = existingCols.has("lease_epoch") ? "COALESCE(lease_epoch, 0)" : "0";
    const checkpointExpr = existingCols.has("checkpoint_step_index")
      ? "COALESCE(checkpoint_step_index, 0)"
      : "0";
    const promptTokensExpr = existingCols.has("total_prompt_tokens")
      ? "COALESCE(total_prompt_tokens, 0)"
      : "0";
    const completionTokensExpr = existingCols.has("total_completion_tokens")
      ? "COALESCE(total_completion_tokens, 0)"
      : "0";
    const costExpr = existingCols.has("estimated_cost_usd")
      ? "COALESCE(estimated_cost_usd, 0)"
      : "0";
    const parentRunExpr = existingCols.has("parent_run_id") ? "parent_run_id" : "NULL";
    const forkStepExpr = existingCols.has("fork_from_step_index")
      ? "fork_from_step_index"
      : "NULL";

    db.exec(`
      INSERT INTO agent_runs_v9_new (
        id, folder_id, todo_id, source, status, lock_key, queued_at,
        started_at, finished_at, summary, error, error_code, model, retry_of_run_id,
        lease_owner, lease_epoch, checkpoint_step_index,
        total_prompt_tokens, total_completion_tokens, estimated_cost_usd,
        parent_run_id, fork_from_step_index
      )
      SELECT
        id, folder_id, todo_id, source, status, lock_key, queued_at,
        started_at, finished_at, summary, error, error_code, ${modelExpr}, ${retryExpr},
        ${leaseOwnerExpr}, ${leaseEpochExpr}, ${checkpointExpr},
        ${promptTokensExpr}, ${completionTokensExpr}, ${costExpr},
        ${parentRunExpr}, ${forkStepExpr}
      FROM agent_runs;
    `);

    db.exec("DROP TABLE agent_runs;");
    db.exec("ALTER TABLE agent_runs_v9_new RENAME TO agent_runs;");
    db.exec(CREATE_AGENT_RUNS_V9_INDEXES);

    for (const sql of V9_NEW_SCHEMA_SQL) {
      db.exec(sql);
    }

    const fkViolations = db.prepare("PRAGMA foreign_key_check;").all();
    if (fkViolations.length > 0) {
      throw new Error(
        `PRAGMA foreign_key_check 发现 ${fkViolations.length} 条外键冲突：${JSON.stringify(fkViolations)}`,
      );
    }

    db.prepare(
      "INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (?, ?);",
    ).run(9, Date.now());

    db.exec("COMMIT;");
    inTx = false;
  } catch (err) {
    if (inTx) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

/**
 * Schema v10 升级（适用于已有 v9 数据库或刚从 v1..v8 升至 v9 的数据库）：
 * 1. 创建 llm_usage_ledger 表与查询索引
 * 2. 幂等扩展 workflow_checkpoints / workflow_runs / workflow_step_runs 的 Phase 2 DAG 与 Fork 字段
 * 3. 写入 schema_version = 10
 */
function applyV10Migration(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE;");
  try {
    // 兼容极简旧库（如仅建了部分表的测试库），确保工作流表存在后再做列级幂等扩展
    db.exec(CREATE_WORKFLOWS_TABLE);
    db.exec(CREATE_WORKFLOW_RUNS_TABLE);
    db.exec(CREATE_WORKFLOW_STEP_RUNS_TABLE);
    db.exec(CREATE_WORKFLOW_CHECKPOINTS_TABLE);

    for (const sql of V10_NEW_SCHEMA_SQL) {
      db.exec(sql);
    }

    ensureColumn(db, "workflow_checkpoints", "state_json", "TEXT");
    ensureColumn(db, "workflow_checkpoints", "lease_epoch", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(db, "workflow_runs", "fork_from_step_id", "TEXT");
    ensureColumn(db, "workflow_step_runs", "node_config_hash", "TEXT");
    ensureColumn(db, "workflow_step_runs", "reused_from_run_id", "TEXT");
    ensureColumn(db, "workflow_step_runs", "latency_ms", "INTEGER");
    ensureColumn(db, "workflow_step_runs", "cost_usd", "REAL NOT NULL DEFAULT 0");

    db.prepare(
      "INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (?, ?);",
    ).run(SCHEMA_VERSION, Date.now());

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
}

/**
 * 执行数据库迁移（幂等）
 */
export function migrateDatabase(): void {
  const db = getDb();

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  const row = db
    .prepare("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1;")
    .get() as { version: number } | undefined;

  const currentVersion = row?.version ?? 0;

  if (currentVersion >= SCHEMA_VERSION) {
    return;
  }

  try {
    if (currentVersion === 0) {
      // 全新数据库：直接按最新 v10 建库
      db.exec("BEGIN IMMEDIATE;");
      try {
        for (const sql of ALL_SCHEMA_SQL) {
          db.exec(sql);
        }
        db.prepare(
          "INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (?, ?);",
        ).run(SCHEMA_VERSION, Date.now());
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
      return;
    }

    if (currentVersion < 8) {
      applyLegacyMigrationsThroughV8(db, currentVersion);
    }

    if (currentVersion < 9) {
      applyV9Migration(db);
    }

    if (currentVersion < 10) {
      applyV10Migration(db);
    }
  } catch (err) {
    throw new Error(
      `[db] migrateDatabase 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 查询当前已应用的 schema 版本（调试用）
 */
export function getSchemaVersion(): number {
  const db = getDb();
  const row = db
    .prepare("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1;")
    .get() as { version: number } | undefined;
  return row?.version ?? 0;
}
