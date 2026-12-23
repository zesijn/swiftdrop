export interface ResumeCheckpoint {
  fileKey: string;
  name: string;
  relativePath: string;
  size: number;
  opfsFileName: string;
  ackedOffset: number;
  updatedAt: number;
}

const CHECKPOINT_STORAGE_KEY = 'swiftdrop:resume_checkpoints:v1';
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function readMap(): Record<string, ResumeCheckpoint> {
  try {
    const raw = localStorage.getItem(CHECKPOINT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, ResumeCheckpoint>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeMap(map: Record<string, ResumeCheckpoint>): void {
  try {
    localStorage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

async function deleteOpfsFile(opfsFileName: string): Promise<void> {
  if (!opfsFileName || typeof navigator.storage?.getDirectory !== 'function') return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(opfsFileName);
  } catch {
    // File may already be deleted
  }
}

export function listCheckpoints(): ResumeCheckpoint[] {
  return Object.values(readMap()).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function findCheckpoint(fileKey: string | undefined): ResumeCheckpoint | null {
  if (!fileKey) return null;
  const map = readMap();
  return map[fileKey] ?? null;
}

export function saveCheckpoint(entry: ResumeCheckpoint): void {
  const map = readMap();
  map[entry.fileKey] = entry;
  writeMap(map);
}

export async function removeCheckpoint(
  fileKey: string | undefined,
  deleteTempFile = true,
): Promise<void> {
  if (!fileKey) return;
  const map = readMap();
  const existing = map[fileKey];
  if (!existing) return;
  delete map[fileKey];
  writeMap(map);
  if (deleteTempFile) {
    await deleteOpfsFile(existing.opfsFileName);
  }
}

export async function clearAllCheckpoints(): Promise<number> {
  const map = readMap();
  const entries = Object.values(map);
  writeMap({});
  for (const entry of entries) {
    await deleteOpfsFile(entry.opfsFileName);
  }
  // Also sweep any orphaned swiftdrop_*.part files in OPFS
  if (typeof navigator.storage?.getDirectory === 'function') {
    try {
      const root = (await navigator.storage.getDirectory()) as FileSystemDirectoryHandle & {
        keys?: () => AsyncIterable<string>;
      };
      if (typeof root.keys === 'function') {
        for await (const name of root.keys()) {
          if (name.startsWith('swiftdrop_') && name.endsWith('.part')) {
            await root.removeEntry(name).catch(() => {});
          }
        }
      }
    } catch {
      // Ignore
    }
  }
  return entries.length;
}

export async function pruneExpiredCheckpoints(maxAgeMs = DEFAULT_TTL_MS): Promise<void> {
  const now = Date.now();
  const map = readMap();
  let changed = false;
  for (const [key, entry] of Object.entries(map)) {
    if (now - entry.updatedAt > maxAgeMs) {
      delete map[key];
      changed = true;
      await deleteOpfsFile(entry.opfsFileName);
    }
  }
  if (changed) {
    writeMap(map);
  }
}
