import type { ConnectionMode } from '@swiftdrop/core';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s';
  return `${formatBytes(bps)}/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '计算中…';
  if (seconds < 1) return '< 1秒';
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}分 ${remS}秒`;
  const h = Math.floor(m / 60);
  return `${h}小时 ${m % 60}分`;
}

export function getConnectionBadge(mode: ConnectionMode): {
  label: string;
  description: string;
  colorClass: string;
  dotClass: string;
} {
  switch (mode) {
    case 'lan':
      return {
        label: '局域网直连',
        description: '同局域网高速直连，不经外网服务器',
        colorClass: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
        dotClass: 'bg-emerald-500',
      };
    case 'p2p':
      return {
        label: '公网 P2P 直连',
        description: '跨网穿透直连，端到端加密高速传输',
        colorClass: 'bg-blue-500/12 text-blue-700 dark:text-blue-300 border-blue-500/25',
        dotClass: 'bg-blue-500',
      };
    case 'turn':
      return {
        label: 'TURN 加密中继',
        description: '受限网络自动中继，内容全程端到端加密',
        colorClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
        dotClass: 'bg-amber-500',
      };
    case 'ws-relay':
      return {
        label: '安全中继通道',
        description: 'P2P 不可达时自动切换，内容全程端到端加密',
        colorClass: 'bg-purple-500/12 text-purple-700 dark:text-purple-300 border-purple-500/25',
        dotClass: 'bg-purple-500',
      };
    case 'connecting':
      return {
        label: '正在建立加密通道…',
        description: '正在协商最优路径与端到端密钥',
        colorClass: 'bg-slate-500/12 text-slate-700 dark:text-slate-300 border-slate-500/25',
        dotClass: 'bg-slate-400 animate-pulse',
      };
    default:
      return {
        label: '已断开',
        description: '当前未连接',
        colorClass: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
        dotClass: 'bg-rose-500',
      };
  }
}
