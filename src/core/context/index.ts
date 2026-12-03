// Local Hybrid Context Engine · 统一门面出口（供 Wave 3 IPC 与 builtin__context_search 装配）
// 零 Electron 依赖

import { ContextRepository } from "../repositories/contextRepository";
import { FolderRepository } from "../repositories/folderRepository";
import { MaterialRepository } from "../repositories/materialRepository";
import type { Material } from "../../shared/types";
import type {
  ContextIndexEvent,
  MaterialIndexStateRecord,
} from "../../shared/types/runtime";
import type { ChunkOptions } from "./chunker";
import {
  ContextPacker,
  type ContextPackOptions,
  type ContextPackResult,
} from "./contextPacker";
import type { EmbeddingProvider } from "./embeddingClient";
import { FolderFileWatcher } from "./fileWatcher";
import {
  HybridRetriever,
  SqliteFloat32VectorIndex,
  type HybridSearchHit,
  type HybridSearchOptions,
  type VectorIndex,
} from "./hybridRetriever";
import {
  ContextIngestor,
  type IndexFolderOptions,
  type IndexFolderResult,
  type IndexMaterialOptions,
  type IndexMaterialResult,
} from "./ingestor";

export interface FolderIndexStateSummary {
  folderId: string;
  totalMaterials: number;
  readyCount: number;
  indexingCount: number;
  pendingCount: number;
  staleCount: number;
  missingCount: number;
  failedCount: number;
  totalChunks: number;
  watching: boolean;
  states: MaterialIndexStateRecord[];
}

export interface ContextEngineOptions {
  embeddingProvider?: EmbeddingProvider | null;
  vectorIndex?: VectorIndex;
  chunkOptions?: ChunkOptions;
  debounceMs?: number;
  maxFileBytes?: number;
  onEvent?: (event: ContextIndexEvent) => void;
  onWatcherError?: (error: Error, context: { dir?: string; filePath?: string }) => void;
}

export class ContextEngine {
  readonly vectorIndex: VectorIndex;
  readonly ingestor: ContextIngestor;
  readonly retriever: HybridRetriever;
  readonly packer: ContextPacker;
  readonly watcher: FolderFileWatcher;
  private readonly listeners = new Set<(event: ContextIndexEvent) => void>();

  constructor(options: ContextEngineOptions = {}) {
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }

    const forwardEvent = (event: ContextIndexEvent) => {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // 监听器错误不中断核心流程
        }
      }
    };

    this.vectorIndex = options.vectorIndex ?? new SqliteFloat32VectorIndex();
    this.ingestor = new ContextIngestor({
      embeddingProvider: options.embeddingProvider ?? null,
      chunkOptions: options.chunkOptions,
      maxFileBytes: options.maxFileBytes,
      onEvent: forwardEvent,
      onFolderChunksChanged: (folderId) => {
        this.vectorIndex.invalidateFolder(folderId);
      },
    });
    this.retriever = new HybridRetriever({
      vectorIndex: this.vectorIndex,
      embeddingProvider: options.embeddingProvider ?? null,
    });
    this.packer = new ContextPacker(this.retriever);
    this.watcher = new FolderFileWatcher({
      ingestor: this.ingestor,
      debounceMs: options.debounceMs,
      onEvent: forwardEvent,
      onError: options.onWatcherError,
    });
  }

  onEvent(listener: (event: ContextIndexEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setEmbeddingProvider(provider: EmbeddingProvider | null): void {
    this.ingestor.setEmbeddingProvider(provider);
    this.retriever.setEmbeddingProvider(provider);
  }

  invalidateFolderCache(folderId: string): void {
    this.vectorIndex.invalidateFolder(folderId);
  }

  async indexMaterial(
    materialOrId: Material | string,
    options?: IndexMaterialOptions,
  ): Promise<IndexMaterialResult> {
    return this.ingestor.indexMaterial(materialOrId, options);
  }

  async indexFolder(
    folderId: string,
    options?: IndexFolderOptions,
  ): Promise<IndexFolderResult> {
    return this.ingestor.indexFolder(folderId, options);
  }

  async searchFolder(
    folderId: string,
    query: string,
    options?: HybridSearchOptions,
  ): Promise<HybridSearchHit[]> {
    return this.retriever.search(folderId, query, options);
  }

  async packContext(
    folderId: string,
    query: string,
    options?: ContextPackOptions,
  ): Promise<ContextPackResult> {
    return this.packer.pack(folderId, query, options);
  }

  getFolderIndexState(folderId: string): FolderIndexStateSummary {
    const materials = MaterialRepository.listByFolder(folderId);
    const states = ContextRepository.listByFolder(folderId);
    const stateByMaterial = new Map(states.map((s) => [s.materialId, s]));

    let readyCount = 0;
    let indexingCount = 0;
    let pendingCount = 0;
    let staleCount = 0;
    let missingCount = 0;
    let failedCount = 0;
    let totalChunks = 0;

    for (const mat of materials) {
      const state = stateByMaterial.get(mat.id);
      if (!state) {
        pendingCount += 1;
        continue;
      }
      totalChunks += state.chunkCount;
      switch (state.status) {
        case "ready":
          readyCount += 1;
          break;
        case "indexing":
          indexingCount += 1;
          break;
        case "pending":
          pendingCount += 1;
          break;
        case "stale":
          staleCount += 1;
          break;
        case "missing":
          missingCount += 1;
          break;
        case "failed":
          failedCount += 1;
          break;
      }
    }

    return {
      folderId,
      totalMaterials: materials.length,
      readyCount,
      indexingCount,
      pendingCount,
      staleCount,
      missingCount,
      failedCount,
      totalChunks,
      watching: this.watcher.getWatchedFolderIds().includes(folderId),
      states,
    };
  }

  /**
   * 启动单个任务舱（或所有未归档任务舱）的目录级文件监听
   */
  startWatching(folderId?: string): void {
    if (folderId) {
      this.watcher.watchFolder(folderId);
      return;
    }
    const folders = FolderRepository.list();
    for (const folder of folders) {
      if (folder.status === "archived") continue;
      this.watcher.watchFolder(folder.id);
    }
  }

  /**
   * 停止单个任务舱（或全部）文件监听
   */
  stopWatching(folderId?: string): void {
    if (folderId) {
      this.watcher.unwatchFolder(folderId);
      return;
    }
    this.watcher.stopAll();
  }

  /**
   * 应用退出时彻底关闭监听器与缓存
   */
  close(): void {
    this.watcher.close();
    this.vectorIndex.clear();
  }
}

export function createContextEngine(options?: ContextEngineOptions): ContextEngine {
  return new ContextEngine(options);
}

// Re-export submodules & types for clean downstream wiring
export {
  chunkDocument,
  chunkMarkdown,
  chunkCode,
  chunkCsv,
  chunkJson,
  estimateTokens,
  computeChunkHash,
  computeContentHash,
  CODE_EXTENSIONS,
  CSV_EXTENSIONS,
  JSON_EXTENSIONS,
  type ChunkDraft,
  type ChunkOptions,
  type ChunkDocumentInput,
} from "./chunker";

export {
  extractPdfFromBuffer,
  extractPdfFromFile,
  type PdfExtractResult,
} from "./pdfExtractor";

export {
  OpenAICompatibleEmbeddingClient,
  createEmbeddingClient,
  l2Normalize,
  resolveEmbeddingsEndpoint,
  type EmbeddingProvider,
  type EmbeddingClientConfig,
  type NormalizedEmbedding,
} from "./embeddingClient";

export {
  ContextIngestor,
  CONTEXT_PARSER_VERSION,
  resolveLocalFilePath,
  type ContextIngestorOptions,
  type IndexMaterialOptions,
  type IndexMaterialResult,
  type IndexFolderOptions,
  type IndexFolderResult,
} from "./ingestor";

export {
  FolderFileWatcher,
  type FolderFileWatcherOptions,
} from "./fileWatcher";

export {
  HybridRetriever,
  SqliteFloat32VectorIndex,
  dotProductFloat32,
  formatCitationAnchor,
  buildSearchSnippet,
  type VectorIndex,
  type VectorSearchCandidate,
  type HybridSearchHit,
  type HybridSearchOptions,
  type HybridSearchDetailedResult,
  type HybridRetrieverOptions,
} from "./hybridRetriever";

export {
  ContextPacker,
  type ContextPackOptions,
  type ContextPackResult,
} from "./contextPacker";
