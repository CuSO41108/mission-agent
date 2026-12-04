import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeDatabase, initDatabase } from "../src/core/db/client";
import { getSchemaVersion, migrateDatabase } from "../src/core/db/migrate";
import { SCHEMA_VERSION } from "../src/core/db/schema";
import {
  WorkflowCheckpointRepository,
  WorkflowRepository,
  WorkflowRunRepository,
  WorkflowStepRunRepository,
} from "../src/core/repositories/workflowRepository";
import { DEFAULT_BUDGET_POLICY, loadConfig, mergeConfig } from "../src/core/config";
import type { WorkflowGraph, WorkflowRule } from "../src/shared/types";

function createTempDir(prefix: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, "mission.db") };
}

function getColumnNames(db: ReturnType<typeof initDatabase>, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table});`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

test("Schema v10: 全新数据库正确建表、创建用量账本索引并支持 Graph v2 与 Fork 字段", () => {
  const { dir, dbPath } = createTempDir("mc-v10-fresh-");
  try {
    const db = initDatabase({ dbPath });
    migrateDatabase();

    assert.equal(SCHEMA_VERSION, 10);
    assert.equal(getSchemaVersion(), 10);

    // 验证 llm_usage_ledger 表与两个索引
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table';")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );
    assert.equal(tables.has("llm_usage_ledger"), true);

    const indexes = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index';")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );
    assert.equal(indexes.has("idx_usage_ledger_day"), true);
    assert.equal(indexes.has("idx_usage_ledger_run"), true);

    // 验证工作流三张表的新增列
    const cpCols = getColumnNames(db, "workflow_checkpoints");
    assert.equal(cpCols.has("state_json"), true);
    assert.equal(cpCols.has("lease_epoch"), true);

    const runCols = getColumnNames(db, "workflow_runs");
    assert.equal(runCols.has("fork_from_step_id"), true);

    const stepCols = getColumnNames(db, "workflow_step_runs");
    assert.equal(stepCols.has("node_config_hash"), true);
    assert.equal(stepCols.has("reused_from_run_id"), true);
    assert.equal(stepCols.has("latency_ms"), true);
    assert.equal(stepCols.has("cost_usd"), true);

    // 验证 llm_usage_ledger CHECK 约束
    const now = Date.now();
    db.prepare(`
      INSERT INTO llm_usage_ledger (
        id, run_id, run_kind, step_id, folder_id, model_profile_id, model_resolved,
        fallback_from_profile_id, ttft_ms, latency_ms, prompt_tokens, completion_tokens,
        cached_tokens, cost_usd, status, error_code, created_at
      ) VALUES (
        'u-1', 'run-1', 'workflow', 'step-1', NULL, 'deepseek-default', 'deepseek-chat',
        NULL, 180, 950, 1200, 400, 200, 0.00076, 'ok', NULL, ?
      );
    `).run(now);

    assert.throws(() => {
      db.prepare(`
        INSERT INTO llm_usage_ledger (id, run_kind, model_profile_id, model_resolved, status, created_at)
        VALUES ('u-bad-kind', 'invalid_kind', 'p1', 'm1', 'ok', ?);
      `).run(now);
    });

    assert.throws(() => {
      db.prepare(`
        INSERT INTO llm_usage_ledger (id, run_kind, model_profile_id, model_resolved, status, created_at)
        VALUES ('u-bad-status', 'agent', 'p1', 'm1', 'invalid_status', ?);
      `).run(now);
    });

    // 验证 Graph Schema v2 (router/join/approval_gate/mcp_tool) 与 Fork 字段读写
    const graphV2: WorkflowGraph = {
      schemaVersion: 2,
      nodes: [
        { id: "trigger", type: "trigger", label: "手动触发", x: 0, y: 0, config: {} },
        {
          id: "r1",
          type: "router",
          label: "优先级路由",
          x: 200,
          y: 0,
          config: {
            router: {
              mode: "expression",
              rules: [{ port: "true", field: "priority", op: "eq", value: "high" }],
              defaultPort: "false",
            },
          },
        },
        {
          id: "g1",
          type: "approval_gate",
          label: "审批门",
          x: 400,
          y: -80,
          config: { approvalGate: { title: "确认外部调用", riskTier: "T2" } },
        },
        {
          id: "m1",
          type: "mcp_tool",
          label: "MCP 工具",
          x: 400,
          y: 80,
          config: { mcpTool: { serverId: "srv-1", toolName: "get_issue", argsTemplate: { id: 1 } } },
        },
        {
          id: "j1",
          type: "join",
          label: "汇合",
          x: 600,
          y: 0,
          config: { join: { mode: "any", onBranchError: "collect_partial" } },
        },
      ],
      edges: [
        { id: "e1", sourceNodeId: "trigger", sourcePort: "output", targetNodeId: "r1", targetPort: "input", kind: "data" },
        { id: "e2", sourceNodeId: "r1", sourcePort: "true", targetNodeId: "g1", targetPort: "input", label: "高优", kind: "data" },
        { id: "e3", sourceNodeId: "r1", sourcePort: "false", targetNodeId: "m1", targetPort: "input", label: "常规", kind: "data" },
        { id: "e4", sourceNodeId: "g1", sourcePort: "output", targetNodeId: "j1", targetPort: "branch_a", kind: "data" },
        { id: "e5", sourceNodeId: "m1", sourcePort: "output", targetNodeId: "j1", targetPort: "branch_b", kind: "data" },
      ],
    };

    const wf: WorkflowRule = {
      id: "wf-v2-1",
      name: "DAG v2 Test",
      enabled: true,
      trigger: { type: "manual", label: "手动触发" },
      conditions: [],
      actions: [],
      layout: [],
      graph: graphV2,
      version: 1,
      runs: 0,
      lastRun: null,
      lastStatus: null,
      lastError: null,
    };
    WorkflowRepository.insert(wf);
    const loadedWf = WorkflowRepository.findById("wf-v2-1");
    assert.equal(loadedWf?.graph.schemaVersion, 2);
    assert.equal(loadedWf?.graph.nodes.length, 5);
    assert.equal(loadedWf?.graph.edges[1]?.sourcePort, "true");

    WorkflowRunRepository.insert({
      id: "wfr-fork-1",
      workflowId: "wf-v2-1",
      status: "running",
      triggerType: "manual",
      folderId: null,
      message: "Forked from r1",
      startedAt: now,
      finishedAt: now,
      planVersion: 1,
      resumedFromRunId: "wfr-origin",
      forkFromStepId: "r1",
    });
    const loadedRun = WorkflowRunRepository.findById("wfr-fork-1");
    assert.equal(loadedRun?.forkFromStepId, "r1");

    // 幂等重复迁移
    migrateDatabase();
    assert.equal(getSchemaVersion(), 10);
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Schema v10: 旧 v9 数据库安全升级至 v10，保留工作流历史数据且列扩展完全幂等", () => {
  const { dir, dbPath } = createTempDir("mc-v9-to-v10-");
  try {
    const db = initDatabase({ dbPath });
    const now = Date.now();

    // 手动构建真实的 Schema v9 工作流子集表（不含 v10 新增列与 llm_usage_ledger）
    db.exec(`
      CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      );
      INSERT INTO schema_version (version, applied_at) VALUES (9, ${now});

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

      CREATE TABLE workflows (
        id TEXT PRIMARY KEY,
        name TEXT,
        enabled INTEGER DEFAULT 1,
        trigger TEXT,
        conditions TEXT,
        actions TEXT,
        layout TEXT,
        graph TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        runs INTEGER DEFAULT 0,
        last_run INTEGER,
        last_status TEXT,
        last_error TEXT
      );

      CREATE TABLE workflow_runs (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        status TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        folder_id TEXT,
        message TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL,
        plan_version INTEGER NOT NULL DEFAULT 1,
        resumed_from_run_id TEXT,
        FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE,
        FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE SET NULL
      );

      CREATE TABLE workflow_step_runs (
        run_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed','skipped','needs_review')),
        idempotency_key TEXT NOT NULL,
        input_hash TEXT,
        output_json TEXT,
        output_ref TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        finished_at INTEGER,
        PRIMARY KEY(run_id, step_id),
        FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
      );

      CREATE TABLE workflow_checkpoints (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        plan_version INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        context_json TEXT NOT NULL,
        next_step_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('running','paused','failed','completed','needs_review')),
        lease_owner TEXT,
        lease_expires_at INTEGER,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE,
        FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
      );
    `);

    db.prepare(`
      INSERT INTO workflows (id, name, enabled, trigger, conditions, actions, layout, version)
      VALUES ('wf-legacy', 'Legacy Flow', 1, '{"type":"manual","label":"手动"}', '[]', '[]', '[]', 1);
    `).run();
    db.prepare(`
      INSERT INTO workflow_runs (id, workflow_id, status, trigger_type, message, started_at, finished_at, plan_version)
      VALUES ('run-v9-1', 'wf-legacy', 'success', 'manual', 'v9 ok', ?, ?, 1);
    `).run(now - 1000, now);
    db.prepare(`
      INSERT INTO workflow_step_runs (run_id, step_id, status, idempotency_key, attempts, started_at, finished_at)
      VALUES ('run-v9-1', 'step-a', 'succeeded', 'run-v9-1:step-a', 1, ?, ?);
    `).run(now - 900, now - 100);
    db.prepare(`
      INSERT INTO workflow_checkpoints (run_id, workflow_id, plan_version, event_json, context_json, next_step_id, status, updated_at)
      VALUES ('run-v9-1', 'wf-legacy', 1, '{}', '{"version":1,"data":{}}', NULL, 'completed', ?);
    `).run(now);

    // 确认升级前没有 v10 列
    assert.equal(getColumnNames(db, "workflow_runs").has("fork_from_step_id"), false);
    assert.equal(getColumnNames(db, "workflow_checkpoints").has("state_json"), false);
    assert.equal(getColumnNames(db, "workflow_step_runs").has("node_config_hash"), false);

    // 执行 v9 -> v10 升级
    migrateDatabase();

    assert.equal(getSchemaVersion(), 10);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check;").all(), []);

    // 验证旧行数据完整保留且新列有安全默认值
    const run = WorkflowRunRepository.findById("run-v9-1");
    assert.ok(run);
    assert.equal(run.message, "v9 ok");
    assert.equal(run.forkFromStepId, null);

    const step = WorkflowStepRunRepository.find("run-v9-1", "step-a");
    assert.ok(step);
    assert.equal(step.status, "succeeded");
    assert.equal(step.nodeConfigHash, null);
    assert.equal(step.reusedFromRunId, null);
    assert.equal(step.latencyMs, null);
    assert.equal(step.costUsd, 0);

    const cp = WorkflowCheckpointRepository.find("run-v9-1");
    assert.ok(cp);
    assert.equal(cp.status, "completed");
    assert.equal(cp.stateJson, null);
    assert.equal(cp.leaseEpoch, 0);

    // 验证 llm_usage_ledger 可正常写入
    db.prepare(`
      INSERT INTO llm_usage_ledger (id, run_id, run_kind, model_profile_id, model_resolved, latency_ms, prompt_tokens, completion_tokens, cost_usd, status, created_at)
      VALUES ('usage-1', 'run-v9-1', 'workflow', 'deepseek-default', 'deepseek-chat', 420, 500, 120, 0.00027, 'ok', ?);
    `).run(now);
    const ledgerRow = db
      .prepare("SELECT id, status, cost_usd FROM llm_usage_ledger WHERE id = 'usage-1';")
      .get() as { id: string; status: string; cost_usd: number } | undefined;
    assert.equal(ledgerRow?.status, "ok");

    // 幂等再执行一次 migrateDatabase
    migrateDatabase();
    assert.equal(getSchemaVersion(), 10);
  } finally {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Config Phase 2: 旧版 config.yaml 无 budget 及新 ModelProfile 字段时兼容加载并补齐默认值", () => {
  const { dir } = createTempDir("mc-config-p2-");
  try {
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      [
        "deepseek:",
        "  apiKey: ''",
        "  baseUrl: https://api.deepseek.com",
        "  model: deepseek-chat",
        "models:",
        "  defaultPlannerProfileId: deepseek-default",
        "  profiles:",
        "    - id: deepseek-default",
        "      name: DeepSeek Legacy",
        "      provider: deepseek",
        "      apiKey: ''",
        "      baseUrl: https://api.deepseek.com",
        "      model: deepseek-chat",
        "      capabilities:",
        "        - text",
        "agent:",
        "  heartbeatIntervalMin: 30",
        "  enabled: true",
        "  maxConcurrentRuns: 2",
      ].join("\n"),
      "utf-8",
    );

    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.models.profiles[0]?.name, "DeepSeek Legacy");
    assert.deepEqual(loaded.budget, DEFAULT_BUDGET_POLICY);

    const merged = mergeConfig(loaded, {
      budget: {
        ...DEFAULT_BUDGET_POLICY,
        dailyUsdCap: 12.5,
        onExceed: "pause_hitl",
      },
    });
    assert.equal(merged.budget?.dailyUsdCap, 12.5);
    assert.equal(merged.budget?.onExceed, "pause_hitl");
    assert.equal(merged.budget?.perRunTokenCap, DEFAULT_BUDGET_POLICY.perRunTokenCap);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
