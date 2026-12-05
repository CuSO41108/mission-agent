import type { StateCreator } from "zustand";
import type {
  ContextIndexEvent,
  ContextPackManifest,
  ContextSearchHit,
  MaterialIndexStateRecord,
} from "@/types";

export interface FolderContextSearchState {
  query: string;
  hits: ContextSearchHit[];
  manifest?: ContextPackManifest;
  searchedAt: number;
}

export interface ContextSlice {
  indexStateByFolder: Record<string, MaterialIndexStateRecord[]>;
  searchResultsByFolder: Record<string, FolderContextSearchState | undefined>;
  indexingFolderIds: Record<string, boolean>;
  searchingFolderIds: Record<string, boolean>;
  contextErrorByFolder: Record<string, string | null>;

  loadFolderIndexState: (folderId: string) => Promise<MaterialIndexStateRecord[]>;
  reindexFolder: (folderId: string) => Promise<{ indexed: number; failed: number } | null>;
  searchFolderContext: (
    folderId: string,
    query: string,
    options?: { limit?: number; tokenBudget?: number },
  ) => Promise<{ hits: ContextSearchHit[]; manifest?: ContextPackManifest }>;
  clearFolderSearch: (folderId: string) => void;
  applyContextEvent: (event: ContextIndexEvent) => void;
}

function getBridge() {
  return typeof window !== "undefined" ? window.missionConsole : undefined;
}

export const createContextSlice: StateCreator<ContextSlice, [], [], ContextSlice> = (set, get) => ({
  indexStateByFolder: {},
  searchResultsByFolder: {},
  indexingFolderIds: {},
  searchingFolderIds: {},
  contextErrorByFolder: {},

  loadFolderIndexState: async (folderId) => {
    const api = getBridge();
    if (!api?.getFolderIndexState) return get().indexStateByFolder[folderId] ?? [];
    try {
      const records = await api.getFolderIndexState(folderId);
      set((state) => ({
        indexStateByFolder: { ...state.indexStateByFolder, [folderId]: records },
        contextErrorByFolder: { ...state.contextErrorByFolder, [folderId]: null },
      }));
      return records;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set((state) => ({
        contextErrorByFolder: { ...state.contextErrorByFolder, [folderId]: message },
      }));
      return get().indexStateByFolder[folderId] ?? [];
    }
  },

  reindexFolder: async (folderId) => {
    const api = getBridge();
    if (!api?.reindexFolder) {
      set((state) => ({
        contextErrorByFolder: { ...state.contextErrorByFolder, [folderId]: "索引服务不可用" },
      }));
      return null;
    }

    set((state) => ({
      indexingFolderIds: { ...state.indexingFolderIds, [folderId]: true },
      contextErrorByFolder: { ...state.contextErrorByFolder, [folderId]: null },
    }));

    try {
      const result = await api.reindexFolder(folderId);
      set((state) => ({
        indexingFolderIds: { ...state.indexingFolderIds, [folderId]: false },
      }));
      await get().loadFolderIndexState(folderId);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set((state) => ({
        indexingFolderIds: { ...state.indexingFolderIds, [folderId]: false },
        contextErrorByFolder: { ...state.contextErrorByFolder, [folderId]: message },
      }));
      return null;
    }
  },

  searchFolderContext: async (folderId, query, options) => {
    const trimmed = query.trim();
    if (!trimmed) {
      get().clearFolderSearch(folderId);
      return { hits: [] };
    }

    const api = getBridge();
    if (!api?.searchFolderContext) {
      return { hits: [] };
    }

    set((state) => ({
      searchingFolderIds: { ...state.searchingFolderIds, [folderId]: true },
      contextErrorByFolder: { ...state.contextErrorByFolder, [folderId]: null },
    }));

    try {
      const response = await api.searchFolderContext(folderId, trimmed, options);
      set((state) => ({
        searchingFolderIds: { ...state.searchingFolderIds, [folderId]: false },
        searchResultsByFolder: {
          ...state.searchResultsByFolder,
          [folderId]: {
            query: trimmed,
            hits: response.hits ?? [],
            manifest: response.manifest,
            searchedAt: Date.now(),
          },
        },
      }));
      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set((state) => ({
        searchingFolderIds: { ...state.searchingFolderIds, [folderId]: false },
        contextErrorByFolder: { ...state.contextErrorByFolder, [folderId]: message },
      }));
      return { hits: [] };
    }
  },

  clearFolderSearch: (folderId) => {
    set((state) => {
      const next = { ...state.searchResultsByFolder };
      delete next[folderId];
      return { searchResultsByFolder: next };
    });
  },

  applyContextEvent: (event) => {
    if (event.type === "folder_reindex_started") {
      set((state) => ({
        indexingFolderIds: { ...state.indexingFolderIds, [event.folderId]: true },
      }));
      return;
    }

    if (event.type === "folder_reindex_finished") {
      set((state) => ({
        indexingFolderIds: { ...state.indexingFolderIds, [event.folderId]: false },
      }));
      void get().loadFolderIndexState(event.folderId);
      return;
    }

    if (event.type === "material_index_updated") {
      set((state) => {
        const current = state.indexStateByFolder[event.folderId] ?? [];
        const idx = current.findIndex((item) => item.materialId === event.materialId);
        const updatedRecord: MaterialIndexStateRecord =
          idx >= 0
            ? {
                ...current[idx],
                status: event.status,
                chunkCount: event.chunkCount,
                error: event.error ?? null,
                lastIndexedAt: event.status === "ready" ? event.timestamp : current[idx].lastIndexedAt,
              }
            : {
                materialId: event.materialId,
                folderId: event.folderId,
                contentHash: null,
                mtimeMs: null,
                byteSize: null,
                parserVersion: 1,
                chunkCount: event.chunkCount,
                status: event.status,
                error: event.error ?? null,
                lastIndexedAt: event.status === "ready" ? event.timestamp : null,
              };
        const nextList =
          idx >= 0
            ? current.map((item, i) => (i === idx ? updatedRecord : item))
            : [...current, updatedRecord];
        return {
          indexStateByFolder: {
            ...state.indexStateByFolder,
            [event.folderId]: nextList,
          },
        };
      });
    }
  },
});
