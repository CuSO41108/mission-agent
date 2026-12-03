// Folder File Watcher · 目录聚合 fs.watch + 500ms 防抖增量监听
// 替代 30s IPC 轮询，文件修改自动触发增量索引，删除/重命名即时标记 missing
// 零 Electron 依赖

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ContextRepository } from "../repositories/contextRepository";
import { MaterialRepository } from "../repositories/materialRepository";
import type { Material } from "../../shared/types";
import type { ContextIndexEvent } from "../../shared/types/runtime";
import { resolveLocalFilePath, type ContextIngestor } from "./ingestor";

export interface FolderFileWatcherOptions {
  ingestor: ContextIngestor;
  /** 单文件防抖毫秒数，默认 500ms */
  debounceMs?: number;
  onEvent?: (event: ContextIndexEvent) => void;
  onError?: (error: Error, context: { dir?: string; filePath?: string }) => void;
}

interface WatchedMaterialEntry {
  folderId: string;
  materialId: string;
  filePath: string;
  dirPath: string;
  fileKey: string;
  dirKey: string;
}

const DEFAULT_DEBOUNCE_MS = 500;

function normalizePathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export class FolderFileWatcher {
  private readonly ingestor: ContextIngestor;
  private readonly debounceMs: number;
  private readonly onEvent?: (event: ContextIndexEvent) => void;
  private readonly onError?: (error: Error, context: { dir?: string; filePath?: string }) => void;

  /** folderId -> 该任务舱下被监听的本地材料列表 */
  private readonly folderEntries = new Map<string, WatchedMaterialEntry[]>();
  /** fileKey -> 关联的材料列表（不同任务舱可能引用同一本地文件） */
  private readonly entriesByFileKey = new Map<string, WatchedMaterialEntry[]>();
  /** dirKey -> 该目录下被监听的 fileKey 集合 */
  private readonly fileKeysByDirKey = new Map<string, Set<string>>();
  /** dirKey -> fs.FSWatcher */
  private readonly dirWatchers = new Map<string, fs.FSWatcher>();
  /** fileKey -> 防抖定时器 */
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private closed = false;

  constructor(options: FolderFileWatcherOptions) {
    this.ingestor = options.ingestor;
    this.debounceMs = Math.max(50, Math.floor(options.debounceMs ?? DEFAULT_DEBOUNCE_MS));
    this.onEvent = options.onEvent;
    this.onError = options.onError;
  }

  /**
   * 启动或刷新单个任务舱的本地材料文件监听。
   * 按父目录聚合 fs.watch，仅对实际存在的目录打开句柄。
   */
  watchFolder(folderId: string, materials?: Material[]): void {
    if (this.closed) return;

    // 先移除旧登记（不提前关闭仍会被复用目录的 watcher，统一在 reconcile 中清理）
    const prevEntries = this.folderEntries.get(folderId) ?? [];
    for (const prev of prevEntries) {
      this.detachEntryFromIndexes(prev);
    }

    const sourceMaterials = materials ?? MaterialRepository.listByFolder(folderId);
    const nextEntries: WatchedMaterialEntry[] = [];

    for (const material of sourceMaterials) {
      const filePath = resolveLocalFilePath(material);
      if (!filePath) continue;
      const resolvedFile = path.resolve(filePath);
      const dirPath = path.dirname(resolvedFile);
      const entry: WatchedMaterialEntry = {
        folderId,
        materialId: material.id,
        filePath: resolvedFile,
        dirPath,
        fileKey: normalizePathKey(resolvedFile),
        dirKey: normalizePathKey(dirPath),
      };
      nextEntries.push(entry);
      this.attachEntryToIndexes(entry);
    }

    if (nextEntries.length > 0) {
      this.folderEntries.set(folderId, nextEntries);
    } else {
      this.folderEntries.delete(folderId);
    }

    this.reconcileDirectoryWatchers();
  }

  /**
   * 停止单个任务舱的文件监听，并自动释放不再被任何任务舱使用的目录句柄。
   */
  unwatchFolder(folderId: string): void {
    const entries = this.folderEntries.get(folderId);
    if (!entries) return;

    this.folderEntries.delete(folderId);
    for (const entry of entries) {
      this.detachEntryFromIndexes(entry);
      // 若该文件不再被任何任务舱监听，清理其防抖定时器
      if (!this.entriesByFileKey.has(entry.fileKey)) {
        const timer = this.debounceTimers.get(entry.fileKey);
        if (timer) {
          clearTimeout(timer);
          this.debounceTimers.delete(entry.fileKey);
        }
      }
    }

    this.reconcileDirectoryWatchers();
  }

  /**
   * 停止所有监听并释放全部 OS watcher 与定时器（应用退出时调用）
   */
  stopAll(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    for (const watcher of this.dirWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore close error
      }
    }
    this.dirWatchers.clear();
    this.folderEntries.clear();
    this.entriesByFileKey.clear();
    this.fileKeysByDirKey.clear();
  }

  close(): void {
    this.closed = true;
    this.stopAll();
  }

  getWatchedFolderIds(): string[] {
    return Array.from(this.folderEntries.keys());
  }

  getWatchedDirectoryCount(): number {
    return this.dirWatchers.size;
  }

  private attachEntryToIndexes(entry: WatchedMaterialEntry): void {
    const fileList = this.entriesByFileKey.get(entry.fileKey) ?? [];
    fileList.push(entry);
    this.entriesByFileKey.set(entry.fileKey, fileList);

    let dirSet = this.fileKeysByDirKey.get(entry.dirKey);
    if (!dirSet) {
      dirSet = new Set<string>();
      this.fileKeysByDirKey.set(entry.dirKey, dirSet);
    }
    dirSet.add(entry.fileKey);
  }

  private detachEntryFromIndexes(entry: WatchedMaterialEntry): void {
    const fileList = this.entriesByFileKey.get(entry.fileKey);
    if (fileList) {
      const remaining = fileList.filter(
        (item) => !(item.folderId === entry.folderId && item.materialId === entry.materialId),
      );
      if (remaining.length > 0) {
        this.entriesByFileKey.set(entry.fileKey, remaining);
      } else {
        this.entriesByFileKey.delete(entry.fileKey);
        const dirSet = this.fileKeysByDirKey.get(entry.dirKey);
        if (dirSet) {
          dirSet.delete(entry.fileKey);
          if (dirSet.size === 0) {
            this.fileKeysByDirKey.delete(entry.dirKey);
          }
        }
      }
    }
  }

  private reconcileDirectoryWatchers(): void {
    // 1. 关闭已无监听文件的目录 watcher
    for (const [dirKey, watcher] of this.dirWatchers.entries()) {
      const activeFiles = this.fileKeysByDirKey.get(dirKey);
      if (!activeFiles || activeFiles.size === 0) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        this.dirWatchers.delete(dirKey);
      }
    }

    // 2. 为新出现的目录创建 fs.watch
    for (const [dirKey, fileKeys] of this.fileKeysByDirKey.entries()) {
      if (fileKeys.size === 0 || this.dirWatchers.has(dirKey)) continue;
      const sampleFileKey = fileKeys.values().next().value as string | undefined;
      if (!sampleFileKey) continue;
      const sampleEntry = this.entriesByFileKey.get(sampleFileKey)?.[0];
      if (!sampleEntry) continue;

      const dirPath = sampleEntry.dirPath;
      try {
        if (!fs.existsSync(dirPath)) continue;
        const watcher = fs.watch(dirPath, { persistent: false }, (_eventType, filename) => {
          this.handleDirectoryEvent(dirKey, dirPath, filename ? String(filename) : null);
        });
        watcher.on("error", (err) => {
          this.onError?.(err instanceof Error ? err : new Error(String(err)), { dir: dirPath });
          try {
            watcher.close();
          } catch {
            // ignore
          }
          if (this.dirWatchers.get(dirKey) === watcher) {
            this.dirWatchers.delete(dirKey);
          }
        });
        this.dirWatchers.set(dirKey, watcher);
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)), { dir: dirPath });
      }
    }
  }

  private handleDirectoryEvent(dirKey: string, dirPath: string, filename: string | null): void {
    if (this.closed) return;

    if (filename) {
      const targetPath = path.resolve(dirPath, filename);
      const fileKey = normalizePathKey(targetPath);
      if (this.entriesByFileKey.has(fileKey)) {
        this.scheduleFileCheck(fileKey);
      }
      return;
    }

    // 部分平台未返回具体文件名时，对该目录下所有登记文件安排防抖检查
    const fileKeys = this.fileKeysByDirKey.get(dirKey);
    if (!fileKeys) return;
    for (const fileKey of fileKeys) {
      this.scheduleFileCheck(fileKey);
    }
  }

  private scheduleFileCheck(fileKey: string): void {
    const existingTimer = this.debounceTimers.get(fileKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(fileKey);
      void this.processFileChange(fileKey);
    }, this.debounceMs);
    this.debounceTimers.set(fileKey, timer);
  }

  private async processFileChange(fileKey: string): Promise<void> {
    if (this.closed) return;
    const entries = this.entriesByFileKey.get(fileKey);
    if (!entries || entries.length === 0) return;

    const targetPath = entries[0].filePath;
    let existsAsFile = false;
    try {
      const stat = await fsp.stat(targetPath);
      existsAsFile = stat.isFile();
    } catch {
      existsAsFile = false;
    }

    if (!existsAsFile) {
      for (const entry of entries) {
        const errMsg = `本地文件已被移除或重命名：${entry.filePath}`;
        ContextRepository.markMissing(entry.materialId, errMsg, entry.folderId);
        const state = ContextRepository.getByMaterial(entry.materialId);
        this.onEvent?.({
          type: "material_index_updated",
          folderId: entry.folderId,
          materialId: entry.materialId,
          status: "missing",
          chunkCount: state?.chunkCount ?? 0,
          error: errMsg,
          timestamp: Date.now(),
        });
      }
      return;
    }

    for (const entry of entries) {
      if (this.closed) return;
      try {
        ContextRepository.markStale(entry.materialId, entry.folderId);
        await this.ingestor.indexMaterial(entry.materialId);
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)), {
          filePath: entry.filePath,
        });
      }
    }
  }
}
