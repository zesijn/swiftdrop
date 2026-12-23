import type { FileManifestItem, FileSliceSource, FileStreamSink } from '@swiftdrop/core';
import {
  isTauriNative,
  nativeFinalizeFile,
  nativeReadSlice,
  nativeRemoveFile,
  nativeResolveSavePath,
  nativeWriteChunk,
} from './native';
import { findCheckpoint, removeCheckpoint, saveCheckpoint } from './resumeStore';

export interface SavedFileResult {
  transferId: string;
  fileIndex: number;
  name: string;
  relativePath: string;
  size: number;
  mimeType: string;
  savedDirectlyToDir: boolean;
  downloadUrl?: string;
}

export function fileToSliceSource(file: File, relativePath?: string): FileSliceSource {
  const path = relativePath || file.webkitRelativePath || file.name;
  return {
    name: file.name,
    relativePath: path,
    size: file.size,
    mimeType: file.type || 'application/octet-stream',
    lastModified: file.lastModified || Date.now(),
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      const ab = await file.slice(start, end).arrayBuffer();
      return new Uint8Array(ab);
    },
  };
}

export function inputFilesToSources(fileList: FileList | File[]): FileSliceSource[] {
  const arr = Array.from(fileList);
  return arr.map((f) => fileToSliceSource(f, f.webkitRelativePath || f.name));
}

interface WebKitEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (cb: (file: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: WebKitEntry[]) => void, err?: (e: unknown) => void) => void;
  };
}

async function readAllDirectoryEntries(entry: WebKitEntry): Promise<WebKitEntry[]> {
  const reader = entry.createReader?.();
  if (!reader) return [];
  const all: WebKitEntry[] = [];
  while (true) {
    const batch = await new Promise<WebKitEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function traverseEntry(entry: WebKitEntry, prefix: string): Promise<FileSliceSource[]> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject);
    });
    const rel = prefix ? `${prefix}/${file.name}` : file.name;
    return [fileToSliceSource(file, rel)];
  }
  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry);
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const results: FileSliceSource[] = [];
    for (const child of children) {
      const nested = await traverseEntry(child, nextPrefix);
      results.push(...nested);
    }
    return results;
  }
  return [];
}

export async function extractDroppedSources(
  dataTransfer: DataTransfer,
): Promise<FileSliceSource[]> {
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const sources: FileSliceSource[] = [];

  const hasWebkitEntry = items.some(
    (item) => typeof (item as unknown as { webkitGetAsEntry?: unknown }).webkitGetAsEntry === 'function',
  );

  if (hasWebkitEntry) {
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = (
        item as unknown as { webkitGetAsEntry?: () => WebKitEntry | null }
      ).webkitGetAsEntry?.();
      if (entry) {
        const extracted = await traverseEntry(entry, '');
        sources.push(...extracted);
      }
    }
    if (sources.length > 0) return sources;
  }

  return inputFilesToSources(dataTransfer.files);
}

export function supportsDirectoryPicker(): boolean {
  return typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

export async function pickSaveDirectory(): Promise<FileSystemDirectoryHandle | null> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
    }
  ).showDirectoryPicker;
  if (!picker) return null;
  try {
    return await picker({ mode: 'readwrite' });
  } catch {
    return null;
  }
}

function sanitizePathSegments(relativePath: string): string[] {
  return relativePath
    .split(/[/\\]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
}

function triggerBrowserDownload(url: string, filename: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * Creates a streaming disk-backed FileStreamSink with cross-refresh OPFS resume support:
 * 1. If user chose a target directory (File System Access API), writes directly to nested folders on disk.
 * 2. Otherwise uses OPFS streaming writes + persistent checkpoint tracking so GB-scale files never blow up RAM
 *    and can resume from their exact byte offset even after a full page refresh or prolonged outage.
 * 3. Falls back safely to in-memory Blob chunks if OPFS writable streams are unavailable.
 */
export async function createBrowserReceiveSink(
  transferId: string,
  meta: FileManifestItem,
  options: {
    targetDirectory: FileSystemDirectoryHandle | null;
    autoDownload: boolean;
    onFileSaved: (saved: SavedFileResult) => void;
    onCheckpointsChanged?: () => void;
  },
): Promise<FileStreamSink> {
  // Strategy 0: Native App (macOS / Windows / Android / iOS via Tauri Rust direct disk streaming)
  if (isTauriNative()) {
    const existingCp = findCheckpoint(meta.fileKey);
    const token =
      existingCp?.opfsFileName ||
      `${transferId}_${meta.index}`.replace(/[^a-zA-Z0-9_-]/g, '');
    const target = await nativeResolveSavePath(meta.relativePath || meta.name, token);
    const initialOffset =
      existingCp &&
      existingCp.ackedOffset > 0 &&
      existingCp.ackedOffset < meta.size &&
      target.existingSize >= existingCp.ackedOffset
        ? existingCp.ackedOffset
        : 0;

    return {
      initialOffset,
      async readExistingSlice(start, end) {
        return nativeReadSlice(target.tempPath, start, end);
      },
      async writeAt(offset, data) {
        await nativeWriteChunk(target.tempPath, offset, data);
      },
      async checkpoint(offset) {
        if (!meta.fileKey || offset <= 0 || offset >= meta.size) return;
        saveCheckpoint({
          fileKey: meta.fileKey,
          name: meta.name,
          relativePath: meta.relativePath,
          size: meta.size,
          opfsFileName: token,
          ackedOffset: offset,
          updatedAt: Date.now(),
        });
        options.onCheckpointsChanged?.();
      },
      async finalize(finalMeta) {
        await nativeFinalizeFile(target.tempPath, target.finalPath);
        await removeCheckpoint(meta.fileKey, false);
        options.onCheckpointsChanged?.();
        options.onFileSaved({
          transferId,
          fileIndex: finalMeta.index,
          name: finalMeta.name,
          relativePath: finalMeta.relativePath,
          size: finalMeta.size,
          mimeType: finalMeta.mimeType,
          savedDirectlyToDir: true,
        });
      },
      async abort() {
        await nativeRemoveFile(target.tempPath).catch(() => {});
        await removeCheckpoint(meta.fileKey, false);
        options.onCheckpointsChanged?.();
      },
    };
  }

  // Strategy 1: Direct streaming to user-selected directory (supports full nested folder trees)
  if (options.targetDirectory) {
    try {
      const segments = sanitizePathSegments(meta.relativePath || meta.name);
      const fileName = segments.pop() || meta.name || `file-${meta.index}`;
      let dir = options.targetDirectory;
      for (const seg of segments) {
        dir = await dir.getDirectoryHandle(seg, { create: true });
      }
      const fileHandle = await dir.getFileHandle(fileName, { create: true });
      const writable = await fileHandle.createWritable();

      return {
        async writeAt(offset, data) {
          await writable.write({ type: 'write', position: offset, data: data as Uint8Array<ArrayBuffer> });
        },
        async finalize(finalMeta) {
          await writable.close();
          options.onFileSaved({
            transferId,
            fileIndex: finalMeta.index,
            name: finalMeta.name,
            relativePath: finalMeta.relativePath,
            size: finalMeta.size,
            mimeType: finalMeta.mimeType,
            savedDirectlyToDir: true,
          });
        },
        async abort() {
          try {
            await writable.abort();
          } catch {
            // Ignore
          }
        },
      };
    } catch {
      // Fall through to OPFS / memory fallback
    }
  }

  // Strategy 2: OPFS streaming disk buffer with cross-refresh resumable checkpoints
  if (typeof navigator.storage?.getDirectory === 'function') {
    try {
      const opfsRoot = await navigator.storage.getDirectory();
      const existingCp = findCheckpoint(meta.fileKey);
      let tempName = `swiftdrop_${transferId}_${meta.index}.part`;
      let initialOffset = 0;

      if (existingCp && existingCp.ackedOffset > 0 && existingCp.ackedOffset < meta.size) {
        try {
          const existingHandle = await opfsRoot.getFileHandle(existingCp.opfsFileName, {
            create: false,
          });
          const existingFile = await existingHandle.getFile();
          if (existingFile.size >= existingCp.ackedOffset) {
            tempName = existingCp.opfsFileName;
            initialOffset = existingCp.ackedOffset;
          }
        } catch {
          // Existing temp file missing; start fresh cleanly
          await removeCheckpoint(meta.fileKey, false);
        }
      }

      const opfsFile = await opfsRoot.getFileHandle(tempName, { create: true });
      if (typeof opfsFile.createWritable === 'function') {
        // Keep existing data when resuming from a persistent OPFS checkpoint
        const writable = await opfsFile.createWritable({ keepExistingData: initialOffset > 0 });

        return {
          initialOffset,
          async readExistingSlice(start, end) {
            const fileObj = await opfsFile.getFile();
            const ab = await fileObj.slice(start, end).arrayBuffer();
            return new Uint8Array(ab);
          },
          async writeAt(offset, data) {
            await writable.write({
              type: 'write',
              position: offset,
              data: data as Uint8Array<ArrayBuffer>,
            });
          },
          async checkpoint(offset) {
            if (!meta.fileKey || offset <= 0 || offset >= meta.size) return;
            saveCheckpoint({
              fileKey: meta.fileKey,
              name: meta.name,
              relativePath: meta.relativePath,
              size: meta.size,
              opfsFileName: tempName,
              ackedOffset: offset,
              updatedAt: Date.now(),
            });
            options.onCheckpointsChanged?.();
          },
          async finalize(finalMeta) {
            await writable.close();
            await removeCheckpoint(meta.fileKey, false);
            options.onCheckpointsChanged?.();
            const fileObj = await opfsFile.getFile();
            const url = URL.createObjectURL(fileObj);
            if (options.autoDownload) {
              triggerBrowserDownload(url, finalMeta.name);
            }
            options.onFileSaved({
              transferId,
              fileIndex: finalMeta.index,
              name: finalMeta.name,
              relativePath: finalMeta.relativePath,
              size: finalMeta.size,
              mimeType: finalMeta.mimeType,
              savedDirectlyToDir: false,
              downloadUrl: url,
            });
          },
          async abort() {
            try {
              await writable.abort();
            } catch {
              // Ignore
            }
            try {
              await opfsRoot.removeEntry(tempName);
            } catch {
              // Ignore
            }
            await removeCheckpoint(meta.fileKey, true);
            options.onCheckpointsChanged?.();
          },
        };
      }
    } catch {
      // Fall through to Blob chunk strategy
    }
  }

  // Strategy 3: In-memory Blob chunks fallback
  const chunks: Array<{ offset: number; data: Uint8Array }> = [];
  return {
    async writeAt(offset, data) {
      chunks.push({ offset, data: data.slice() });
    },
    async finalize(finalMeta) {
      chunks.sort((a, b) => a.offset - b.offset);
      const blob = new Blob(
        chunks.map((c) => c.data as Uint8Array<ArrayBuffer>),
        { type: finalMeta.mimeType || 'application/octet-stream' },
      );
      const url = URL.createObjectURL(blob);
      if (options.autoDownload) {
        triggerBrowserDownload(url, finalMeta.name);
      }
      options.onFileSaved({
        transferId,
        fileIndex: finalMeta.index,
        name: finalMeta.name,
        relativePath: finalMeta.relativePath,
        size: finalMeta.size,
        mimeType: finalMeta.mimeType,
        savedDirectlyToDir: false,
        downloadUrl: url,
      });
    },
    async abort() {
      chunks.length = 0;
    },
  };
}
