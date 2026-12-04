// 数据库 Schema · 建表 SQL 定义
// 所有表均使用 CREATE TABLE IF NOT EXISTS，保证幂等可重复执行
// 字段类型对齐 src/shared/types/index.ts 的类型定义

/**
 * schema_version 表：记录已执行的迁移版本
 * 每次启动时 migrate 会比对 SCHEMA_VERSION 常量
 * 若低于当前版本，则执行增量迁移或重建语句
 */
export const SCHEMA_VERSION = 10;

export const CREATE_SCHEMA_VERSION_TABLE = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
`;

/**
 * 任务舱表
 * 对应类型：TaskFolder
 */
export const CREATE_FOLDERS_TABLE = `
CREATE TABLE IF NOT EXISTS folders (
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
`;

/**
 * 待办表（支持父子嵌套）
 * 对应类型：Todo（subtasks 字段在数据库中通过 parent_id 自关联表达）
 */
export const CREATE_TODOS_TABLE = `
CREATE TABLE IF NOT EXISTS todos (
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
CREATE INDEX IF NOT EXISTS idx_todos_folder ON todos(folder_id);
CREATE INDEX IF NOT EXISTS idx_todos_parent ON todos(parent_id);
`;

/**
 * 材料引用表（默认引用原路径，归档后复制到仓库目录）
 * 对应类型：Material
 */
export const CREATE_MATERIALS_TABLE = `
CREATE TABLE IF NOT EXISTS materials (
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
CREATE INDEX IF NOT EXISTS idx_materials_folder ON materials(folder_id);
`;

/**
 * 时间线表
 * 对应类型：TimelineEntry
 */
export const CREATE_TIMELINE_TABLE = `
CREATE TABLE IF NOT EXISTS timeline (
  id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  actor TEXT CHECK(actor IN ('human','agent','system')),
  action TEXT,
  meta TEXT,
  timestamp INTEGER,
  FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_timeline_folder ON timeline(folder_id);
`;

/**
 * Agent 配置表（每个任务舱一条）
 * 对应类型：AgentConfig（permissions 字段 JSON 序列化存储）
 */
export const CREATE_AGENT_CONFIGS_TABLE = `
CREATE TABLE IF NOT EXISTS agent_configs (
  folder_id TEXT PRIMARY KEY,
  enabled INTEGER DEFAULT 0,
  strategy TEXT,
  permissions TEXT,
  workflow_id TEXT,
  last_action INTEGER,
  FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE
);
`;

/**
 * 接口适配器表
 * 对应类型：IntegrationAdapter（config 字段 JSON 序列化存储）
 */
export const CREATE_INTEGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  type TEXT,
  name TEXT,
  description TEXT,
  status TEXT,
  last_sync INTEGER,
  events_today INTEGER DEFAULT 0,
  config TEXT
);
`;

/**
 * 工作流规则表
 * 对应类型：WorkflowRule（trigger/conditions/actions 字段 JSON 序列化存储）
 */
export const CREATE_WORKFLOWS_TABLE = `
CREATE TABLE IF NOT EXISTS workflows (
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
`;

/** 每次保存保留一份不可变图快照，供 Copilot 修改预览和人工回退。 */
export const CREATE_WORKFLOW_VERSIONS_TABLE = `
CREATE TABLE IF NOT EXISTS workflow_versions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  graph TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(workflow_id, version),
  FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workflow_versions_workflow ON workflow_versions(workflow_id, version DESC);
`;

export const CREATE_WORKFLOW_RUNS_TABLE = `
CREATE TABLE IF NOT EXISTS workflow_runs (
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
  fork_from_step_id TEXT,
  FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE,
  FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs(workflow_id, started_at DESC);
`;

/** 节点级持久化状态。output_json 只保存小型 JSON，大结果使用 output_ref。 */
export const CREATE_WORKFLOW_STEP_RUNS_TABLE = `
CREATE TABLE IF NOT EXISTS workflow_step_runs (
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
  node_config_hash TEXT,
  reused_from_run_id TEXT,
  latency_ms INTEGER,
  cost_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY(run_id, step_id),
  FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workflow_step_runs_status ON workflow_step_runs(run_id, status);
`;

/** 稳定业务边界上的 Checkpoint；租约避免多个进程同时恢复同一个 Run。 */
export const CREATE_WORKFLOW_CHECKPOINTS_TABLE = `
CREATE TABLE IF NOT EXISTS workflow_checkpoints (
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
  state_json TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE,
  FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workflow_checkpoints_recoverable ON workflow_checkpoints(status, lease_expires_at);
`;

/**
 * Agent Run 队列（Schema v9）。
 * queued → running ⇄ waiting_approval → succeeded | failed | cancelled | interrupted
 * 注意：不在此处创建引用 v9 新增列的索引，避免旧 v8 库在 12-Step 重建前报错。
 */
export const CREATE_AGENT_RUNS_TABLE = `
CREATE TABLE IF NOT EXISTS agent_runs (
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
CREATE INDEX IF NOT EXISTS idx_agent_runs_status_queued ON agent_runs(status, queued_at);
CREATE INDEX IF NOT EXISTS idx_agent_runs_folder ON agent_runs(folder_id, queued_at DESC);
`;

/** 必须在 agent_runs 处于 v9 结构之后执行的扩展索引。 */
export const CREATE_AGENT_RUNS_V9_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_agent_runs_status_queued ON agent_runs(status, queued_at);
CREATE INDEX IF NOT EXISTS idx_agent_runs_folder ON agent_runs(folder_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_parent ON agent_runs(parent_run_id);
`;

/**
 * 资源租约在后续 Worker 并行化时用于保护任务舱、文件与本地工作目录。
 * 先落库确保锁语义不依赖某个 JavaScript 进程仍存活。
 */
export const CREATE_AGENT_RESOURCE_LOCKS_TABLE = `
CREATE TABLE IF NOT EXISTS agent_resource_locks (
  lock_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agent_resource_locks_expires ON agent_resource_locks(expires_at);
`;

/**
 * 同步日志表（接口拉取/推送记录）
 */
export const CREATE_SYNC_LOG_TABLE = `
CREATE TABLE IF NOT EXISTS sync_log (
  id TEXT PRIMARY KEY,
  integration_id TEXT,
  direction TEXT,
  type TEXT,
  message TEXT,
  payload TEXT,
  timestamp INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sync_log_int ON sync_log(integration_id);
`;

/**
 * Agent 步骤级持久化表（Schema v9）
 * 对应类型：AgentRunStepRecord
 */
export const CREATE_AGENT_RUN_STEPS_TABLE = `
CREATE TABLE IF NOT EXISTS agent_run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  sub_index INTEGER NOT NULL DEFAULT 0,
  step_type TEXT NOT NULL CHECK(step_type IN ('llm_turn','tool_call','approval_gate','checkpoint')),
  status TEXT NOT NULL CHECK(status IN ('pending','running','waiting_approval','succeeded','failed','skipped','rejected')),
  model_profile_id TEXT,
  model TEXT,
  tool_call_id TEXT,
  tool_name TEXT,
  args_json TEXT,
  args_hash TEXT,
  idempotency_key TEXT,
  risk_tier TEXT CHECK(risk_tier IN ('T0','T1','T2','T3')),
  output_json TEXT,
  output_ref TEXT,
  error TEXT,
  ttft_ms INTEGER,
  latency_ms INTEGER,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  reused_from_run_id TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE(run_id, step_index, sub_index),
  FOREIGN KEY(run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agent_run_steps_run ON agent_run_steps(run_id, step_index, sub_index);
`;

/**
 * HITL 人工审批请求表（Schema v9，含 Patch A BUDGET_EXCEEDED）
 * 对应类型：ApprovalRequestRecord
 */
export const CREATE_APPROVAL_REQUESTS_TABLE = `
CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK(source_type IN ('agent_run','workflow_run')),
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  iteration INTEGER NOT NULL DEFAULT 0,
  risk_tier TEXT NOT NULL CHECK(risk_tier IN ('T2','T3')),
  reason_code TEXT NOT NULL CHECK(reason_code IN ('PRE_EXEC_SIDE_EFFECT','UNCERTAIN_SIDE_EFFECT_ON_CRASH','EXPLICIT_GATE','BUDGET_EXCEEDED')),
  tool_name TEXT NOT NULL,
  proposed_args_json TEXT NOT NULL,
  approved_args_json TEXT,
  args_hash TEXT NOT NULL,
  preview_text TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  state_etag TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','marked_completed','expired')),
  decision_note TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_approvals_pending ON approval_requests(status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_active_step ON approval_requests(source_type, run_id, step_id, iteration) WHERE status = 'pending';
`;

/**
 * MCP Server 配置与工具缓存表（Schema v9）
 * 对应类型：McpServerRecord
 */
export const CREATE_MCP_SERVERS_TABLE = `
CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  transport TEXT NOT NULL CHECK(transport IN ('stdio','streamable_http')),
  command TEXT,
  args_json TEXT,
  env_allowlist_json TEXT,
  cwd TEXT,
  url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  trust_level TEXT NOT NULL DEFAULT 'untrusted' CHECK(trust_level IN ('untrusted','trusted')),
  status TEXT NOT NULL DEFAULT 'disconnected',
  last_error TEXT,
  tool_cache_json TEXT,
  schema_hash TEXT,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;

/**
 * 材料索引状态表（Schema v9）
 * 对应类型：MaterialIndexStateRecord
 */
export const CREATE_MATERIAL_INDEX_STATE_TABLE = `
CREATE TABLE IF NOT EXISTS material_index_state (
  material_id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  content_hash TEXT,
  mtime_ms INTEGER,
  byte_size INTEGER,
  parser_version INTEGER NOT NULL DEFAULT 1,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('pending','indexing','ready','stale','missing','failed')),
  error TEXT,
  last_indexed_at INTEGER,
  FOREIGN KEY(material_id) REFERENCES materials(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_material_index_folder ON material_index_state(folder_id, status);
`;

/**
 * 上下文切片表（Schema v9）
 * 对应类型：ContextChunkRecord
 */
export const CREATE_CONTEXT_CHUNKS_TABLE = `
CREATE TABLE IF NOT EXISTS context_chunks (
  id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  material_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  chunk_hash TEXT NOT NULL,
  heading_path TEXT DEFAULT '',
  line_start INTEGER,
  line_end INTEGER,
  token_count INTEGER NOT NULL,
  text TEXT NOT NULL,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(material_id) REFERENCES materials(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chunks_folder_mat ON context_chunks(folder_id, material_id);
CREATE INDEX IF NOT EXISTS idx_chunks_material ON context_chunks(material_id, chunk_index);
`;

/**
 * 双外部内容 FTS5 虚表（trigram + unicode61）与严格同步触发器（Patch B）
 * 保障 materials ON DELETE CASCADE → context_chunks → FTS5 零残留、零损坏
 */
export const CREATE_CONTEXT_CHUNKS_FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS context_chunks_fts_trigram USING fts5(
  text,
  heading_path,
  content='context_chunks',
  content_rowid='rowid',
  tokenize='trigram'
);
CREATE VIRTUAL TABLE IF NOT EXISTS context_chunks_fts_uni USING fts5(
  text,
  heading_path,
  content='context_chunks',
  content_rowid='rowid',
  tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS trg_context_chunks_ai AFTER INSERT ON context_chunks BEGIN
  INSERT INTO context_chunks_fts_trigram(rowid, text, heading_path)
  VALUES (new.rowid, new.text, COALESCE(new.heading_path, ''));
  INSERT INTO context_chunks_fts_uni(rowid, text, heading_path)
  VALUES (new.rowid, new.text, COALESCE(new.heading_path, ''));
END;
CREATE TRIGGER IF NOT EXISTS trg_context_chunks_ad AFTER DELETE ON context_chunks BEGIN
  INSERT INTO context_chunks_fts_trigram(context_chunks_fts_trigram, rowid, text, heading_path)
  VALUES ('delete', old.rowid, old.text, COALESCE(old.heading_path, ''));
  INSERT INTO context_chunks_fts_uni(context_chunks_fts_uni, rowid, text, heading_path)
  VALUES ('delete', old.rowid, old.text, COALESCE(old.heading_path, ''));
END;
CREATE TRIGGER IF NOT EXISTS trg_context_chunks_au AFTER UPDATE ON context_chunks BEGIN
  INSERT INTO context_chunks_fts_trigram(context_chunks_fts_trigram, rowid, text, heading_path)
  VALUES ('delete', old.rowid, old.text, COALESCE(old.heading_path, ''));
  INSERT INTO context_chunks_fts_trigram(rowid, text, heading_path)
  VALUES (new.rowid, new.text, COALESCE(new.heading_path, ''));
  INSERT INTO context_chunks_fts_uni(context_chunks_fts_uni, rowid, text, heading_path)
  VALUES ('delete', old.rowid, old.text, COALESCE(old.heading_path, ''));
  INSERT INTO context_chunks_fts_uni(rowid, text, heading_path)
  VALUES (new.rowid, new.text, COALESCE(new.heading_path, ''));
END;
`;

/**
 * 切片向量表（Schema v9，纯 Float32Array BLOB，零原生依赖）
 */
export const CREATE_CHUNK_EMBEDDINGS_TABLE = `
CREATE TABLE IF NOT EXISTS chunk_embeddings (
  chunk_id TEXT NOT NULL,
  embedding_model_id TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,
  norm REAL NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(chunk_id, embedding_model_id),
  FOREIGN KEY(chunk_id) REFERENCES context_chunks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_model ON chunk_embeddings(embedding_model_id);
`;

/** v1..v8 基础表 DDL（不含 v9 扩展表与 v9 新增列索引） */
export const BASE_SCHEMA_SQL: string[] = [
  CREATE_SCHEMA_VERSION_TABLE,
  CREATE_FOLDERS_TABLE,
  CREATE_TODOS_TABLE,
  CREATE_MATERIALS_TABLE,
  CREATE_TIMELINE_TABLE,
  CREATE_AGENT_CONFIGS_TABLE,
  CREATE_INTEGRATIONS_TABLE,
  CREATE_WORKFLOWS_TABLE,
  CREATE_WORKFLOW_VERSIONS_TABLE,
  CREATE_WORKFLOW_RUNS_TABLE,
  CREATE_WORKFLOW_STEP_RUNS_TABLE,
  CREATE_WORKFLOW_CHECKPOINTS_TABLE,
  CREATE_AGENT_RUNS_TABLE,
  CREATE_AGENT_RESOURCE_LOCKS_TABLE,
  CREATE_SYNC_LOG_TABLE,
];

/**
 * LLM 调用用量与费用账本表（Schema v10）
 * 对应类型：LlmUsageLedgerRecord
 */
export const CREATE_LLM_USAGE_LEDGER_TABLE = `
CREATE TABLE IF NOT EXISTS llm_usage_ledger (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  run_kind TEXT NOT NULL CHECK(run_kind IN ('agent','workflow','copilot','eval','embedding')),
  step_id TEXT,
  folder_id TEXT,
  model_profile_id TEXT NOT NULL,
  model_resolved TEXT NOT NULL,
  fallback_from_profile_id TEXT,
  ttft_ms INTEGER,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('ok','error','timeout','budget_blocked','circuit_open')),
  error_code TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_day ON llm_usage_ledger(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_run ON llm_usage_ledger(run_id, created_at);
`;

/** Schema v9 新增的独立表、虚表与触发器 */
export const V9_NEW_SCHEMA_SQL: string[] = [
  CREATE_AGENT_RUN_STEPS_TABLE,
  CREATE_APPROVAL_REQUESTS_TABLE,
  CREATE_MCP_SERVERS_TABLE,
  CREATE_MATERIAL_INDEX_STATE_TABLE,
  CREATE_CONTEXT_CHUNKS_TABLE,
  CREATE_CONTEXT_CHUNKS_FTS_SQL,
  CREATE_CHUNK_EMBEDDINGS_TABLE,
];

/** Schema v10 新增的独立表与索引 */
export const V10_NEW_SCHEMA_SQL: string[] = [
  CREATE_LLM_USAGE_LEDGER_TABLE,
];

/**
 * 所有建表语句的有序列表（用于全新数据库一次性建库）
 */
export const ALL_SCHEMA_SQL: string[] = [
  ...BASE_SCHEMA_SQL,
  CREATE_AGENT_RUNS_V9_INDEXES,
  ...V9_NEW_SCHEMA_SQL,
  ...V10_NEW_SCHEMA_SQL,
];
