import { generateSecretToken, type DeviceInfo, type DeviceType } from '@swiftdrop/core';
import {
  DEFAULT_CLOUD_SIGNALING_URL,
  getSavedCustomSignalingUrl,
  isTauriNative,
} from './native';

const DEVICE_STORAGE_KEY = 'swiftdrop:device:v1';
const CIRCLE_STORAGE_KEY = 'swiftdrop:circle_secret:v1';

export function detectDeviceProfile(): { name: string; type: DeviceType } {
  const ua = navigator.userAgent;
  const platform = navigator.platform || '';

  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) {
    return { name: 'iPad', type: 'tablet' };
  }
  if (/iPhone/.test(ua)) {
    return { name: 'iPhone', type: 'phone' };
  }
  if (/Android/.test(ua)) {
    if (/Mobile/.test(ua)) {
      return { name: 'Android 手机', type: 'phone' };
    }
    return { name: 'Android 平板', type: 'tablet' };
  }
  if (/Mac/.test(platform) || /Macintosh/.test(ua)) {
    return { name: 'Mac 电脑', type: 'desktop' };
  }
  if (/Win/.test(platform) || /Windows/.test(ua)) {
    return { name: 'Windows 电脑', type: 'desktop' };
  }
  if (/Linux/.test(platform)) {
    return { name: 'Linux 电脑', type: 'desktop' };
  }
  return { name: '我的设备', type: 'desktop' };
}

export function loadOrCreateDeviceInfo(): DeviceInfo {
  try {
    const raw = localStorage.getItem(DEVICE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DeviceInfo>;
      if (parsed.id && parsed.name && parsed.type) {
        return { id: parsed.id, name: parsed.name, type: parsed.type };
      }
    }
  } catch {
    // Ignore storage parse error
  }

  const detected = detectDeviceProfile();
  const suffix = Math.floor(100 + Math.random() * 900);
  const info: DeviceInfo = {
    id: generateSecretToken(8),
    name: `${detected.name} ${suffix}`,
    type: detected.type,
  };
  saveDeviceInfo(info);
  return info;
}

export function saveDeviceInfo(info: DeviceInfo): void {
  try {
    localStorage.setItem(DEVICE_STORAGE_KEY, JSON.stringify(info));
  } catch {
    // Ignore quota errors
  }
}

export function loadOrCreateCircleSecret(): string {
  try {
    const existing = localStorage.getItem(CIRCLE_STORAGE_KEY);
    if (existing && existing.length >= 16) {
      return existing;
    }
  } catch {
    // Ignore
  }
  const secret = generateSecretToken(24);
  saveCircleSecret(secret);
  return secret;
}

export function saveCircleSecret(secret: string): void {
  try {
    localStorage.setItem(CIRCLE_STORAGE_KEY, secret);
  } catch {
    // Ignore
  }
}

export function resetCircleSecret(): string {
  const secret = generateSecretToken(24);
  saveCircleSecret(secret);
  return secret;
}

export function getPublicWebOrigin(): string {
  if (!isTauriNative() && /^https?:$/.test(window.location.protocol) && !window.location.hostname.includes('tauri.localhost')) {
    return window.location.origin;
  }
  const wsUrl = getSignalingWsUrl();
  try {
    const u = new URL(wsUrl);
    const httpProto = u.protocol === 'wss:' ? 'https:' : 'http:';
    return `${httpProto}//${u.host}`;
  } catch {
    return 'https://swiftdrop.zhangensu0813.workers.dev';
  }
}

export function buildQuickShareUrl(roomCode: string, roomSecret: string): string {
  const url = new URL(getPublicWebOrigin());
  url.searchParams.set('join', roomCode);
  url.hash = `k=${encodeURIComponent(roomSecret)}`;
  return url.toString();
}

export function buildCircleInviteUrl(circleSecret: string): string {
  const url = new URL(getPublicWebOrigin());
  url.searchParams.set('circle', '1');
  url.hash = `c=${encodeURIComponent(circleSecret)}`;
  return url.toString();
}

export function parseQuickShareInput(rawInput: string): {
  code: string;
  secret?: string;
} | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  // Plain 6-digit pickup code
  const digitsOnly = trimmed.replace(/\s+/g, '');
  if (/^\d{6}$/.test(digitsOnly)) {
    return { code: digitsOnly };
  }

  // Full URL containing ?join=XXXXXX#k=SECRET
  try {
    const url = new URL(trimmed);
    const code = url.searchParams.get('join')?.trim();
    if (code && /^\d{6}$/.test(code)) {
      const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
      const secret = hashParams.get('k') ?? undefined;
      return { code, secret };
    }
  } catch {
    // Not a URL
  }
  return null;
}

export function parseCircleInviteInput(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    const secret = hashParams.get('c');
    if (secret && secret.length >= 12) return secret;
  } catch {
    // Treat raw token as circle secret if long enough
    if (/^[A-Za-z0-9_-]{16,64}$/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function getSignalingWsUrl(): string {
  const savedCustom = getSavedCustomSignalingUrl();
  if (savedCustom) return savedCustom;
  const envCustom = import.meta.env.VITE_SIGNALING_URL as string | undefined;
  if (envCustom) return envCustom;
  if (isTauriNative()) {
    return DEFAULT_CLOUD_SIGNALING_URL;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}
