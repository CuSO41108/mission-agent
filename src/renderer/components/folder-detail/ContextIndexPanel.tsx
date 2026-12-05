import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Database,
  FileText,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useMissionStore } from "@/store/useMissionStore";
import { usePreferences } from "@/i18n";
import { cn } from "@/lib/utils";
import type { ContextSearchHit } from "@/types";

interface ContextIndexPanelProps {
  folderId: string;
  materialCount: number;
}

function formatLineRange(hit: ContextSearchHit): string | null {
  if (hit.lineStart && hit.lineEnd) {
    return hit.lineStart === hit.lineEnd
      ? `L${hit.lineStart}`
      : `L${hit.lineStart}-L${hit.lineEnd}`;
  }
  if (hit.lineStart) return `L${hit.lineStart}`;
  return null;
}

function sourceLabel(source: ContextSearchHit["source"]): string {
  switch (source) {
    case "hybrid":
      return "HYBRID";
    case "fts_trigram":
      return "FTS·TRI";
    case "fts_uni":
      return "FTS·UNI";
    case "vector":
      return "VECTOR";
    case "like_fallback":
      return "LIKE";
  }
}

export default function ContextIndexPanel({ folderId, materialCount }: ContextIndexPanelProps) {
  const { text: t } = usePreferences();
  const rawIndexStates = useMissionStore((s) => s.indexStateByFolder[folderId]);
  const indexStates = useMemo(() => rawIndexStates ?? [], [rawIndexStates]);
  const searchState = useMissionStore((s) => s.searchResultsByFolder[folderId]);
  const isIndexing = useMissionStore((s) => Boolean(s.indexingFolderIds[folderId]));
  const isSearching = useMissionStore((s) => Boolean(s.searchingFolderIds[folderId]));
  const contextError = useMissionStore((s) => s.contextErrorByFolder[folderId]);
  const loadFolderIndexState = useMissionStore((s) => s.loadFolderIndexState);
  const reindexFolder = useMissionStore((s) => s.reindexFolder);
  const searchFolderContext = useMissionStore((s) => s.searchFolderContext);
  const clearFolderSearch = useMissionStore((s) => s.clearFolderSearch);

  const [query, setQuery] = useState(searchState?.query ?? "");
  const [reindexNotice, setReindexNotice] = useState<string | null>(null);
  const [copiedChunkId, setCopiedChunkId] = useState<string | null>(null);
  const [expandedChunkIds, setExpandedChunkIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    void loadFolderIndexState(folderId);
  }, [folderId, materialCount, loadFolderIndexState]);

  useEffect(() => {
    setQuery(searchState?.query ?? "");
  }, [folderId, searchState?.query]);

  const summary = useMemo(() => {
    let ready = 0;
    let indexing = 0;
    let stale = 0;
    let missing = 0;
    let failed = 0;
    let totalChunks = 0;

    for (const item of indexStates) {
      totalChunks += item.chunkCount ?? 0;
      if (item.status === "ready") ready += 1;
      else if (item.status === "indexing" || item.status === "pending") indexing += 1;
      else if (item.status === "stale") stale += 1;
      else if (item.status === "missing") missing += 1;
      else if (item.status === "failed") failed += 1;
    }

    return { ready, indexing, stale, missing, failed, totalChunks };
  }, [indexStates]);

  const handleReindex = async () => {
    setReindexNotice(null);
    const result = await reindexFolder(folderId);
    if (!result) return;
    setReindexNotice(
      t(
        `重建完成：已索引 ${result.indexed} 份，失败 ${result.failed} 份`,
        `Reindexed ${result.indexed} material(s), ${result.failed} failed`,
      ),
    );
  };

  const handleSearch = async (event: FormEvent) => {
    event.preventDefault();
    if (!query.trim()) {
      clearFolderSearch(folderId);
      return;
    }
    await searchFolderContext(folderId, query, { limit: 8 });
  };

  const handleClearSearch = () => {
    setQuery("");
    clearFolderSearch(folderId);
  };

  const copyCitation = async (hit: ContextSearchHit) => {
    try {
      await navigator.clipboard.writeText(hit.citation);
      setCopiedChunkId(hit.chunkId);
      window.setTimeout(() => {
        setCopiedChunkId((current) => (current === hit.chunkId ? null : current));
      }, 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const toggleExpandHit = (chunkId: string) => {
    setExpandedChunkIds((prev) => ({ ...prev, [chunkId]: !prev[chunkId] }));
  };

  const hits = searchState?.hits ?? [];
  const hasSearched = Boolean(searchState);

  return (
    <section className="panel shrink-0 overflow-hidden">
      {/* Top Status Strip */}
      <div className="px-3.5 py-2.5 border-b border-obsidian-700 bg-obsidian-850/50 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Database className="w-3.5 h-3.5 text-phosphor-400 shrink-0" strokeWidth={1.75} />
          <h3 className="font-display text-[11px] font-semibold text-ink">
            {t("上下文索引与混合检索", "Context Index & Hybrid Search")}
          </h3>
          <div className="flex items-center gap-1.5 text-[10px] data-mono flex-wrap">
            <span className="px-1.5 py-0.5 rounded bg-jade/10 text-jade border border-jade/25">
              {summary.ready} {t("就绪", "ready")}
            </span>
            {(summary.indexing > 0 || isIndexing) && (
              <span className="px-1.5 py-0.5 rounded bg-phosphor-400/10 text-phosphor-500 border border-phosphor-400/25 inline-flex items-center gap-1">
                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                {summary.indexing || 1} {t("索引中", "indexing")}
              </span>
            )}
            {summary.stale > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-500 border border-amber-500/30">
                {summary.stale} {t("待更新", "stale")}
              </span>
            )}
            {summary.missing > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-coral/10 text-coral border border-coral/30">
                {summary.missing} {t("缺失", "missing")}
              </span>
            )}
            {summary.failed > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-coral/10 text-coral border border-coral/30">
                {summary.failed} {t("失败", "failed")}
              </span>
            )}
            <span className="text-ink-faint">
              · {summary.totalChunks} {t("切片", "chunks")}
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void handleReindex()}
          disabled={isIndexing}
          className="btn-ghost py-1 px-2 text-[10px] disabled:opacity-40"
        >
          <RefreshCw className={cn("w-3 h-3", isIndexing && "animate-spin")} />
          {isIndexing ? t("索引中…", "Indexing…") : t("重建索引", "Reindex")}
        </button>
      </div>

      {/* Inline Hybrid Search Bar */}
      <div className="p-3 space-y-2.5">
        <form onSubmit={(e) => void handleSearch(e)} className="flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Search className="w-3.5 h-3.5 text-ink-faint absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t(
                "在当前任务舱材料中进行混合语义 / 关键词检索…",
                "Hybrid semantic & keyword search across folder materials…",
              )}
              className="input pl-8 pr-7 py-1.5 text-[11px]"
            />
            {query && (
              <button
                type="button"
                onClick={handleClearSearch}
                title={t("清空检索", "Clear search")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          <button
            type="submit"
            disabled={isSearching || !query.trim()}
            className="btn-phosphor py-1.5 px-3 text-[11px] shrink-0 disabled:opacity-40"
          >
            {isSearching ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Sparkles className="w-3 h-3" />
            )}
            {t("检索", "Search")}
          </button>
        </form>

        {reindexNotice && (
          <p className="text-[10px] text-jade data-mono">{reindexNotice}</p>
        )}

        {contextError && (
          <div className="rounded border border-coral/35 bg-coral/10 px-2.5 py-1.5 text-[10px] text-coral flex items-center gap-1.5">
            <AlertTriangle className="w-3 h-3 shrink-0" />
            <span className="truncate">{contextError}</span>
          </div>
        )}

        {/* Search Results */}
        {hasSearched && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[10px] data-mono text-ink-faint">
              <span>
                {t(`命中 ${hits.length} 条切片`, `${hits.length} hit(s)`)}
                {searchState?.manifest
                  ? ` · ${searchState.manifest.usedTokens}/${searchState.manifest.tokenBudget} tok`
                  : ""}
                {searchState?.manifest?.degradedMode
                  ? ` · ${searchState.manifest.degradedMode}`
                  : ""}
              </span>
              <button
                type="button"
                onClick={handleClearSearch}
                className="text-ink-faint hover:text-ink"
              >
                {t("收起结果", "Clear")}
              </button>
            </div>

            {hits.length === 0 ? (
              <p className="text-[11px] text-ink-faint py-2 text-center border border-dashed border-obsidian-700 rounded">
                {t(
                  "未检索到匹配切片。请确认材料已完成索引或尝试换个关键词。",
                  "No matching chunks found. Ensure materials are indexed or try another query.",
                )}
              </p>
            ) : (
              <div className="max-h-56 overflow-y-auto space-y-1.5 pr-0.5">
                {hits.map((hit) => {
                  const lineRange = formatLineRange(hit);
                  const expanded = Boolean(expandedChunkIds[hit.chunkId]);
                  const copied = copiedChunkId === hit.chunkId;

                  return (
                    <div
                      key={hit.chunkId}
                      className="rounded border border-obsidian-700 bg-obsidian-850/50 p-2.5 space-y-1.5 hover:border-phosphor-400/40 transition-colors"
                    >
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="px-1.5 py-0.5 rounded bg-phosphor-400/12 border border-phosphor-400/30 text-[9px] data-mono font-semibold text-phosphor-500">
                          {hit.score.toFixed(3)}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-obsidian-800 border border-obsidian-700 text-[9px] data-mono text-ink-faint">
                          {sourceLabel(hit.source)}
                        </span>
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-ink truncate max-w-[180px]">
                          <FileText className="w-3 h-3 text-ink-faint shrink-0" />
                          <span className="truncate" title={hit.materialName}>
                            {hit.materialName}
                          </span>
                        </span>
                        {lineRange && (
                          <span className="text-[9px] data-mono text-amber-500 font-medium">
                            {lineRange}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => void copyCitation(hit)}
                          title={t("复制引用锚点", "Copy citation anchor")}
                          className="ml-auto inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-obsidian-700 bg-obsidian-800 text-[9px] data-mono text-ink-muted hover:text-phosphor-500 hover:border-phosphor-400/40 transition-colors"
                        >
                          {copied ? (
                            <Check className="w-2.5 h-2.5 text-jade" />
                          ) : (
                            <Copy className="w-2.5 h-2.5" />
                          )}
                          <span>{hit.citation}</span>
                        </button>
                      </div>

                      {hit.headingPath && (
                        <p className="text-[10px] data-mono text-ink-faint truncate" title={hit.headingPath}>
                          § {hit.headingPath}
                        </p>
                      )}

                      <p
                        onClick={() => toggleExpandHit(hit.chunkId)}
                        className={cn(
                          "text-[11px] text-ink-muted leading-relaxed cursor-pointer whitespace-pre-wrap break-words",
                          !expanded && "line-clamp-3",
                        )}
                      >
                        {hit.text}
                      </p>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
