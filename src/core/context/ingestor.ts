// Context Ingestor · 增量多格式材料摄取管线（零 Electron 依赖、全异步 I/O）
// 支持 Markdown/文本、代码、CSV/JSON、PDF（unpdf）与内联 Note；
// 基于 mtime_ms / byte_size / sha256(content) 跳过未变材料，并按 chunk_hash 复用既有向量

import fs from "node:fs/promises";
import path from "node:path";
import { getDb } from "../db/client";
import {
  ContextRepository,
  type ChunkEmbeddingUpsertInput,
  type ReplaceChunkInput,
} from "../repositories/contextRepository";
import { mapMaterial, MaterialRepository } from "../repositories/materialRepository";
import type { DbRow } from "../repositories/base";
import type { Material } from "../../shared/types";
import type {
  ContextIndexEvent,
  MaterialIndexStatus,
} from "../../shared/types/runtime";
import {
  chunkDocument,
  chunkMarkdown,
  CODE_EXTENSIONS,
  computeContentHash,
  CSV_EXTENSIONS,
  JSON_EXTENSIONS,
  type ChunkDraft,
  type ChunkOptions,
} from "./chunker";
import type { EmbeddingProvider } from "./embeddingClient";
import { extractPdfFromBuffer } from "./pdfExtractor";

export const CONTEXT_PARSER_VERSION = 1;
const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024; // 25MB 安全上限

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".log",
  ".rst",
  ".adoc",
  ".ini",
  ".conf",
  ".cfg",
  ".env",
]);

const BINARY_SKIP_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
  ".ico",
  ".mp3",
  ".mp4",
  ".mov",
  ".wav",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
]);

export interface ContextIngestorOptions {
  embeddingProvider?: EmbeddingProvider | null;
  chunkOptions?: ChunkOptions;
  maxFileBytes?: number;
  onEvent?: (event: ContextIndexEvent) => void;
  /** 当某任务舱切片或向量发生变化时回调（用于失效 VectorIndex LRU 缓存） */
  onFolderChunksChanged?: (folderId: string) => void;
}

export interface IndexMaterialOptions {
  /** 强制重新解析与分块，忽略 mtime/byteSize/contentHash 跳过判断 */
  force?: boolean;
  signal?: AbortSignal;
}

export interface IndexMaterialResult {
  materialId: string;
  folderId: string;
  status: MaterialIndexStatus;
  skipped: boolean;
  chunkCount: number;
  embeddedCount: number;
  reusedEmbeddingCount: number;
  error?: string | null;
  embeddingWarning?: string | null;
}

export interface IndexFolderOptions {
  force?: boolean;
  signal?: AbortSignal;
}

export interface IndexFolderResult {
  folderId: string;
  totalMaterials: number;
  indexedCount: number;
  skippedCount: number;
  missingCount: number;
  failedCount: number;
  durationMs: number;
  results: IndexMaterialResult[];
}

function getMaterialById(materialId: string): Material | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM materials WHERE id = ?;")
    .get(materialId) as DbRow | undefined;
  return row ? mapMaterial(row) : null;
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.byteLength, 4096);
  let suspicious = 0;
  for (let i = 0; i < checkLen; i += 1) {
    const b = buf[i];
    if (b === 0) return true; // NUL 字节基本可判定为二进制
    if (b < 7 || (b > 14 && b < 32)) {
      suspicious += 1;
    }
  }
  return checkLen > 0 && suspicious / checkLen > 0.15;
}

export function resolveLocalFilePath(material: Material): string | null {
  if (material.type === "note" || material.type === "link") return null;
  const candidate = material.content.trim();
  if (!candidate || !path.isAbsolute(candidate)) return null;
  return candidate;
}

function isSupportedTextExtension(ext: string): boolean {
  return (
    TEXT_EXTENSIONS.has(ext) ||
    CODE_EXTENSIONS.has(ext) ||
    CSV_EXTENSIONS.has(ext) ||
    JSON_EXTENSIONS.has(ext)
  );
}

export class ContextIngestor {
  private embeddingProvider: EmbeddingProvider | null;
  private readonly chunkOptions?: ChunkOptions;
  private readonly maxFileBytes: number;
  private readonly listeners = new Set<(event: ContextIndexEvent) => void>();
  private readonly onFolderChunksChanged?: (folderId: string) => void;

  constructor(options: ContextIngestorOptions = {}) {
    this.embeddingProvider = options.embeddingProvider ?? null;
    this.chunkOptions = options.chunkOptions;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.onFolderChunksChanged = options.onFolderChunksChanged;
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  setEmbeddingProvider(provider: EmbeddingProvider | null): void {
    this.embeddingProvider = provider;
  }

  getEmbeddingProvider(): EmbeddingProvider | null {
    return this.embeddingProvider;
  }

  onEvent(listener: (event: ContextIndexEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ContextIndexEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 监听器异常不中断索引主流程
      }
    }
  }

  private emitMaterialState(
    folderId: string,
    materialId: string,
    status: MaterialIndexStatus,
    chunkCount: number,
    error?: string | null,
  ): void {
    this.emit({
      type: "material_index_updated",
      folderId,
      materialId,
      status,
      chunkCount,
      error: error ?? null,
      timestamp: Date.now(),
    });
  }

  /**
   * 增量索引单个材料（支持 inline note / link / 本地文档、代码、CSV、JSON、PDF）
   */
  async indexMaterial(
    materialOrId: Material | string,
    options: IndexMaterialOptions = {},
  ): Promise<IndexMaterialResult> {
    const material =
      typeof materialOrId === "string" ? getMaterialById(materialOrId) : materialOrId;
    if (!material) {
      const id = typeof materialOrId === "string" ? materialOrId : "";
      return {
        materialId: id,
        folderId: "",
        status: "missing",
        skipped: false,
        chunkCount: 0,
        embeddedCount: 0,
        reusedEmbeddingCount: 0,
        error: "材料记录不存在",
      };
    }

    if (options.signal?.aborted) {
      throw new Error("索引任务已取消");
    }

    const existing = ContextRepository.getByMaterial(material.id);

    // 1. 内联 Note 材料
    if (material.type === "note") {
      return this.indexInlineContent(material, material.content, existing, options);
    }

    // 2. 链接材料（索引名称与 URL 便于召回）
    if (material.type === "link") {
      const linkText = `# ${material.name}\n\nURL: ${material.content}`;
      return this.indexInlineContent(material, linkText, existing, options);
    }

    // 3. 本地文件引用材料
    const filePath = resolveLocalFilePath(material);
    if (!filePath) {
      // 如果非绝对路径但仍有文本内容，按内联文本兜底
      if (material.content.trim()) {
        return this.indexInlineContent(material, material.content, existing, options);
      }
      ContextRepository.markMissing(material.id, "材料未绑定有效本地路径", material.folderId);
      this.emitMaterialState(material.folderId, material.id, "missing", 0, "材料未绑定有效本地路径");
      return {
        materialId: material.id,
        folderId: material.folderId,
        status: "missing",
        skipped: false,
        chunkCount: 0,
        embeddedCount: 0,
        reusedEmbeddingCount: 0,
        error: "材料未绑定有效本地路径",
      };
    }

    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(filePath);
    } catch {
      const errMsg = `本地文件不存在或无法访问：${filePath}`;
      ContextRepository.markMissing(material.id, errMsg, material.folderId);
      this.emitMaterialState(material.folderId, material.id, "missing", existing?.chunkCount ?? 0, errMsg);
      return {
        materialId: material.id,
        folderId: material.folderId,
        status: "missing",
        skipped: false,
        chunkCount: existing?.chunkCount ?? 0,
        embeddedCount: 0,
        reusedEmbeddingCount: 0,
        error: errMsg,
      };
    }

    if (!stat.isFile()) {
      const errMsg = `路径不是普通文件：${filePath}`;
      ContextRepository.markMissing(material.id, errMsg, material.folderId);
      this.emitMaterialState(material.folderId, material.id, "missing", 0, errMsg);
      return {
        materialId: material.id,
        folderId: material.folderId,
        status: "missing",
        skipped: false,
        chunkCount: 0,
        embeddedCount: 0,
        reusedEmbeddingCount: 0,
        error: errMsg,
      };
    }

    const mtimeMs = Math.trunc(stat.mtimeMs);
    const byteSize = stat.size;

    // 快速跳过检查：mtime_ms + byte_size + parserVersion 均一致且状态为 ready
    if (
      !options.force &&
      existing &&
      existing.status === "ready" &&
      existing.parserVersion === CONTEXT_PARSER_VERSION &&
      existing.mtimeMs === mtimeMs &&
      existing.byteSize === byteSize
    ) {
      const backfill = await this.backfillMissingEmbeddings(
        material.folderId,
        material.id,
        options.signal,
      );
      return {
        materialId: material.id,
        folderId: material.folderId,
        status: "ready",
        skipped: true,
        chunkCount: existing.chunkCount,
        embeddedCount: backfill.embeddedCount,
        reusedEmbeddingCount: existing.chunkCount - backfill.embeddedCount,
        embeddingWarning: backfill.warning,
      };
    }

    // 体积护栏
    if (byteSize > this.maxFileBytes) {
      const errMsg = `文件大小（${byteSize} 字节）超出索引上限（${this.maxFileBytes} 字节）`;
      ContextRepository.upsertState({
        materialId: material.id,
        folderId: material.folderId,
        contentHash: existing?.contentHash ?? null,
        mtimeMs,
        byteSize,
        parserVersion: CONTEXT_PARSER_VERSION,
        chunkCount: existing?.chunkCount ?? 0,
        status: "failed",
        error: errMsg,
        lastIndexedAt: Date.now(),
      });
      this.emitMaterialState(material.folderId, material.id, "failed", existing?.chunkCount ?? 0, errMsg);
      return {
        materialId: material.id,
        folderId: material.folderId,
        status: "failed",
        skipped: false,
        chunkCount: existing?.chunkCount ?? 0,
        embeddedCount: 0,
        reusedEmbeddingCount: 0,
        error: errMsg,
      };
    }

    // 标记 pending -> indexing
    ContextRepository.upsertState({
      materialId: material.id,
      folderId: material.folderId,
      contentHash: existing?.contentHash ?? null,
      mtimeMs,
      byteSize,
      parserVersion: CONTEXT_PARSER_VERSION,
      chunkCount: existing?.chunkCount ?? 0,
      status: "indexing",
      error: null,
      lastIndexedAt: existing?.lastIndexedAt ?? null,
    });
    this.emitMaterialState(material.folderId, material.id, "indexing", existing?.chunkCount ?? 0);

    let buffer: Buffer;
    try {
      buffer = await fs.readFile(filePath);
    } catch (err) {
      const errMsg = `读取文件失败：${err instanceof Error ? err.message : String(err)}`;
      ContextRepository.upsertState({
        materialId: material.id,
        folderId: material.folderId,
        contentHash: existing?.contentHash ?? null,
        mtimeMs,
        byteSize,
        parserVersion: CONTEXT_PARSER_VERSION,
        chunkCount: existing?.chunkCount ?? 0,
        status: "failed",
        error: errMsg,
        lastIndexedAt: Date.now(),
      });
      this.emitMaterialState(material.folderId, material.id, "failed", existing?.chunkCount ?? 0, errMsg);
      return {
        materialId: material.id,
        folderId: material.folderId,
        status: "failed",
        skipped: false,
        chunkCount: existing?.chunkCount ?? 0,
        embeddedCount: 0,
        reusedEmbeddingCount: 0,
        error: errMsg,
      };
    }

    const contentHash = computeContentHash(buffer);

    // 二级内容哈希跳过（文件被 touch 或复制但内容完全未变）
    if (
      !options.force &&
      existing &&
      existing.status === "ready" &&
      existing.parserVersion === CONTEXT_PARSER_VERSION &&
      existing.contentHash === contentHash
    ) {
      ContextRepository.upsertState({
        ...existing,
        mtimeMs,
        byteSize,
        status: "ready",
        error: null,
        lastIndexedAt: Date.now(),
      });
      const backfill = await this.backfillMissingEmbeddings(
        material.folderId,
        material.id,
        options.signal,
      );
      this.emitMaterialState(material.folderId, material.id, "ready", existing.chunkCount);
      return {
        materialId: material.id,
        folderId: material.folderId,
        status: "ready",
        skipped: true,
        chunkCount: existing.chunkCount,
        embeddedCount: backfill.embeddedCount,
        reusedEmbeddingCount: existing.chunkCount - backfill.embeddedCount,
        embeddingWarning: backfill.warning,
      };
    }

    const ext = path.extname(filePath).toLowerCase();
    let drafts: ChunkDraft[] = [];

    if (ext === ".pdf") {
      const pdfResult = await extractPdfFromBuffer(buffer);
      if (pdfResult.ok === false) {
        const pdfError = "error" in pdfResult ? pdfResult.error : "PDF 文本提取失败";
        ContextRepository.upsertState({
          materialId: material.id,
          folderId: material.folderId,
          contentHash,
          mtimeMs,
          byteSize,
          parserVersion: CONTEXT_PARSER_VERSION,
          chunkCount: 0,
          status: "failed",
          error: pdfError,
          lastIndexedAt: Date.now(),
        });
        this.emitMaterialState(material.folderId, material.id, "failed", 0, pdfError);
        return {
          materialId: material.id,
          folderId: material.folderId,
          status: "failed",
          skipped: false,
          chunkCount: 0,
          embeddedCount: 0,
          reusedEmbeddingCount: 0,
          error: pdfError,
        };
      }
      drafts = chunkMarkdown("text" in pdfResult ? pdfResult.text : "", this.chunkOptions);
    } else if (material.type === "image" || BINARY_SKIP_EXTENSIONS.has(ext)) {
      // 图片及纯二进制文件跳过全文分块，标记 ready(0 chunks) 避免误报失败
      drafts = [];
    } else if (isSupportedTextExtension(ext) || !isLikelyBinaryBuffer(buffer)) {
      const text = buffer.toString("utf8");
      drafts = chunkDocument({
        text,
        fileName: material.name || path.basename(filePath),
        extension: ext,
        options: this.chunkOptions,
      });
    } else {
      drafts = [];
    }

    return this.commitChunksAndEmbed({
      material,
      drafts,
      contentHash,
      mtimeMs,
      byteSize,
      signal: options.signal,
    });
  }

  private async indexInlineContent(
    material: Material,
    text: string,
    existing: ReturnType<typeof ContextRepository.getByMaterial>,
    options: IndexMaterialOptions,
  ): Promise<IndexMaterialResult> {
    const contentHash = computeContentHash(text);
    const byteSize = Buffer.byteLength(text, "utf8");

    if (
      !options.force &&
      existing &&
      existing.status === "ready" &&
      existing.parserVersion === CONTEXT_PARSER_VERSION &&
      existing.contentHash === contentHash
    ) {
      const backfill = await this.backfillMissingEmbeddings(
        material.folderId,
        material.id,
        options.signal,
      );
      return {
        materialId: material.id,
        folderId: material.folderId,
        status: "ready",
        skipped: true,
        chunkCount: existing.chunkCount,
        embeddedCount: backfill.embeddedCount,
        reusedEmbeddingCount: existing.chunkCount - backfill.embeddedCount,
        embeddingWarning: backfill.warning,
      };
    }

    ContextRepository.upsertState({
      materialId: material.id,
      folderId: material.folderId,
      contentHash: existing?.contentHash ?? null,
      mtimeMs: null,
      byteSize,
      parserVersion: CONTEXT_PARSER_VERSION,
      chunkCount: existing?.chunkCount ?? 0,
      status: "indexing",
      error: null,
      lastIndexedAt: existing?.lastIndexedAt ?? null,
    });
    this.emitMaterialState(material.folderId, material.id, "indexing", existing?.chunkCount ?? 0);

    const ext = path.extname(material.name || "").toLowerCase();
    const drafts = ext
      ? chunkDocument({
          text,
          fileName: material.name,
          extension: ext,
          options: this.chunkOptions,
        })
      : chunkMarkdown(text, this.chunkOptions);

    return this.commitChunksAndEmbed({
      material,
      drafts,
      contentHash,
      mtimeMs: null,
      byteSize,
      signal: options.signal,
    });
  }

  private async commitChunksAndEmbed(params: {
    material: Material;
    drafts: ChunkDraft[];
    contentHash: string;
    mtimeMs: number | null;
    byteSize: number;
    signal?: AbortSignal;
  }): Promise<IndexMaterialResult> {
    const { material, drafts, contentHash, mtimeMs, byteSize, signal } = params;

    const replaceInputs: ReplaceChunkInput[] = drafts.map((d) => ({
      chunkIndex: d.chunkIndex,
      chunkHash: d.chunkHash,
      headingPath: d.headingPath,
      lineStart: d.lineStart,
      lineEnd: d.lineEnd,
      tokenCount: d.tokenCount,
      text: d.text,
      metadataJson: d.metadata ? JSON.stringify(d.metadata) : null,
    }));

    const replaced = ContextRepository.replaceMaterialChunks(
      material.folderId,
      material.id,
      replaceInputs,
    );
    this.onFolderChunksChanged?.(material.folderId);

    const backfill = await this.backfillMissingEmbeddings(
      material.folderId,
      material.id,
      signal,
    );

    const now = Date.now();
    ContextRepository.upsertState({
      materialId: material.id,
      folderId: material.folderId,
      contentHash,
      mtimeMs,
      byteSize,
      parserVersion: CONTEXT_PARSER_VERSION,
      chunkCount: replaced.chunks.length,
      status: "ready",
      error: null,
      lastIndexedAt: now,
    });
    this.emitMaterialState(material.folderId, material.id, "ready", replaced.chunks.length);

    return {
      materialId: material.id,
      folderId: material.folderId,
      status: "ready",
      skipped: false,
      chunkCount: replaced.chunks.length,
      embeddedCount: backfill.embeddedCount,
      reusedEmbeddingCount: replaced.preservedEmbeddingChunkIds.length,
      embeddingWarning: backfill.warning,
    };
  }

  /**
   * 仅对缺少当前 embeddingModelId 向量的切片计算并落盘 Float32Array BLOB；
   * 若未配置 EmbeddingProvider 或远端服务异常，优雅降级（保留 FTS5 可用）。
   */
  private async backfillMissingEmbeddings(
    folderId: string,
    materialId: string,
    signal?: AbortSignal,
  ): Promise<{ embeddedCount: number; warning: string | null }> {
    const provider = this.embeddingProvider;
    if (!provider) {
      return { embeddedCount: 0, warning: null };
    }

    const chunks = ContextRepository.listChunksByMaterial(materialId);
    if (chunks.length === 0) {
      return { embeddedCount: 0, warning: null };
    }

    const existingIds = ContextRepository.listChunkIdsWithEmbedding(materialId, provider.modelId);
    const missing = chunks.filter((chunk) => !existingIds.has(chunk.id));
    if (missing.length === 0) {
      return { embeddedCount: 0, warning: null };
    }

    try {
      const inputs = missing.map((chunk) =>
        chunk.headingPath ? `${chunk.headingPath}\n${chunk.text}` : chunk.text,
      );
      const vectors = await provider.embedTexts(inputs, { signal });
      if (!vectors || vectors.length !== missing.length) {
        return { embeddedCount: 0, warning: null };
      }

      const upserts: ChunkEmbeddingUpsertInput[] = missing.map((chunk, idx) => ({
        chunkId: chunk.id,
        embeddingModelId: provider.modelId,
        vector: vectors[idx].vector,
        norm: vectors[idx].norm,
      }));
      ContextRepository.upsertEmbeddings(upserts);
      this.onFolderChunksChanged?.(folderId);
      return { embeddedCount: upserts.length, warning: null };
    } catch (err) {
      return {
        embeddedCount: 0,
        warning: `Embedding 计算降级（已保留 FTS5 索引）：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * 增量索引整个任务舱下的所有材料
   */
  async indexFolder(
    folderId: string,
    options: IndexFolderOptions = {},
  ): Promise<IndexFolderResult> {
    const startedAt = Date.now();
    const materials = MaterialRepository.listByFolder(folderId);

    this.emit({
      type: "folder_reindex_started",
      folderId,
      totalMaterials: materials.length,
      timestamp: startedAt,
    });

    const results: IndexMaterialResult[] = [];
    let indexedCount = 0;
    let skippedCount = 0;
    let missingCount = 0;
    let failedCount = 0;

    for (const material of materials) {
      if (options.signal?.aborted) break;
      const res = await this.indexMaterial(material, {
        force: options.force,
        signal: options.signal,
      });
      results.push(res);
      if (res.status === "ready") {
        if (res.skipped) {
          skippedCount += 1;
        } else {
          indexedCount += 1;
        }
      } else if (res.status === "missing") {
        missingCount += 1;
      } else if (res.status === "failed") {
        failedCount += 1;
      }
    }

    const durationMs = Date.now() - startedAt;
    this.emit({
      type: "folder_reindex_finished",
      folderId,
      indexedCount,
      failedCount,
      durationMs,
      timestamp: Date.now(),
    });

    return {
      folderId,
      totalMaterials: materials.length,
      indexedCount,
      skippedCount,
      missingCount,
      failedCount,
      durationMs,
      results,
    };
  }
}
