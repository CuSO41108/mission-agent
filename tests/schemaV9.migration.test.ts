import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeDatabase, getDb, initDatabase } from "../src/core/db/client";
import { getSchemaVersion, migrateDatabase } from "../src/core/db/migrate";
import { SCHEMA_VERSION } from "../src/core/db/schema";
import { AgentRunRepository } from "../src/core/repositories/agentRunRepository";
import { createFolder, addMaterial } from "../src/core/services/mutationService";
import { createWorkflowModelRuntime } from "../src/core/workflow/modelNodeRuntime";

function createTempDbPath(prefix: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, "mission.db") };
}

test("Schema v9: 全新数据库正确建表、开启 PRAGMA 硬化并支持所有 v9 约束与幂等迁移", () => {
  const { dir, dbPath } = createTempDbPath("mc-v9-fresh-");
  try {
    const db = initDatabase({ dbPath });
    migrateDatabase();

    assert.equal(getSchemaVersion(), SCHEMA_VERSION);
    assert.ok(SCHEMA_VERSION >= 9);

    const busyTimeout = db.prepare("PRAGMA busy_timeout;").get() as { timeout: number };
    const synchronous = db.prepare("PRAGMA synchronous;").get() as { synchronous: number };
    const foreignKeys = db.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
    const journalMode = db.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };

    assert.equal(busyTimeout.timeout, 5000);
    assert.equal(synchronous.synchronous, 1); // NORMAL
    assert.equal(foreignKeys.foreign_keys, 1);
    assert.equal(journalMode.journal_mode.toLowerCase(), "wal");

    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view');")
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    for (const expected of [
      "agent_runs",
      "agent_run_steps",
      "approval_requests",
      "mcp_servers",
      "material_index_state",
      "context_chunks",
      "context_chunks_fts_trigram",
      "context_chunks_fts_uni",
      "chunk_embeddings",
    ]) {
      assert.equal(tables.has(expected), true, `Missing expected table: ${expected}`);
    }

    const folder = createFolder({
      name: "v9 Fresh Test",
      category: "test",
      priority: "high",
      deadline: null,
      agentEnabled: true,
    });
    const { run } = AgentRunRepository.enqueue({
      folderId: folder.id,
      source: "manual",
      model: "deepseek-chat",
    });
    assert.equal(run.leaseEpoch, 0);
    assert.equal(run.checkpointStepIndex, 0);
    assert.equal(run.totalPromptTokens, 0);
    assert.equal(run.totalCompletionTokens, 0);
    assert.equal(run.estimatedCostUsd, 0);
    assert.equal(run.parentRunId, null);

    // 验证新 status 枚举值与 BUDGET_EXCEEDED reason_code
    db.prepare("UPDATE agent_runs SET status = 'waiting_approval' WHERE id = ?;").run(run.id);
    assert.equal(AgentRunRepository.getById(run.id)?.status, "waiting_approval");

    db.prepare(`
      INSERT INTO approval_requests (
        id, source_type, run_id, step_id, iteration, risk_tier, reason_code,
        tool_name, proposed_args_json, args_hash, preview_text, idempotency_key,
        status, created_at
      ) VALUES (?, 'agent_run', ?, 'step-1', 0, 'T2', 'BUDGET_EXCEEDED',
        'builtin:feishu', '{}', 'hash1', 'Budget cap reached', 'idem-1', 'pending', ?)
    `).run("apr-1", run.id, Date.now());

    // 同一 (source_type, run_id, step_id, iteration) 不能重复插入 pending 审批单
    assert.throws(() => {
      db.prepare(`
        INSERT INTO approval_requests (
          id, source_type, run_id, step_id, iteration, risk_tier, reason_code,
          tool_name, proposed_args_json, args_hash, preview_text, idempotency_key,
          status, created_at
        ) VALUES (?, 'agent_run', ?, 'step-1', 0, 'T2', 'PRE_EXEC_SIDE_EFFECT',
          'builtin:feishu', '{}', 'hash1', 'Duplicate pending', 'idem-1', 'pending', ?)
      `).run("apr-2", run.id, Date.now());
    });

    // 验证 mcp_servers 约束
    const now = Date.now();
    db.prepare(`
      INSERT INTO mcp_servers (id, name, slug, transport, command, enabled, trust_level, status, updated_at, created_at)
      VALUES ('mcp-1', 'GitHub MCP', 'github', 'stdio', 'npx', 1, 'untrusted', 'disconnected', ?, ?)
    `).run(now, now);
    assert.throws(() => {
      db.prepare(`
        INSERT INTO mcp_servers (id, name, slug, transport, command, enabled, trust_level, status, updated_at, created_at)
        VALUES ('mcp-2', 'Dup Slug', 'github', 'stdio', 'npx', 1, 'trusted', 'disconnected', ?, ?)
      `).run(now, now);
    });

    // 重复调用 migrateDatabase 应保持幂等
    migrateDatabase();
    assert.equal(getSchemaVersion(), SCHEMA_VERSION);
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Schema v9: 旧 v8 数据库执行 12-Step Table Rebuild 完整保留 agent_runs 数据并通过 PRAGMA foreign_key_check", () => {
  const { dir, dbPath } = createTempDbPath("mc-v8-upgrade-");
  try {
    const db = initDatabase({ dbPath });
    const now = Date.now();

    // 手动构建真实的 Schema v8 数据库（含旧 CHECK 约束和现有行数据）
    db.exec(`
      CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      );
      INSERT INTO schema_version (version, applied_at) VALUES (8, ${now});

      CREATE TABLE folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT,
        priority TEXT CHECK(priority IN ('critical','high','medium','low')),
        status TEXT CHECK(status IN ('active','paused','done','archived')),
        deadline INTEGER,
        progress INTEGER DEFAULT 0,
        cover_color TEXT,
        source_integration TEXT,
        created_at INTEGER,
        updated_at INTEGER
      );

      CREATE TABLE todos (
        id TEXT PRIMARY KEY,
        folder_id TEXT NOT NULL,
        parent_id TEXT,
        title TEXT NOT NULL,
        done INTEGER DEFAULT 0,
        due_date INTEGER,
        assignee TEXT CHECK(assignee IN ('human','agent')),
        source TEXT,
        agent_task_type TEXT DEFAULT 'analysis',
        artifact_format TEXT DEFAULT 'markdown',
        workflow_id TEXT,
        sort_order INTEGER DEFAULT 0,
        created_at INTEGER,
        FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE
      );

      CREATE TABLE materials (
        id TEXT PRIMARY KEY,
        folder_id TEXT NOT NULL,
        type TEXT,
        name TEXT,
        content TEXT,
        storage_mode TEXT DEFAULT 'ref',
        original_path TEXT,
        archived_path TEXT,
        source_integration TEXT,
        added_at INTEGER,
        FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE
      );

      CREATE TABLE agent_runs (
        id TEXT PRIMARY KEY,
        folder_id TEXT NOT NULL,
        todo_id TEXT,
        source TEXT NOT NULL CHECK(source IN ('heartbeat','manual','workflow')),
        status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
        lock_key TEXT NOT NULL,
        queued_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        summary TEXT,
        error TEXT,
        error_code TEXT,
        model TEXT,
        retry_of_run_id TEXT,
        FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE,
        FOREIGN KEY(todo_id) REFERENCES todos(id) ON DELETE SET NULL,
        FOREIGN KEY(retry_of_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_agent_runs_status_queued ON agent_runs(status, queued_at);
      CREATE INDEX idx_agent_runs_folder ON agent_runs(folder_id, queued_at DESC);

      CREATE TABLE agent_resource_locks (
        lock_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
      );
    `);

    db.prepare(`
      INSERT INTO folders (id, name, category, priority, status, progress, created_at, updated_at)
      VALUES ('f-v8', 'Legacy Folder', 'dev', 'high', 'active', 0, ?, ?)
    `).run(now, now);
    db.prepare(`
      INSERT INTO todos (id, folder_id, title, done, assignee, created_at)
      VALUES ('t-v8', 'f-v8', 'Legacy Agent Todo', 0, 'agent', ?)
    `).run(now);
    db.prepare(`
      INSERT INTO agent_runs (id, folder_id, todo_id, source, status, lock_key, queued_at, started_at, finished_at, summary, model)
      VALUES ('ar-v8-1', 'f-v8', 't-v8', 'manual', 'failed', 'folder:f-v8', ?, ?, ?, 'First failed run', 'deepseek-chat')
    `).run(now - 2000, now - 1500, now - 1000);
    db.prepare(`
      INSERT INTO agent_runs (id, folder_id, todo_id, source, status, lock_key, queued_at, started_at, model, retry_of_run_id)
      VALUES ('ar-v8-2', 'f-v8', 't-v8', 'manual', 'running', 'folder:f-v8', ?, ?, 'deepseek-chat', 'ar-v8-1')
    `).run(now - 500, now - 400);
    db.prepare(`
      INSERT INTO agent_resource_locks (lock_key, run_id, expires_at, updated_at)
      VALUES ('folder:f-v8', 'ar-v8-2', ?, ?)
    `).run(now + 60_000, now);

    // 确认升级前 v8 CHECK 约束拒绝 waiting_approval
    assert.throws(() => {
      db.prepare("UPDATE agent_runs SET status = 'waiting_approval' WHERE id = 'ar-v8-2';").run();
    });

    // 执行 v8 -> 最新版本升级迁移
    migrateDatabase();

    assert.equal(getSchemaVersion(), SCHEMA_VERSION);
    const fkEnabled = db.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number };
    assert.equal(fkEnabled.foreign_keys, 1);

    const fkCheck = db.prepare("PRAGMA foreign_key_check;").all();
    assert.deepEqual(fkCheck, []);

    // 验证旧行数据与自引用外键完整保留
    const run1 = AgentRunRepository.getById("ar-v8-1");
    const run2 = AgentRunRepository.getById("ar-v8-2");
    assert.ok(run1);
    assert.ok(run2);
    assert.equal(run1.summary, "First failed run");
    assert.equal(run1.leaseEpoch, 0);
    assert.equal(run1.checkpointStepIndex, 0);
    assert.equal(run2.retryOfRunId, "ar-v8-1");
    assert.equal(run2.status, "running");

    // 验证资源锁完整保留
    const lock = db
      .prepare("SELECT lock_key, run_id FROM agent_resource_locks WHERE lock_key = 'folder:f-v8';")
      .get() as { lock_key: string; run_id: string } | undefined;
    assert.equal(lock?.run_id, "ar-v8-2");

    // 验证重建后的表支持 waiting_approval / interrupted / parent_run_id
    db.prepare(`
      UPDATE agent_runs
      SET status = 'waiting_approval', lease_owner = 'worker-1', lease_epoch = 2, checkpoint_step_index = 3
      WHERE id = 'ar-v8-2';
    `).run();
    const updatedRun2 = AgentRunRepository.getById("ar-v8-2");
    assert.equal(updatedRun2?.status, "waiting_approval");
    assert.equal(updatedRun2?.leaseOwner, "worker-1");
    assert.equal(updatedRun2?.leaseEpoch, 2);
    assert.equal(updatedRun2?.checkpointStepIndex, 3);

    // 验证 agent_run_steps 外键级联
    db.prepare(`
      INSERT INTO agent_run_steps (id, run_id, step_index, sub_index, step_type, status, started_at)
      VALUES ('step-1', 'ar-v8-2', 0, 0, 'llm_turn', 'succeeded', ?)
    `).run(now);
    db.prepare("DELETE FROM agent_runs WHERE id = 'ar-v8-2';").run();
    const orphanSteps = db.prepare("SELECT COUNT(*) as c FROM agent_run_steps WHERE run_id = 'ar-v8-2';").get() as { c: number };
    const orphanLocks = db.prepare("SELECT COUNT(*) as c FROM agent_resource_locks WHERE run_id = 'ar-v8-2';").get() as { c: number };
    assert.equal(orphanSteps.c, 0);
    assert.equal(orphanLocks.c, 0);
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Schema v9: 删除 materials 级联清理 context_chunks / embeddings 并通过触发器同步清理双 FTS5 虚表", () => {
  const { dir, dbPath } = createTempDbPath("mc-v9-fts-cascade-");
  try {
    initDatabase({ dbPath });
    migrateDatabase();
    const db = getDb();

    const folder = createFolder({
      name: "Hybrid RAG Cascade Test",
      category: "research",
      priority: "high",
      deadline: null,
    });
    const matA = addMaterial(folder.id, {
      type: "note",
      name: "storage-rfc.md",
      content: "SQLite 存储引擎选型与分布式事务分析",
    });
    const matB = addMaterial(folder.id, {
      type: "note",
      name: "frontend-notes.md",
      content: "React Electron IPC 背压帧合并优化",
    });

    const now = Date.now();
    db.prepare(`
      INSERT INTO material_index_state (material_id, folder_id, content_hash, parser_version, chunk_count, status, last_indexed_at)
      VALUES (?, ?, 'hash-a', 1, 1, 'ready', ?), (?, ?, 'hash-b', 1, 1, 'ready', ?)
    `).run(matA.id, folder.id, now, matB.id, folder.id, now);

    db.prepare(`
      INSERT INTO context_chunks (id, folder_id, material_id, chunk_index, chunk_hash, heading_path, line_start, line_end, token_count, text, created_at)
      VALUES
        ('chk-a1', ?, ?, 0, 'ch-a1', 'Architecture/Storage', 1, 12, 32, '本地存储引擎选型使用 SQLite WAL 与 trigram 索引', ?),
        ('chk-b1', ?, ?, 0, 'ch-b1', 'Frontend/IPC', 1, 10, 28, 'Electron 渲染层使用帧合并处理流式事件', ?)
    `).run(folder.id, matA.id, now, folder.id, matB.id, now);

    const vec = new Float32Array([0.6, 0.8]);
    const vecBytes = new Uint8Array(vec.buffer);
    db.prepare(`
      INSERT INTO chunk_embeddings (chunk_id, embedding_model_id, dims, vector, norm, created_at)
      VALUES ('chk-a1', 'text-embedding-3-small', 2, ?, 1.0, ?),
             ('chk-b1', 'text-embedding-3-small', 2, ?, 1.0, ?)
    `).run(vecBytes, now, vecBytes, now);

    // 1. 验证双 FTS5 均可检索到初始切片
    const triHitsBefore = db
      .prepare("SELECT rowid FROM context_chunks_fts_trigram WHERE context_chunks_fts_trigram MATCH '存储引擎';")
      .all();
    const uniHitsBefore = db
      .prepare("SELECT rowid FROM context_chunks_fts_uni WHERE context_chunks_fts_uni MATCH 'SQLite';")
      .all();
    assert.equal(triHitsBefore.length, 1);
    assert.equal(uniHitsBefore.length, 1);

    // 2. 验证 AFTER UPDATE 触发器正确更新双 FTS5
    db.prepare(`
      UPDATE context_chunks
      SET text = '更新后的持久化队列使用 Postgres 替代方案评估'
      WHERE id = 'chk-a1';
    `).run();
    const oldUniAfterUpdate = db
      .prepare("SELECT rowid FROM context_chunks_fts_uni WHERE context_chunks_fts_uni MATCH 'SQLite';")
      .all();
    const newUniAfterUpdate = db
      .prepare("SELECT rowid FROM context_chunks_fts_uni WHERE context_chunks_fts_uni MATCH 'Postgres';")
      .all();
    const newTriAfterUpdate = db
      .prepare("SELECT rowid FROM context_chunks_fts_trigram WHERE context_chunks_fts_trigram MATCH '持久化队列';")
      .all();
    assert.equal(oldUniAfterUpdate.length, 0);
    assert.equal(newUniAfterUpdate.length, 1);
    assert.equal(newTriAfterUpdate.length, 1);

    // 3. 删除 matA，验证 ON DELETE CASCADE 同时级联清理所有子表与双 FTS5 虚表
    db.prepare("DELETE FROM materials WHERE id = ?;").run(matA.id);

    const remainingChunks = db.prepare("SELECT id FROM context_chunks;").all() as Array<{ id: string }>;
    assert.deepEqual(remainingChunks.map((r) => r.id), ["chk-b1"]);

    const remainingState = db.prepare("SELECT material_id FROM material_index_state;").all() as Array<{ material_id: string }>;
    assert.deepEqual(remainingState.map((r) => r.material_id), [matB.id]);

    const remainingEmbeddings = db.prepare("SELECT chunk_id FROM chunk_embeddings;").all() as Array<{ chunk_id: string }>;
    assert.deepEqual(remainingEmbeddings.map((r) => r.chunk_id), ["chk-b1"]);

    // 被删材料的词在双 FTS5 中必须彻底消失（零幽灵命中）
    assert.equal(
      db.prepare("SELECT rowid FROM context_chunks_fts_trigram WHERE context_chunks_fts_trigram MATCH '持久化队列';").all().length,
      0,
    );
    assert.equal(
      db.prepare("SELECT rowid FROM context_chunks_fts_uni WHERE context_chunks_fts_uni MATCH 'Postgres';").all().length,
      0,
    );

    // 未删材料的词在双 FTS5 中仍可正常命中
    assert.equal(
      db.prepare("SELECT rowid FROM context_chunks_fts_trigram WHERE context_chunks_fts_trigram MATCH '流式事件';").all().length,
      1,
    );
    assert.equal(
      db.prepare("SELECT rowid FROM context_chunks_fts_uni WHERE context_chunks_fts_uni MATCH 'Electron';").all().length,
      1,
    );

    // 运行 SQLite 内置 FTS5 integrity-check，确保外部内容索引结构 100% 一致无损
    db.exec("INSERT INTO context_chunks_fts_trigram(context_chunks_fts_trigram) VALUES('integrity-check');");
    db.exec("INSERT INTO context_chunks_fts_uni(context_chunks_fts_uni) VALUES('integrity-check');");
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkflowModelRuntime: 懒读取 artifactRoot 与 modelConcurrency，配置变更无需重启即可生效", async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "mc-wf-root-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "mc-wf-root-b-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-wf-state-"));
  initDatabase({ dbPath: ":memory:" });
  migrateDatabase();
  try {
    const folder = createFolder({
      name: "Lazy Config Folder",
      category: "test",
      priority: "medium",
      deadline: null,
    });
    let currentRoot = dirA;
    let currentConcurrency = 1;
    const runtime = createWorkflowModelRuntime({
      resolveProfile: () => null,
      modelConcurrency: () => currentConcurrency,
      stateRoot: stateDir,
      artifactRoot: () => currentRoot,
    });

    const node = {
      id: "save-1",
      type: "save_artifact" as const,
      label: "保存报告",
      x: 0,
      y: 0,
      config: { artifactName: "report", artifactFormat: "markdown" as const },
    };

    const first = await runtime.saveArtifact({
      folderId: folder.id,
      node,
      input: { version: 1, data: "first" },
      runId: "run-1",
      stepId: "save-1",
      idempotencyKey: "k1",
    });
    assert.ok(first.outputRef?.startsWith(dirA));

    // 动态切换配置，不重新创建 runtime
    currentRoot = dirB;
    currentConcurrency = 4;

    const second = await runtime.saveArtifact({
      folderId: folder.id,
      node,
      input: { version: 1, data: "second" },
      runId: "run-2",
      stepId: "save-1",
      idempotencyKey: "k2",
    });
    assert.ok(second.outputRef?.startsWith(dirB));
  } finally {
    closeDatabase();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
