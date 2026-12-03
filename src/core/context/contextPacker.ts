// Context Packer · Token 预算分级上下文打包器
// 负责将召回切片附带确定性 [cite:<materialId>#<chunkIndex> file="<name>" lines="L<start>-L<end>"] 锚点打包，
// 严格遵守 tokenBudget，并附加未装入材料大纲清单（引导 Agent 通过 builtin__context_search 主动下钻）

import { ContextRepository } from "../repositories/contextRepository";
import { MaterialRepository } from "../repositories/materialRepository";
import type {
  ContextPackManifest,
  ContextPackManifestItem,
  ContextSearchHit,
} from "../../shared/types/runtime";
import { estimateTokens } from "./chunker";
import type {
  HybridRetriever,
  HybridSearchHit,
  HybridSearchOptions,
} from "./hybridRetriever";

export interface ContextPackOptions {
  /** 总上下文 Token 预算（默认 4000） */
  tokenBudget?: number;
  /** 可选 Tier 0 系统指令文本（用于精确扣减配额） */
  systemText?: string;
  /** 可选 Tier 1 任务舱固定规则/记忆文本 */
  memoryText?: string;
  /** 可选 Tier 2 近期对话或历史 Step 观察文本 */
  historyText?: string;
  /** 检索候选数上限（默认 16） */
  topK?: number;
  /** 透传给 HybridRetriever 的检索参数 */
  searchOptions?: Omit<HybridSearchOptions, "topK">;
  signal?: AbortSignal;
}

export interface ContextPackResult {
  packedText: string;
  hits: ContextSearchHit[];
  manifest: ContextPackManifest;
}

const DEFAULT_TOKEN_BUDGET = 4000;
const DEFAULT_PACK_TOP_K = 16;

function formatChunkBlock(hit: HybridSearchHit, bodyText: string): string {
  const headerLines = [hit.citation];
  if (hit.headingPath) {
    headerLines.push(`Section: ${hit.headingPath}`);
  }
  return `${headerLines.join("\n")}\n${bodyText}`;
}

function truncateTextToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return "";
  if (estimateTokens(text) <= maxTokens) return text;

  // 二分逼近最大可容纳字符数
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${text.slice(0, mid).trimEnd()}…`;
    if (estimateTokens(candidate) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low <= 0) return "";
  return `${text.slice(0, low).trimEnd()}…`;
}

export class ContextPacker {
  private readonly retriever: HybridRetriever;

  constructor(retriever: HybridRetriever) {
    this.retriever = retriever;
  }

  async pack(
    folderId: string,
    query: string,
    options: ContextPackOptions = {},
  ): Promise<ContextPackResult> {
    const tokenBudget = Math.max(64, Math.floor(options.tokenBudget ?? DEFAULT_TOKEN_BUDGET));
    const systemTokens = options.systemText ? estimateTokens(options.systemText) : 0;
    const memoryTokens = options.memoryText ? estimateTokens(options.memoryText) : 0;
    const historyTokens = options.historyText ? estimateTokens(options.historyText) : 0;

    const fixedTokens = systemTokens + memoryTokens + historyTokens;
    const availableForContext = Math.max(0, tokenBudget - fixedTokens);

    const searchResult = await this.retriever.searchDetailed(folderId, query, {
      ...options.searchOptions,
      topK: options.topK ?? DEFAULT_PACK_TOP_K,
      signal: options.signal,
    });

    const folderMaterials = MaterialRepository.listByFolder(folderId);
    const allFolderChunks = ContextRepository.listChunksByFolder(folderId);

    // 预统计每个材料的顶层标题大纲（用于 Tier 4 Manifest）
    const headingsByMaterial = new Map<string, string[]>();
    const chunkCountByMaterial = new Map<string, number>();
    for (const chunk of allFolderChunks) {
      chunkCountByMaterial.set(
        chunk.materialId,
        (chunkCountByMaterial.get(chunk.materialId) ?? 0) + 1,
      );
      if (chunk.headingPath) {
        const list = headingsByMaterial.get(chunk.materialId) ?? [];
        if (!list.includes(chunk.headingPath) && list.length < 4) {
          list.push(chunk.headingPath);
          headingsByMaterial.set(chunk.materialId, list);
        }
      }
    }

    // 预留少量 Token 给 Tier 4 未装入材料 Manifest（约 15%，上限 360 tokens，确保主召回区占绝对多数）
    const manifestReserve =
      folderMaterials.length > 0 && availableForContext >= 160
        ? Math.min(360, Math.max(48, Math.floor(availableForContext * 0.15)))
        : 0;
    const retrievedBudget = Math.max(0, availableForContext - manifestReserve);

    const packedBlocks: string[] = [];
    const selectedHits: HybridSearchHit[] = [];
    const selectedChunks: ContextPackManifestItem[] = [];
    const selectedMaterialIds = new Set<string>();
    const selectedChunkCountsByMaterial = new Map<string, number>();

    let usedRetrievedTokens = 0;
    let droppedChunkCount = 0;
    const separator = "\n\n---\n\n";
    const sepTokens = estimateTokens(separator);

    for (const hit of searchResult.hits) {
      const fullBlock = formatChunkBlock(hit, hit.text);
      const blockTokens = estimateTokens(fullBlock);
      const extraSep = packedBlocks.length > 0 ? sepTokens : 0;

      if (usedRetrievedTokens + extraSep + blockTokens <= retrievedBudget) {
        packedBlocks.push(fullBlock);
        usedRetrievedTokens += extraSep + blockTokens;
        selectedHits.push(hit);
        selectedMaterialIds.add(hit.materialId);
        selectedChunkCountsByMaterial.set(
          hit.materialId,
          (selectedChunkCountsByMaterial.get(hit.materialId) ?? 0) + 1,
        );
        selectedChunks.push({
          chunkId: hit.chunkId,
          materialId: hit.materialId,
          materialName: hit.materialName,
          chunkIndex: hit.chunkIndex,
          lineStart: hit.lineStart,
          lineEnd: hit.lineEnd,
          tokenCount: blockTokens,
          score: hit.score,
          citation: hit.citation,
        });
        continue;
      }

      // 若预算非常紧且一条都还没装入，对最高分切片做截断兜底，保留其 [cite:...] 锚点
      if (selectedHits.length === 0 && retrievedBudget >= 32) {
        const headerOnly = formatChunkBlock(hit, "");
        const headerTokens = estimateTokens(headerOnly);
        const bodyBudget = Math.max(12, retrievedBudget - headerTokens - 2);
        const truncatedBody = truncateTextToTokenBudget(hit.text, bodyBudget);
        if (truncatedBody) {
          const truncatedBlock = formatChunkBlock(hit, truncatedBody);
          const truncatedTokens = estimateTokens(truncatedBlock);
          if (truncatedTokens <= retrievedBudget) {
            packedBlocks.push(truncatedBlock);
            usedRetrievedTokens += truncatedTokens;
            selectedHits.push({ ...hit, text: truncatedBody, tokenCount: truncatedTokens });
            selectedMaterialIds.add(hit.materialId);
            selectedChunkCountsByMaterial.set(hit.materialId, 1);
            selectedChunks.push({
              chunkId: hit.chunkId,
              materialId: hit.materialId,
              materialName: hit.materialName,
              chunkIndex: hit.chunkIndex,
              lineStart: hit.lineStart,
              lineEnd: hit.lineEnd,
              tokenCount: truncatedTokens,
              score: hit.score,
              citation: hit.citation,
            });
            continue;
          }
        }
      }

      droppedChunkCount += 1;
    }

    // Tier 4：构建未装入/未完整装入材料的紧凑大纲清单
    const unpackedMaterials = folderMaterials.filter(
      (mat) => !selectedMaterialIds.has(mat.id),
    );
    const unpackedMaterialIds = unpackedMaterials.map((mat) => mat.id);

    const partiallyIncludedMaterials = folderMaterials.filter((mat) => {
      const selectedCnt = selectedChunkCountsByMaterial.get(mat.id) ?? 0;
      const totalCnt = chunkCountByMaterial.get(mat.id) ?? 0;
      return selectedCnt > 0 && totalCnt > selectedCnt;
    });

    const manifestBudget = Math.max(0, availableForContext - usedRetrievedTokens);
    let manifestSection = "";
    let usedManifestTokens = 0;

    if (
      manifestBudget >= 24 &&
      (unpackedMaterials.length > 0 || partiallyIncludedMaterials.length > 0)
    ) {
      const headerLine =
        "## Available Unpacked Materials (use builtin__context_search to drill down)";
      const lines: string[] = [headerLine];
      let currentTokens = estimateTokens(headerLine);

      for (const mat of unpackedMaterials) {
        const headings = headingsByMaterial.get(mat.id) ?? [];
        const totalChunks = chunkCountByMaterial.get(mat.id) ?? 0;
        const headingSummary =
          headings.length > 0 ? ` | headings: ${headings.join("; ")}` : "";
        const line = `- ${mat.name} [materialId=${mat.id}, chunks=${totalChunks}]${headingSummary}`;
        const lineTokens = estimateTokens(line);
        if (currentTokens + lineTokens > manifestBudget) {
          const omittedLine = `- ... (${unpackedMaterials.length - (lines.length - 1)} more unincluded materials)`;
          if (currentTokens + estimateTokens(omittedLine) <= manifestBudget) {
            lines.push(omittedLine);
            currentTokens += estimateTokens(omittedLine);
          }
          break;
        }
        lines.push(line);
        currentTokens += lineTokens;
      }

      for (const mat of partiallyIncludedMaterials) {
        const selectedCnt = selectedChunkCountsByMaterial.get(mat.id) ?? 0;
        const totalCnt = chunkCountByMaterial.get(mat.id) ?? 0;
        const line = `- ${mat.name} [materialId=${mat.id}, packed=${selectedCnt}/${totalCnt} chunks]`;
        const lineTokens = estimateTokens(line);
        if (currentTokens + lineTokens > manifestBudget) break;
        lines.push(line);
        currentTokens += lineTokens;
      }

      if (lines.length > 1) {
        manifestSection = lines.join("\n");
        usedManifestTokens = estimateTokens(manifestSection);
      }
    }

    const sections: string[] = [];
    if (packedBlocks.length > 0) {
      sections.push(packedBlocks.join(separator));
    }
    if (manifestSection) {
      sections.push(manifestSection);
    }

    const packedText = sections.join("\n\n");
    const usedTokens =
      fixedTokens + usedRetrievedTokens + usedManifestTokens;

    const manifest: ContextPackManifest = {
      folderId,
      query,
      tokenBudget,
      usedTokens,
      tierTokens: {
        system: systemTokens,
        memory: memoryTokens,
        history: historyTokens,
        retrieved: usedRetrievedTokens,
        manifest: usedManifestTokens,
      },
      selectedChunks,
      droppedChunkCount,
      unpackedMaterialIds,
      degradedMode: searchResult.degradedMode,
      createdAt: Date.now(),
    };

    return {
      packedText,
      hits: selectedHits,
      manifest,
    };
  }
}
