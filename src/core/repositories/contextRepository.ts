// Context Repository · 本地混合检索数据访问层（material_index_state / context_chunks / FTS5 / chunk_embeddings）
// 零 Electron 依赖，基于 node:sqlite（DatabaseSync）

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db/client";
import type {
  ContextChunkRecord,
  ContextSearchSource,
  MaterialIndexStateRecord,
  MaterialIndexStatus,
} from "../../shared/types/runtime";
import { toNumberOrNull, type DbRow } from "./base";

export interface ReplaceChunkInput {
  id?: string;
  chunkIndex: number;
  chunkHash: string;
  headingPath: string;
  lineStart: number | null;
  lineEnd: number | null;
  tokenCount: number;
  text: string;
  metadataJson?: string | null;
  createdAt?: number;
}

export interface ReplaceChunksResult {
  chunks: ContextChunkRecord[];
  preservedEmbeddingChunkIds: string[];
  preservedHashCount: number;
}

export interface ChunkEmbeddingUpsertInput {
  chunkId: string;
  embeddingModelId: string;
  vector: Float32Array;
  norm: number;
  createdAt?: number;
}

export interface FolderChunkEmbeddingRow {
  chunkId: string;
  materialId: string;
  chunkHash: string;
  embeddingModelId: string;
  dims: number;
  vector: Float32Array;
  norm: number;
  createdAt: number;
}

export interface ContextChunkWithMaterial extends ContextChunkRecord {
  materialName: string;
}

export interface LexicalSearchHit extends ContextChunkWithMaterial {
  /** 融合后的词法相关性得分（越大越相关） */
  score: number;
  /** 来源通道 */
  source: Extract<ContextSearchSource, "fts_trigram" | "fts_uni" | "like_fallback">;
  /** 词法排名（1-based） */
  rank: number;
}

export function mapMaterialIndexState(row: DbRow): MaterialIndexStateRecord {
  return {
    materialId: String(row.material_id),
    folderId: String(row.folder_id),
    contentHash: row.content_hash != null ? String(row.content_hash) : null,
    mtimeMs: toNumberOrNull(row.mtime_ms),
    byteSize: toNumberOrNull(row.byte_size),
    parserVersion: Number(row.parser_version ?? 1),
    chunkCount: Number(row.chunk_count ?? 0),
    status: String(row.status) as MaterialIndexStatus,
    error: row.error != null ? String(row.error) : null,
    lastIndexedAt: toNumberOrNull(row.last_indexed_at),
  };
}

export function mapContextChunk(row: DbRow): ContextChunkRecord {
  return {
    id: String(row.id),
    folderId: String(row.folder_id),
    materialId: String(row.material_id),
    chunkIndex: Number(row.chunk_index),
    chunkHash: String(row.chunk_hash),
    headingPath: String(row.heading_path ?? ""),
    lineStart: toNumberOrNull(row.line_start),
    lineEnd: toNumberOrNull(row.line_end),
    tokenCount: Number(row.token_count),
    text: String(row.text),
    metadataJson: row.metadata_json != null ? String(row.metadata_json) : null,
    createdAt: Number(row.created_at),
  };
}

function mapChunkWithMaterial(row: DbRow): ContextChunkWithMaterial {
  return {
    ...mapContextChunk(row),
    materialName: String(row.material_name ?? ""),
  };
}

function float32ToUint8(vec: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vec.byteLength);
  bytes.set(new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
  return bytes;
}

function blobToFloat32(blob: unknown, dims: number): Float32Array {
  if (!(blob instanceof Uint8Array)) {
    throw new Error("[contextRepository] chunk_embeddings.vector 必须是 Uint8Array BLOB");
  }
  const expectedBytes = dims * 4;
  if (blob.byteLength < expectedBytes) {
    throw new Error(
      `[contextRepository] 向量 BLOB 字节长度不足：期望 ${expectedBytes}，实际 ${blob.byteLength}`,
    );
  }
  const aligned = new Uint8Array(expectedBytes);
  aligned.set(blob.subarray(0, expectedBytes));
  return new Float32Array(aligned.buffer);
}

function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

// ============ FTS5 安全查询构造 ============

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_TOKEN_RE = /[A-Za-z0-9]+/g;

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 32 && code !== 127) {
      out += input[i];
    } else {
      out += " ";
    }
  }
  return out;
}

function quoteFtsLiteral(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function escapeLikePattern(term: string): string {
  return term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function dedupeStrings(items: string[], maxItems: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}

interface ParsedQueryTerms {
  trigramExpr: string | null;
  uniExpr: string | null;
  shortCjkTerms: string[];
  fallbackLikeTerms: string[];
}

export function buildSafeLexicalQueries(rawQuery: string): ParsedQueryTerms {
  const cleaned = stripControlChars(rawQuery).trim();
  if (!cleaned) {
    return { trigramExpr: null, uniExpr: null, shortCjkTerms: [], fallbackLikeTerms: [] };
  }

  const cjkRuns: string[] = cleaned.match(CJK_RUN_RE) ?? [];
  const latinTokens: string[] = cleaned.match(LATIN_TOKEN_RE) ?? [];

  const shortCjkTerms = dedupeStrings(
    cjkRuns.filter((run) => run.length >= 1 && run.length <= 2),
    8,
  );
  const longCjkRuns = dedupeStrings(
    cjkRuns.filter((run) => run.length >= 3),
    8,
  );

  // trigram 词项：>=3 字中文完整串（>=5 字补充滑动 3-gram 提升无空格中文多词召回）+ >=3 字符英文/代码串
  const trigramTerms: string[] = [];
  for (const run of longCjkRuns) {
    trigramTerms.push(run);
    if (run.length >= 5) {
      const step = Math.max(1, Math.floor((run.length - 3) / 5));
      for (let i = 0; i <= run.length - 3; i += step) {
        trigramTerms.push(run.slice(i, i + 3));
      }
      trigramTerms.push(run.slice(run.length - 3));
    }
  }
  for (const token of latinTokens) {
    if (token.length >= 3) {
      trigramTerms.push(token);
    }
  }
  const uniqueTrigram = dedupeStrings(trigramTerms, 16);
  const trigramExpr =
    uniqueTrigram.length > 0 ? uniqueTrigram.map(quoteFtsLiteral).join(" OR ") : null;

  // unicode61 词项：英文/数字/代码标识符（含 1-2 字符 token）
  const uniqueLatin = dedupeStrings(latinTokens, 16);
  const uniExpr = uniqueLatin.length > 0 ? uniqueLatin.map(quoteFtsLiteral).join(" OR ") : null;

  const fallbackLikeTerms = dedupeStrings([...shortCjkTerms, ...longCjkRuns, ...uniqueLatin], 8);

  return {
    trigramExpr,
    uniExpr,
    shortCjkTerms,
    fallbackLikeTerms,
  };
}

function queryLikeFallback(
  db: DatabaseSync,
  folderId: string,
  terms: string[],
  limit: number,
): Array<{ chunk: ContextChunkWithMaterial; score: number }> {
  if (terms.length === 0 || limit <= 0) return [];

  const predicates = terms
    .map(() => "(c.text LIKE ? ESCAPE '\\' OR c.heading_path LIKE ? ESCAPE '\\')")
    .join(" OR ");
  const params: Array<string | number> = [folderId];
  for (const term of terms) {
    const pattern = `%${escapeLikePattern(term)}%`;
    params.push(pattern, pattern);
  }
  // 取稍多候选后在 JS 内按匹配词频 + 标题加权排序
  const fetchLimit = Math.max(limit * 3, 40);
  params.push(fetchLimit);

  const rows = db
    .prepare(
      `SELECT
        c.id, c.folder_id, c.material_id, c.chunk_index, c.chunk_hash,
        c.heading_path, c.line_start, c.line_end, c.token_count, c.text,
        c.metadata_json, c.created_at,
        COALESCE(m.name, '') AS material_name
      FROM context_chunks c
      LEFT JOIN materials m ON m.id = c.material_id
      WHERE c.folder_id = ?
        AND (${predicates})
      ORDER BY c.created_at DESC
      LIMIT ?;`,
    )
    .all(...params) as DbRow[];

  const lowerTerms = terms.map((t) => t.toLowerCase());
  const scored = rows.map((row) => {
    const chunk = mapChunkWithMaterial(row);
    const lowerText = chunk.text.toLowerCase();
    const lowerHeading = chunk.headingPath.toLowerCase();
    let matchedTerms = 0;
    let occurrences = 0;
    for (const term of lowerTerms) {
      let matched = false;
      if (lowerHeading.includes(term)) {
        matched = true;
        occurrences += 2;
      }
      let idx = lowerText.indexOf(term);
      let count = 0;
      while (idx !== -1 && count < 10) {
        matched = true;
        count += 1;
        idx = lowerText.indexOf(term, idx + term.length);
      }
      occurrences += count;
      if (matched) matchedTerms += 1;
    }
    const coverage = matchedTerms / lowerTerms.length;
    const score = coverage * 2 + Math.log1p(occurrences) * 0.25;
    return { chunk, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

// ============ ContextRepository ============

export const ContextRepository = {
  // -------- material_index_state --------

  upsertState(state: MaterialIndexStateRecord): void {
    const db = getDb();
    db.prepare(
      `INSERT INTO material_index_state (
        material_id, folder_id, content_hash, mtime_ms, byte_size,
        parser_version, chunk_count, status, error, last_indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(material_id) DO UPDATE SET
        folder_id = excluded.folder_id,
        content_hash = excluded.content_hash,
        mtime_ms = excluded.mtime_ms,
        byte_size = excluded.byte_size,
        parser_version = excluded.parser_version,
        chunk_count = excluded.chunk_count,
        status = excluded.status,
        error = excluded.error,
        last_indexed_at = excluded.last_indexed_at;`,
    ).run(
      state.materialId,
      state.folderId,
      state.contentHash,
      state.mtimeMs,
      state.byteSize,
      state.parserVersion,
      state.chunkCount,
      state.status,
      state.error,
      state.lastIndexedAt,
    );
  },

  getByMaterial(materialId: string): MaterialIndexStateRecord | null {
    const db = getDb();
    const row = db
      .prepare("SELECT * FROM material_index_state WHERE material_id = ?;")
      .get(materialId) as DbRow | undefined;
    return row ? mapMaterialIndexState(row) : null;
  },

  listByFolder(folderId: string): MaterialIndexStateRecord[] {
    const db = getDb();
    const rows = db
      .prepare(
        "SELECT * FROM material_index_state WHERE folder_id = ? ORDER BY COALESCE(last_indexed_at, 0) DESC, material_id ASC;",
      )
      .all(folderId) as DbRow[];
    return rows.map(mapMaterialIndexState);
  },

  markMissing(materialId: string, error: string | null = "源文件不存在或已被移除", folderId?: string): boolean {
    const db = getDb();
    const existing = this.getByMaterial(materialId);
    if (existing) {
      const res = db
        .prepare("UPDATE material_index_state SET status = 'missing', error = ? WHERE material_id = ?;")
        .run(error, materialId);
      return Number(res.changes) > 0;
    }

    const resolvedFolderId =
      folderId ??
      ((
        db.prepare("SELECT folder_id FROM materials WHERE id = ?;").get(materialId) as
          | { folder_id: string }
          | undefined
      )?.folder_id ??
        null);
    if (!resolvedFolderId) return false;

    this.upsertState({
      materialId,
      folderId: resolvedFolderId,
      contentHash: null,
      mtimeMs: null,
      byteSize: null,
      parserVersion: 1,
      chunkCount: 0,
      status: "missing",
      error,
      lastIndexedAt: null,
    });
    return true;
  },

  markStale(materialId: string, folderId?: string): boolean {
    const db = getDb();
    const existing = this.getByMaterial(materialId);
    if (existing) {
      const res = db
        .prepare("UPDATE material_index_state SET status = 'stale', error = NULL WHERE material_id = ?;")
        .run(materialId);
      return Number(res.changes) > 0;
    }

    const resolvedFolderId =
      folderId ??
      ((
        db.prepare("SELECT folder_id FROM materials WHERE id = ?;").get(materialId) as
          | { folder_id: string }
          | undefined
      )?.folder_id ??
        null);
    if (!resolvedFolderId) return false;

    this.upsertState({
      materialId,
      folderId: resolvedFolderId,
      contentHash: null,
      mtimeMs: null,
      byteSize: null,
      parserVersion: 1,
      chunkCount: 0,
      status: "stale",
      error: null,
      lastIndexedAt: null,
    });
    return true;
  },

  deleteState(materialId: string): boolean {
    const db = getDb();
    const res = db
      .prepare("DELETE FROM material_index_state WHERE material_id = ?;")
      .run(materialId);
    return Number(res.changes) > 0;
  },

  // -------- context_chunks --------

  /**
   * 原子替换单个材料的全部切片（BEGIN IMMEDIATE）。
   * 关键优化：删除旧切片前按 chunk_hash 快照已存在的 chunk_embeddings；
   * 新切片落库后对相同 chunk_hash 自动回填既有向量，避免小改动触发全篇重算 Embedding。
   */
  replaceMaterialChunks(
    folderId: string,
    materialId: string,
    chunks: ReplaceChunkInput[],
  ): ReplaceChunksResult {
    const db = getDb();
    return withImmediateTransaction(db, () => {
      type PreservedEmbedding = {
        embeddingModelId: string;
        dims: number;
        vector: Uint8Array;
        norm: number;
        createdAt: number;
      };

      const preservedByHash = new Map<string, PreservedEmbedding[]>();
      const existingEmbeddingRows = db
        .prepare(
          `SELECT c.chunk_hash, e.embedding_model_id, e.dims, e.vector, e.norm, e.created_at
           FROM chunk_embeddings e
           JOIN context_chunks c ON c.id = e.chunk_id
           WHERE c.material_id = ?;`,
        )
        .all(materialId) as DbRow[];

      for (const row of existingEmbeddingRows) {
        const hash = String(row.chunk_hash);
        const rawVec = row.vector;
        if (!(rawVec instanceof Uint8Array)) continue;
        const copy = new Uint8Array(rawVec.byteLength);
        copy.set(rawVec);
        const list = preservedByHash.get(hash) ?? [];
        // 同一 hash 同一 model 只保留一条即可
        const modelId = String(row.embedding_model_id);
        if (!list.some((item) => item.embeddingModelId === modelId)) {
          list.push({
            embeddingModelId: modelId,
            dims: Number(row.dims),
            vector: copy,
            norm: Number(row.norm),
            createdAt: Number(row.created_at),
          });
          preservedByHash.set(hash, list);
        }
      }

      // 删除旧切片（触发器自动同步清理双 FTS5，外键级联清理旧 chunk_embeddings）
      db.prepare("DELETE FROM context_chunks WHERE material_id = ?;").run(materialId);

      const now = Date.now();
      const insertChunkStmt = db.prepare(
        `INSERT INTO context_chunks (
          id, folder_id, material_id, chunk_index, chunk_hash, heading_path,
          line_start, line_end, token_count, text, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      );
      const restoreEmbStmt = db.prepare(
        `INSERT OR REPLACE INTO chunk_embeddings (
          chunk_id, embedding_model_id, dims, vector, norm, created_at
        ) VALUES (?, ?, ?, ?, ?, ?);`,
      );

      const insertedChunks: ContextChunkRecord[] = [];
      const preservedEmbeddingChunkIds: string[] = [];
      const reusedHashes = new Set<string>();

      for (const item of chunks) {
        const id = item.id ?? `chk_${crypto.randomUUID()}`;
        const createdAt = item.createdAt ?? now;
        const headingPath = item.headingPath ?? "";
        const metadataJson = item.metadataJson ?? null;

        insertChunkStmt.run(
          id,
          folderId,
          materialId,
          item.chunkIndex,
          item.chunkHash,
          headingPath,
          item.lineStart,
          item.lineEnd,
          item.tokenCount,
          item.text,
          metadataJson,
          createdAt,
        );

        insertedChunks.push({
          id,
          folderId,
          materialId,
          chunkIndex: item.chunkIndex,
          chunkHash: item.chunkHash,
          headingPath,
          lineStart: item.lineStart,
          lineEnd: item.lineEnd,
          tokenCount: item.tokenCount,
          text: item.text,
          metadataJson,
          createdAt,
        });

        const preserved = preservedByHash.get(item.chunkHash);
        if (preserved && preserved.length > 0) {
          for (const emb of preserved) {
            restoreEmbStmt.run(
              id,
              emb.embeddingModelId,
              emb.dims,
              emb.vector,
              emb.norm,
              emb.createdAt,
            );
          }
          preservedEmbeddingChunkIds.push(id);
          reusedHashes.add(item.chunkHash);
        }
      }

      return {
        chunks: insertedChunks,
        preservedEmbeddingChunkIds,
        preservedHashCount: reusedHashes.size,
      };
    });
  },

  listChunksByMaterial(materialId: string): ContextChunkRecord[] {
    const db = getDb();
    const rows = db
      .prepare("SELECT * FROM context_chunks WHERE material_id = ? ORDER BY chunk_index ASC;")
      .all(materialId) as DbRow[];
    return rows.map(mapContextChunk);
  },

  listChunksByFolder(folderId: string): ContextChunkRecord[] {
    const db = getDb();
    const rows = db
      .prepare(
        "SELECT * FROM context_chunks WHERE folder_id = ? ORDER BY material_id ASC, chunk_index ASC;",
      )
      .all(folderId) as DbRow[];
    return rows.map(mapContextChunk);
  },

  getChunkById(chunkId: string): ContextChunkRecord | null {
    const db = getDb();
    const row = db
      .prepare("SELECT * FROM context_chunks WHERE id = ?;")
      .get(chunkId) as DbRow | undefined;
    return row ? mapContextChunk(row) : null;
  },

  getChunksByIds(chunkIds: string[]): Map<string, ContextChunkWithMaterial> {
    const result = new Map<string, ContextChunkWithMaterial>();
    if (chunkIds.length === 0) return result;
    const db = getDb();
    const uniqueIds = Array.from(new Set(chunkIds));
    const placeholders = uniqueIds.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT
          c.id, c.folder_id, c.material_id, c.chunk_index, c.chunk_hash,
          c.heading_path, c.line_start, c.line_end, c.token_count, c.text,
          c.metadata_json, c.created_at,
          COALESCE(m.name, '') AS material_name
        FROM context_chunks c
        LEFT JOIN materials m ON m.id = c.material_id
        WHERE c.id IN (${placeholders});`,
      )
      .all(...uniqueIds) as DbRow[];
    for (const row of rows) {
      const mapped = mapChunkWithMaterial(row);
      result.set(mapped.id, mapped);
    }
    return result;
  },

  getChunkWindow(chunkId: string, radius = 1): ContextChunkRecord[] {
    const target = this.getChunkById(chunkId);
    if (!target) return [];
    const safeRadius = Math.max(0, Math.min(10, Math.floor(radius)));
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT * FROM context_chunks
         WHERE material_id = ?
           AND chunk_index BETWEEN ? AND ?
         ORDER BY chunk_index ASC;`,
      )
      .all(
        target.materialId,
        target.chunkIndex - safeRadius,
        target.chunkIndex + safeRadius,
      ) as DbRow[];
    return rows.map(mapContextChunk);
  },

  deleteChunksByMaterial(materialId: string): number {
    const db = getDb();
    const res = db
      .prepare("DELETE FROM context_chunks WHERE material_id = ?;")
      .run(materialId);
    return Number(res.changes);
  },

  // -------- chunk_embeddings --------

  upsertEmbeddings(entries: ChunkEmbeddingUpsertInput[]): void {
    if (entries.length === 0) return;
    const db = getDb();
    withImmediateTransaction(db, () => {
      const stmt = db.prepare(
        `INSERT INTO chunk_embeddings (
          chunk_id, embedding_model_id, dims, vector, norm, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(chunk_id, embedding_model_id) DO UPDATE SET
          dims = excluded.dims,
          vector = excluded.vector,
          norm = excluded.norm,
          created_at = excluded.created_at;`,
      );
      const now = Date.now();
      for (const entry of entries) {
        stmt.run(
          entry.chunkId,
          entry.embeddingModelId,
          entry.vector.length,
          float32ToUint8(entry.vector),
          entry.norm,
          entry.createdAt ?? now,
        );
      }
    });
  },

  listByFolderAndModel(folderId: string, embeddingModelId: string): FolderChunkEmbeddingRow[] {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT
          e.chunk_id,
          c.material_id,
          c.chunk_hash,
          e.embedding_model_id,
          e.dims,
          e.vector,
          e.norm,
          e.created_at
        FROM chunk_embeddings e
        JOIN context_chunks c ON c.id = e.chunk_id
        WHERE c.folder_id = ?
          AND e.embedding_model_id = ?;`,
      )
      .all(folderId, embeddingModelId) as DbRow[];

    const result: FolderChunkEmbeddingRow[] = [];
    for (const row of rows) {
      const dims = Number(row.dims);
      if (!Number.isFinite(dims) || dims <= 0) continue;
      result.push({
        chunkId: String(row.chunk_id),
        materialId: String(row.material_id),
        chunkHash: String(row.chunk_hash),
        embeddingModelId: String(row.embedding_model_id),
        dims,
        vector: blobToFloat32(row.vector, dims),
        norm: Number(row.norm),
        createdAt: Number(row.created_at),
      });
    }
    return result;
  },

  listChunkIdsWithEmbedding(materialId: string, embeddingModelId: string): Set<string> {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT e.chunk_id
         FROM chunk_embeddings e
         JOIN context_chunks c ON c.id = e.chunk_id
         WHERE c.material_id = ?
           AND e.embedding_model_id = ?;`,
      )
      .all(materialId, embeddingModelId) as Array<{ chunk_id: string }>;
    return new Set(rows.map((r) => String(r.chunk_id)));
  },

  hasEmbeddingsForFolder(folderId: string, embeddingModelId: string): boolean {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT 1 AS hit
         FROM chunk_embeddings e
         JOIN context_chunks c ON c.id = e.chunk_id
         WHERE c.folder_id = ?
           AND e.embedding_model_id = ?
         LIMIT 1;`,
      )
      .get(folderId, embeddingModelId) as { hit: number } | undefined;
    return row !== undefined;
  },

  deleteByChunkIds(chunkIds: string[], embeddingModelId?: string): number {
    if (chunkIds.length === 0) return 0;
    const db = getDb();
    const uniqueIds = Array.from(new Set(chunkIds));
    const placeholders = uniqueIds.map(() => "?").join(", ");
    if (embeddingModelId) {
      const res = db
        .prepare(
          `DELETE FROM chunk_embeddings
           WHERE chunk_id IN (${placeholders})
             AND embedding_model_id = ?;`,
        )
        .run(...uniqueIds, embeddingModelId);
      return Number(res.changes);
    }
    const res = db
      .prepare(`DELETE FROM chunk_embeddings WHERE chunk_id IN (${placeholders});`)
      .run(...uniqueIds);
    return Number(res.changes);
  },

  // -------- 双 FTS5 + 1–2 字中文 LIKE 兜底词法检索 --------

  searchFts(folderId: string, query: string, limit = 20): LexicalSearchHit[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const parsed = buildSafeLexicalQueries(query);
    if (!parsed.trigramExpr && !parsed.uniExpr && parsed.fallbackLikeTerms.length === 0) {
      return [];
    }

    const db = getDb();
    const channelLimit = Math.max(safeLimit, 20);
    const merged = new Map<
      string,
      {
        chunk: ContextChunkWithMaterial;
        score: number;
        bestSource: LexicalSearchHit["source"];
        bestChannelScore: number;
      }
    >();

    const addChannelHits = (
      hits: ContextChunkWithMaterial[],
      source: LexicalSearchHit["source"],
      weight: number,
    ) => {
      hits.forEach((chunk, index) => {
        const rank = index + 1;
        const contribution = weight / (60 + rank);
        const existing = merged.get(chunk.id);
        if (existing) {
          existing.score += contribution;
          if (contribution > existing.bestChannelScore) {
            existing.bestChannelScore = contribution;
            existing.bestSource = source;
          }
        } else {
          merged.set(chunk.id, {
            chunk,
            score: contribution,
            bestSource: source,
            bestChannelScore: contribution,
          });
        }
      });
    };

    // 1. trigram 通道（>=3 字中文 / 子串匹配）
    if (parsed.trigramExpr) {
      try {
        const rows = db
          .prepare(
            `SELECT
              c.id, c.folder_id, c.material_id, c.chunk_index, c.chunk_hash,
              c.heading_path, c.line_start, c.line_end, c.token_count, c.text,
              c.metadata_json, c.created_at,
              COALESCE(m.name, '') AS material_name,
              bm25(context_chunks_fts_trigram, 1.0, 1.5) AS bm25_score
            FROM context_chunks_fts_trigram
            JOIN context_chunks c ON c.rowid = context_chunks_fts_trigram.rowid
            LEFT JOIN materials m ON m.id = c.material_id
            WHERE context_chunks_fts_trigram MATCH ?
              AND c.folder_id = ?
            ORDER BY bm25_score ASC
            LIMIT ?;`,
          )
          .all(parsed.trigramExpr, folderId, channelLimit) as DbRow[];
        addChannelHits(rows.map(mapChunkWithMaterial), "fts_trigram", 1.0);
      } catch {
        // 即使遇到异常字符或 FTS 语法边界，也不抛出未捕获异常，优雅降级
      }
    }

    // 2. unicode61 通道（英文 / 代码标识符 / 数字）
    if (parsed.uniExpr) {
      try {
        const rows = db
          .prepare(
            `SELECT
              c.id, c.folder_id, c.material_id, c.chunk_index, c.chunk_hash,
              c.heading_path, c.line_start, c.line_end, c.token_count, c.text,
              c.metadata_json, c.created_at,
              COALESCE(m.name, '') AS material_name,
              bm25(context_chunks_fts_uni, 1.0, 1.5) AS bm25_score
            FROM context_chunks_fts_uni
            JOIN context_chunks c ON c.rowid = context_chunks_fts_uni.rowid
            LEFT JOIN materials m ON m.id = c.material_id
            WHERE context_chunks_fts_uni MATCH ?
              AND c.folder_id = ?
            ORDER BY bm25_score ASC
            LIMIT ?;`,
          )
          .all(parsed.uniExpr, folderId, channelLimit) as DbRow[];
        addChannelHits(rows.map(mapChunkWithMaterial), "fts_uni", 1.0);
      } catch {
        // 优雅降级
      }
    }

    // 3. 1–2 字中文 LIKE 受控兜底（或在双 FTS5 均零命中时兜底）
    if (parsed.shortCjkTerms.length > 0) {
      const likeHits = queryLikeFallback(db, folderId, parsed.shortCjkTerms, channelLimit);
      addChannelHits(
        likeHits.map((item) => item.chunk),
        "like_fallback",
        0.95,
      );
    } else if (merged.size === 0 && parsed.fallbackLikeTerms.length > 0) {
      const likeHits = queryLikeFallback(db, folderId, parsed.fallbackLikeTerms, channelLimit);
      addChannelHits(
        likeHits.map((item) => item.chunk),
        "like_fallback",
        0.85,
      );
    }

    const sorted = Array.from(merged.values()).sort((a, b) => b.score - a.score);
    return sorted.slice(0, safeLimit).map((item, idx) => ({
      ...item.chunk,
      score: item.score,
      source: item.bestSource,
      rank: idx + 1,
    }));
  },
};
