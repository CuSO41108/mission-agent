// MCP Server Repository · mcp_servers CRUD 与工具缓存持久化（Schema v9）

import { getDb } from "../db/client";
import type {
  McpServerConfig,
  McpServerRecord,
  McpServerStatus,
  McpToolInfo,
  McpTransport,
  McpTrustLevel,
} from "../../shared/types";
import { parseJson, toBool, type DbRow } from "./base";

type McpServerRow = DbRow & {
  id: string;
  name: string;
  slug: string;
  transport: McpTransport;
  command: string | null;
  args_json: string | null;
  env_allowlist_json: string | null;
  cwd: string | null;
  url: string | null;
  enabled: number;
  trust_level: McpTrustLevel;
  status: McpServerStatus;
  last_error: string | null;
  tool_cache_json: string | null;
  schema_hash: string | null;
  updated_at: number;
  created_at: number;
};

export type UpsertMcpServerInput = McpServerConfig & {
  id?: string;
};

export function mapMcpServer(row: McpServerRow): McpServerRecord {
  const args = parseJson<string[]>(row.args_json, []);
  const envAllowlist = parseJson<string[]>(row.env_allowlist_json, []);
  const tools = parseJson<McpToolInfo[]>(row.tool_cache_json, []);

  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    transport: row.transport,
    command: row.command ? String(row.command) : null,
    args: Array.isArray(args) ? args.map(String) : [],
    envAllowlist: Array.isArray(envAllowlist) ? envAllowlist.map(String) : [],
    cwd: row.cwd ? String(row.cwd) : null,
    url: row.url ? String(row.url) : null,
    enabled: toBool(row.enabled),
    trustLevel: row.trust_level ?? "untrusted",
    status: row.status ?? "disconnected",
    lastError: row.last_error !== null && row.last_error !== undefined ? String(row.last_error) : null,
    tools: Array.isArray(tools) ? tools : [],
    schemaHash: row.schema_hash ? String(row.schema_hash) : null,
    updatedAt: Number(row.updated_at),
    createdAt: Number(row.created_at),
  };
}

export const McpServerRepository = {
  list(): McpServerRecord[] {
    const rows = getDb()
      .prepare("SELECT * FROM mcp_servers ORDER BY created_at ASC, name ASC;")
      .all() as McpServerRow[];
    return rows.map(mapMcpServer);
  },

  listEnabled(): McpServerRecord[] {
    const rows = getDb()
      .prepare(
        "SELECT * FROM mcp_servers WHERE enabled = 1 ORDER BY created_at ASC, name ASC;",
      )
      .all() as McpServerRow[];
    return rows.map(mapMcpServer);
  },

  getById(id: string): McpServerRecord | null {
    const row = getDb()
      .prepare("SELECT * FROM mcp_servers WHERE id = ?;")
      .get(id) as McpServerRow | undefined;
    return row ? mapMcpServer(row) : null;
  },

  getBySlug(slug: string): McpServerRecord | null {
    const row = getDb()
      .prepare("SELECT * FROM mcp_servers WHERE slug = ?;")
      .get(slug) as McpServerRow | undefined;
    return row ? mapMcpServer(row) : null;
  },

  upsert(input: UpsertMcpServerInput): McpServerRecord {
    const db = getDb();
    const now = Date.now();
    const existing = input.id
      ? this.getById(input.id)
      : this.getBySlug(input.slug);

    const id = existing?.id ?? input.id ?? `mcp-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const createdAt = existing?.createdAt ?? now;
    const status: McpServerStatus = !input.enabled
      ? "disabled"
      : existing?.status === "disabled"
        ? "disconnected"
        : existing?.status ?? "disconnected";
    const lastError = !input.enabled ? null : existing?.lastError ?? null;
    const toolCacheJson = existing ? JSON.stringify(existing.tools) : null;
    const schemaHash = existing?.schemaHash ?? null;

    db.prepare(`
      INSERT INTO mcp_servers (
        id, name, slug, transport, command, args_json, env_allowlist_json,
        cwd, url, enabled, trust_level, status, last_error,
        tool_cache_json, schema_hash, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        slug = excluded.slug,
        transport = excluded.transport,
        command = excluded.command,
        args_json = excluded.args_json,
        env_allowlist_json = excluded.env_allowlist_json,
        cwd = excluded.cwd,
        url = excluded.url,
        enabled = excluded.enabled,
        trust_level = excluded.trust_level,
        status = excluded.status,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at;
    `).run(
      id,
      input.name.trim(),
      input.slug.trim(),
      input.transport,
      input.command ?? null,
      JSON.stringify(input.args ?? []),
      JSON.stringify(input.envAllowlist ?? []),
      input.cwd ?? null,
      input.url ?? null,
      input.enabled ? 1 : 0,
      input.trustLevel ?? "untrusted",
      status,
      lastError,
      toolCacheJson,
      schemaHash,
      now,
      createdAt,
    );

    return this.getById(id)!;
  },

  delete(id: string): boolean {
    const result = getDb()
      .prepare("DELETE FROM mcp_servers WHERE id = ?;")
      .run(id);
    return Number(result.changes) === 1;
  },

  updateToolCache(
    id: string,
    tools: McpToolInfo[],
    schemaHash: string | null,
  ): boolean {
    const result = getDb()
      .prepare(`
        UPDATE mcp_servers
        SET tool_cache_json = ?, schema_hash = ?, updated_at = ?
        WHERE id = ?;
      `)
      .run(JSON.stringify(tools), schemaHash, Date.now(), id);
    return Number(result.changes) === 1;
  },

  updateStatus(
    id: string,
    status: McpServerStatus,
    lastError: string | null = null,
  ): boolean {
    const result = getDb()
      .prepare(`
        UPDATE mcp_servers
        SET status = ?, last_error = ?, updated_at = ?
        WHERE id = ?;
      `)
      .run(status, lastError, Date.now(), id);
    return Number(result.changes) === 1;
  },
};
