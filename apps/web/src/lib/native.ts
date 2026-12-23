import { base64ToBytes, bytesToBase64 } from '@swiftdrop/core';

export interface NativeEnvInfo {
  platform: 'macos' | 'windows' | 'android' | 'ios' | 'linux';
  hostname: string;
  downloadDir: string;
}

export interface ResolvedSaveTarget {
  tempPath: string;
  finalPath: string;
  existingSize: number;
}

interface TauriGlobal {
  core?: {
    invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  };
}

export const DEFAULT_CLOUD_SIGNALING_URL = 'wss://swiftdrop.zhangensu0813.workers.dev/ws';
const CUSTOM_SERVER_STORAGE_KEY = 'swiftdrop:signaling_url:v1';

export function isTauriNative(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { __TAURI__?: TauriGlobal; __TAURI_INTERNALS__?: unknown };
  return Boolean(w.__TAURI__?.core?.invoke || w.__TAURI_INTERNALS__);
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const w = window as unknown as {
    __TAURI__?: TauriGlobal;
    __TAURI_INTERNALS__?: { invoke?: <R>(cmd: string, args?: Record<string, unknown>) => Promise<R> };
  };
  if (w.__TAURI__?.core?.invoke) {
    return w.__TAURI__.core.invoke<T>(cmd, args);
  }
  if (w.__TAURI_INTERNALS__?.invoke) {
    return w.__TAURI_INTERNALS__.invoke<T>(cmd, args);
  }
  throw new Error('Not running inside Tauri native runtime');
}

export function getSavedCustomSignalingUrl(): string {
  try {
    return localStorage.getItem(CUSTOM_SERVER_STORAGE_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function saveCustomSignalingUrl(url: string): void {
  try {
    const trimmed = url.trim();
    if (!trimmed) {
      localStorage.removeItem(CUSTOM_SERVER_STORAGE_KEY);
    } else {
      localStorage.setItem(CUSTOM_SERVER_STORAGE_KEY, trimmed);
    }
  } catch {
    // Ignore storage errors
  }
}

export async function getNativeEnv(): Promise<NativeEnvInfo | null> {
  if (!isTauriNative()) return null;
  try {
    return await tauriInvoke<NativeEnvInfo>('get_native_env');
  } catch {
    return null;
  }
}

export async function nativeResolveSavePath(
  relativePath: string,
  tempToken: string,
): Promise<ResolvedSaveTarget> {
  return tauriInvoke<ResolvedSaveTarget>('native_resolve_save_path', {
    relativePath,
    tempToken,
  });
}

export async function nativeWriteChunk(
  tempPath: string,
  offset: number,
  data: Uint8Array,
): Promise<void> {
  await tauriInvoke<void>('native_write_chunk', {
    tempPath,
    offset,
    dataB64: bytesToBase64(data),
  });
}

export async function nativeReadSlice(
  tempPath: string,
  start: number,
  end: number,
): Promise<Uint8Array> {
  const b64 = await tauriInvoke<string>('native_read_slice', {
    tempPath,
    start,
    end,
  });
  return b64 ? base64ToBytes(b64) : new Uint8Array(0);
}

export async function nativeFinalizeFile(
  tempPath: string,
  finalPath: string,
): Promise<string> {
  return tauriInvoke<string>('native_finalize_file', {
    tempPath,
    finalPath,
  });
}

export async function nativeRemoveFile(path: string): Promise<void> {
  await tauriInvoke<void>('native_remove_file', { path });
}

export async function openNativeDownloadFolder(): Promise<void> {
  if (!isTauriNative()) return;
  await tauriInvoke<void>('open_download_folder');
}
