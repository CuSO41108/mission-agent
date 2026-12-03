// Hybrid Retriever · SQLite FTS5 + Float32Array 向量混合检索（RRF k=60 + MMR λ=0.75）
// 零 C++ 原生依赖，抽象 VectorIndex 接口便于未来语料超 100k 时平滑替换 HNSW / sqlite-vec

import {
  ContextRepository,
  type ContextChunkWithMaterial,
  type FolderChunkEmbeddingRow,
  type LexicalSearchHit,
} from "../repositories/contextRepository";
import type { ContextSearchHit, ContextSearchSource } from "../../shared/types/runtime";
import type { EmbeddingProvider } from "./embeddingClient";

export interface VectorSearchCandidate {
  chunkId: string;
  score: number;
}

/**
 * 向量检索抽象接口（可替换实现：默认 SqliteFloat32VectorIndex，未来可扩展 HNSW / sqlite-vec）
 */
export interface VectorIndex {
  search(
    folderId: string,
    embeddingModelId: string,
    queryVector: Float32Array,
    topK: number,
  ): VectorSearchCandidate[];
  getVector?(
    folderId: string,
    embeddingModelId: string,
    chunkId: string,
  ): Float32Array | null;
  invalidateFolder(folderId: string): void;
  clear(): void;
}

interface FolderVectorCacheEntry {
  folderId: string;
  embeddingModelId: string;
  rows: FolderChunkEmbeddingRow[];
  byChunkId: Map<string, Float32Array>;
}

/**
 * 计算两个已 L2 归一化 Float32Array 向量的点积（即余弦相似度）
 */
export function dotProductFloat32(a: Float32Array, b: Float32Array): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += a[i] * b[i];
  }
  return sum;
}

/**
 * 默认零原生依赖向量索引：
 * - 按 folder_id + embedding_model_id 预过滤读取 Float32Array BLOB
 * - 舱级 LRU 缓存（写操作或材料变更时立即失效）
 * - V8 紧凑循环点积扫描（10k × 1024-dim 仅约 3–8ms）
 */
export class SqliteFloat32VectorIndex implements VectorIndex {
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, FolderVectorCacheEntry>();

  constructor(options?: { maxCacheEntries?: number }) {
    this.maxCacheEntries = Math.max(1, Math.floor(options?.maxCacheEntries ?? 32));
  }

  private cacheKey(folderId: string, embeddingModelId: string): string {
    return `${folderId}::${embeddingModelId}`;
  }

  private loadFolderEntry(
    folderId: string,
    embeddingModelId: string,
  ): FolderVectorCacheEntry {
    const key = this.cacheKey(folderId, embeddingModelId);
    const cached = this.cache.get(key);
    if (cached) {
      // LRU refresh
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }

    const rows = ContextRepository.listByFolderAndModel(folderId, embeddingModelId);
    const byChunkId = new Map<string, Float32Array>();
    for (const row of rows) {
      byChunkId.set(row.chunkId, row.vector);
    }

    const entry: FolderVectorCacheEntry = {
      folderId,
      embeddingModelId,
      rows,
      byChunkId,
    };

    if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value as string | undefined;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, entry);
    return entry;
  }

  search(
    folderId: string,
    embeddingModelId: string,
    queryVector: Float32Array,
    topK: number,
  ): VectorSearchCandidate[] {
    if (topK <= 0 || queryVector.length === 0) return [];
    const entry = this.loadFolderEntry(folderId, embeddingModelId);
    if (entry.rows.length === 0) return [];

    const qDims = queryVector.length;
    const scored: VectorSearchCandidate[] = [];

    for (let i = 0; i < entry.rows.length; i += 1) {
      const row = entry.rows[i];
      if (row.dims !== qDims) continue;
      const score = dotProductFloat32(queryVector, row.vector);
      scored.push({ chunkId: row.chunkId, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  getVector(
    folderId: string,
    embeddingModelId: string,
    chunkId: string,
  ): Float32Array | null {
    const entry = this.loadFolderEntry(folderId, embeddingModelId);
    return entry.byChunkId.get(chunkId) ?? null;
  }

  invalidateFolder(folderId: string): void {
    for (const [key, entry] of this.cache.entries()) {
      if (entry.folderId === folderId) {
        this.cache.delete(key);
      }
    }
  }

  clear(): void {
    this.cache.clear();
  }
}

// ============ 引用锚点与摘要片段工具 ============

export function formatCitationAnchor(params: {
  materialId: string;
  chunkIndex: number;
  materialName: string;
  lineStart: number | null;
  lineEnd: number | null;
}): string {
  const safeName = (params.materialName || params.materialId).replaceAll('"', "'");
  if (params.lineStart != null && params.lineEnd != null) {
    return `[cite:${params.materialId}#${params.chunkIndex} file="${safeName}" lines="L${params.lineStart}-L${params.lineEnd}"]`;
  }
  return `[cite:${params.materialId}#${params.chunkIndex} file="${safeName}"]`;
}

export function buildSearchSnippet(text: string, query: string, maxChars = 240): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;

  const terms = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase())
    .filter((t) => t.length >= 2);

  const lower = compact.toLowerCase();
  let bestPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }

  if (bestPos <= Math.floor(maxChars * 0.35)) {
    return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
  }

  const start = Math.max(0, bestPos - Math.floor(maxChars * 0.3));
  const end = Math.min(compact.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  return `${prefix}${compact.slice(start, end).trim()}${suffix}`;
}

// ============ MMR 文本/向量相似度计算 ============

function buildNgramSet(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  const grams = new Set<string>();
  const words = normalized.match(/[a-z0-9]{2,}/g) ?? [];
  for (const w of words) {
    grams.add(w);
    if (grams.size >= 160) break;
  }
  const cjk = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? [];
  for (const run of cjk) {
    if (run.length <= 2) {
      grams.add(run);
    } else {
      for (let i = 0; i <= run.length - 2; i += 1) {
        grams.add(run.slice(i, i + 2));
        if (grams.size >= 240) break;
      }
    }
  }
  return grams;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const item of small) {
    if (large.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

// ============ HybridRetriever ============

export interface HybridSearchHit extends ContextSearchHit {
  snippet: string;
}

export interface HybridSearchOptions {
  /** 返回结果上限，默认 8 */
  topK?: number;
  /** 词法召回候选数，默认 20 */
  lexicalTopK?: number;
  /** 向量召回候选数，默认 20 */
  denseTopK?: number;
  /** RRF 平滑常数 k，默认 60 */
  rrfK?: number;
  /** 词法通道权重，默认 1.0 */
  lexicalWeight?: number;
  /** 向量通道权重，默认 1.0 */
  denseWeight?: number;
  /** MMR 相关性/多样性权衡 λ（0..1），默认 0.75 */
  mmrLambda?: number;
  /** 是否开启 MMR 去重，默认 true */
  enableMmr?: boolean;
  /** 本次检索可覆盖默认 EmbeddingProvider（传 null 强制纯 FTS5） */
  embeddingProvider?: EmbeddingProvider | null;
  signal?: AbortSignal;
}

export interface HybridSearchDetailedResult {
  hits: HybridSearchHit[];
  degradedMode: "fts_only" | "like_fallback" | null;
  lexicalCandidateCount: number;
  denseCandidateCount: number;
}

export interface HybridRetrieverOptions {
  vectorIndex?: VectorIndex;
  embeddingProvider?: EmbeddingProvider | null;
}

export class HybridRetriever {
  readonly vectorIndex: VectorIndex;
  private embeddingProvider: EmbeddingProvider | null;

  constructor(options: HybridRetrieverOptions = {}) {
    this.vectorIndex = options.vectorIndex ?? new SqliteFloat32VectorIndex();
    this.embeddingProvider = options.embeddingProvider ?? null;
  }

  setEmbeddingProvider(provider: EmbeddingProvider | null): void {
    this.embeddingProvider = provider;
  }

  getEmbeddingProvider(): EmbeddingProvider | null {
    return this.embeddingProvider;
  }

  invalidateFolder(folderId: string): void {
    this.vectorIndex.invalidateFolder(folderId);
  }

  /**
   * 混合检索入口（Lexical Top-20 + Dense Top-20 → RRF k=60 → MMR λ=0.75）
   */
  async search(
    folderId: string,
    query: string,
    options?: HybridSearchOptions,
  ): Promise<HybridSearchHit[]> {
    const detailed = await this.searchDetailed(folderId, query, options);
    return detailed.hits;
  }

  async searchDetailed(
    folderId: string,
    query: string,
    options: HybridSearchOptions = {},
  ): Promise<HybridSearchDetailedResult> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return {
        hits: [],
        degradedMode: null,
        lexicalCandidateCount: 0,
        denseCandidateCount: 0,
      };
    }

    const topK = Math.max(1, Math.min(100, Math.floor(options.topK ?? 8)));
    const lexicalTopK = Math.max(topK, Math.floor(options.lexicalTopK ?? 20));
    const denseTopK = Math.max(topK, Math.floor(options.denseTopK ?? 20));
    const rrfK = Math.max(1, options.rrfK ?? 60);
    const lexicalWeight = options.lexicalWeight ?? 1.0;
    const denseWeight = options.denseWeight ?? 1.0;
    const mmrLambda = Math.max(0, Math.min(1, options.mmrLambda ?? 0.75));
    const enableMmr = options.enableMmr ?? true;

    // 1. 词法检索 Top-20（双 FTS5 + 1–2 字中文 LIKE 兜底）
    const lexicalHits: LexicalSearchHit[] = ContextRepository.searchFts(
      folderId,
      trimmedQuery,
      lexicalTopK,
    );

    // 2. 向量检索 Top-20（未配 Embedding 或无向量时零配置优雅降级为纯 FTS5）
    const activeProvider =
      options.embeddingProvider !== undefined
        ? options.embeddingProvider
        : this.embeddingProvider;

    let denseHits: VectorSearchCandidate[] = [];
    let usedDense = false;

    if (
      activeProvider &&
      ContextRepository.hasEmbeddingsForFolder(folderId, activeProvider.modelId)
    ) {
      try {
        const embedded = await activeProvider.embedTexts([trimmedQuery], {
          signal: options.signal,
        });
        if (embedded && embedded.length === 1 && embedded[0].norm > 0) {
          denseHits = this.vectorIndex.search(
            folderId,
            activeProvider.modelId,
            embedded[0].vector,
            denseTopK,
          );
          if (denseHits.length > 0) {
            usedDense = true;
          }
        }
      } catch {
        // 远端/本地 Embedding 失败时无缝降级为纯 FTS5，绝不阻塞检索
        denseHits = [];
        usedDense = false;
      }
    }

    // 3. 汇聚候选切片并进行 RRF（k = 60）融合
    interface Candidate {
      chunk: ContextChunkWithMaterial;
      lexicalRank: number | null;
      vectorRank: number | null;
      lexicalSource: LexicalSearchHit["source"] | null;
      rrfScore: number;
      source: ContextSearchSource;
      vector: Float32Array | null;
      ngrams?: Set<string>;
    }

    const candidatesMap = new Map<string, Candidate>();

    for (const lex of lexicalHits) {
      candidatesMap.set(lex.id, {
        chunk: lex,
        lexicalRank: lex.rank,
        vectorRank: null,
        lexicalSource: lex.source,
        rrfScore: lexicalWeight / (rrfK + lex.rank),
        source: lex.source,
        vector: null,
      });
    }

    // 批量回查仅在 Dense 通道命中的切片元数据
    const missingChunkIds: string[] = [];
    for (const vecHit of denseHits) {
      if (!candidatesMap.has(vecHit.chunkId)) {
        missingChunkIds.push(vecHit.chunkId);
      }
    }
    const hydratedChunks = ContextRepository.getChunksByIds(missingChunkIds);

    denseHits.forEach((vecHit, idx) => {
      const rank = idx + 1;
      const vecContribution = denseWeight / (rrfK + rank);
      const existing = candidatesMap.get(vecHit.chunkId);
      if (existing) {
        existing.vectorRank = rank;
        existing.rrfScore += vecContribution;
        existing.source = "hybrid";
      } else {
        const chunk = hydratedChunks.get(vecHit.chunkId);
        if (!chunk) return;
        candidatesMap.set(vecHit.chunkId, {
          chunk,
          lexicalRank: null,
          vectorRank: rank,
          lexicalSource: null,
          rrfScore: vecContribution,
          source: "vector",
          vector: null,
        });
      }
    });

    const candidates = Array.from(candidatesMap.values());
    if (candidates.length === 0) {
      return {
        hits: [],
        degradedMode: usedDense ? null : "fts_only",
        lexicalCandidateCount: lexicalHits.length,
        denseCandidateCount: denseHits.length,
      };
    }

    // 按 RRF 得分降序排列
    candidates.sort(
      (a, b) =>
        b.rrfScore - a.rrfScore ||
        a.chunk.materialId.localeCompare(b.chunk.materialId) ||
        a.chunk.chunkIndex - b.chunk.chunkIndex,
    );

    // 预取候选向量以加速 MMR 相似度计算
    if (usedDense && activeProvider && this.vectorIndex.getVector) {
      for (const cand of candidates) {
        cand.vector = this.vectorIndex.getVector(
          folderId,
          activeProvider.modelId,
          cand.chunk.id,
        );
      }
    }

    // 4. MMR（λ = 0.75）去重选择 Top-K
    let selected: Candidate[];
    if (!enableMmr || candidates.length <= 1 || topK === 1) {
      selected = candidates.slice(0, topK);
    } else {
      const maxRrf = Math.max(candidates[0].rrfScore, 1e-9);
      const remaining = [...candidates];
      selected = [];

      const similarityBetween = (a: Candidate, b: Candidate): number => {
        let baseSim: number;
        if (a.vector && b.vector && a.vector.length === b.vector.length) {
          baseSim = Math.max(0, Math.min(1, dotProductFloat32(a.vector, b.vector)));
        } else {
          if (!a.ngrams) a.ngrams = buildNgramSet(a.chunk.text);
          if (!b.ngrams) b.ngrams = buildNgramSet(b.chunk.text);
          baseSim = jaccardSimilarity(a.ngrams, b.ngrams);
        }
        // 同文件相邻切片（±1 滑窗重叠）施加适度相似度下界，防止同一文件相邻切片霸屏 Top-K
        if (
          a.chunk.materialId === b.chunk.materialId &&
          Math.abs(a.chunk.chunkIndex - b.chunk.chunkIndex) <= 1
        ) {
          baseSim = Math.max(baseSim, 0.55);
        }
        return baseSim;
      };

      while (selected.length < topK && remaining.length > 0) {
        let bestIdx = 0;
        let bestMmr = -Infinity;

        for (let i = 0; i < remaining.length; i += 1) {
          const cand = remaining[i];
          const rel = cand.rrfScore / maxRrf;
          let maxSim = 0;
          for (let j = 0; j < selected.length; j += 1) {
            const sim = similarityBetween(cand, selected[j]);
            if (sim > maxSim) maxSim = sim;
          }
          const mmrScore = mmrLambda * rel - (1 - mmrLambda) * maxSim;
          if (mmrScore > bestMmr) {
            bestMmr = mmrScore;
            bestIdx = i;
          }
        }

        selected.push(remaining.splice(bestIdx, 1)[0]);
      }
    }

    const hits: HybridSearchHit[] = selected.map((cand) => ({
      chunkId: cand.chunk.id,
      folderId: cand.chunk.folderId,
      materialId: cand.chunk.materialId,
      materialName: cand.chunk.materialName,
      chunkIndex: cand.chunk.chunkIndex,
      headingPath: cand.chunk.headingPath,
      lineStart: cand.chunk.lineStart,
      lineEnd: cand.chunk.lineEnd,
      tokenCount: cand.chunk.tokenCount,
      text: cand.chunk.text,
      score: Number(cand.rrfScore.toFixed(6)),
      lexicalRank: cand.lexicalRank,
      vectorRank: cand.vectorRank,
      source: cand.source,
      citation: formatCitationAnchor({
        materialId: cand.chunk.materialId,
        chunkIndex: cand.chunk.chunkIndex,
        materialName: cand.chunk.materialName,
        lineStart: cand.chunk.lineStart,
        lineEnd: cand.chunk.lineEnd,
      }),
      snippet: buildSearchSnippet(cand.chunk.text, trimmedQuery),
    }));

    let degradedMode: "fts_only" | "like_fallback" | null = null;
    if (!usedDense) {
      const onlyLike =
        hits.length > 0 && hits.every((hit) => hit.source === "like_fallback");
      degradedMode = onlyLike ? "like_fallback" : "fts_only";
    }

    return {
      hits,
      degradedMode,
      lexicalCandidateCount: lexicalHits.length,
      denseCandidateCount: denseHits.length,
    };
  }
}
