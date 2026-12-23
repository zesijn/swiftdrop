import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Download,
  File as FileIcon,
  FolderOpen,
  FolderUp,
  Lock,
  Pause,
  Play,
  RefreshCw,
  Send,
  ShieldCheck,
  Sun,
  Trash2,
  Upload,
  WifiOff,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  ConnectionMode,
  DeviceInfo,
  FileSliceSource,
  SecurityVerification,
  TextItem,
  TransferRecord,
} from '@swiftdrop/core';
import { DeviceIcon } from './DeviceIcon';
import { formatBytes, formatEta, formatSpeed, getConnectionBadge } from '../lib/format';
import {
  extractDroppedSources,
  fileToSliceSource,
  inputFilesToSources,
  pickSaveDirectory,
  supportsDirectoryPicker,
  type SavedFileResult,
} from '../lib/fileIO';

interface TransferWorkspaceProps {
  remoteDevice: DeviceInfo | null;
  roomCode: string;
  connectionMode: ConnectionMode;
  activeChannels: number;
  security: SecurityVerification;
  isReady: boolean;
  quickSave: boolean;
  wakeLockActive: boolean;
  onToggleQuickSave: () => void;
  transfers: TransferRecord[];
  texts: TextItem[];
  savedFiles: Map<string, SavedFileResult>;
  saveDirName: string | null;
  onSelectSaveDir: (handle: FileSystemDirectoryHandle | null) => void;
  onSendFiles: (sources: FileSliceSource[]) => Promise<void>;
  onSendText: (text: string) => Promise<void>;
  onAcceptTransfer: (transferId: string) => Promise<void>;
  onRejectTransfer: (transferId: string) => Promise<void>;
  onPause: (transferId: string) => Promise<void>;
  onResume: (transferId: string) => Promise<void>;
  onCancel: (transferId: string) => Promise<void>;
  onDiscard: (transferId: string) => Promise<void>;
  onClearIncomplete: () => Promise<void>;
  onRetryReconnect: () => void;
  onDisconnect: () => void;
  onNotify: (msg: string) => void;
}

export function TransferWorkspace({
  remoteDevice,
  roomCode,
  connectionMode,
  activeChannels,
  security,
  isReady,
  quickSave,
  wakeLockActive,
  onToggleQuickSave,
  transfers,
  texts,
  savedFiles,
  saveDirName,
  onSelectSaveDir,
  onSendFiles,
  onSendText,
  onAcceptTransfer,
  onRejectTransfer,
  onPause,
  onResume,
  onCancel,
  onDiscard,
  onClearIncomplete,
  onRetryReconnect,
  onDisconnect,
  onNotify,
}: TransferWorkspaceProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [textDraft, setTextDraft] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showSasPopover, setShowSasPopover] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const badge = getConnectionBadge(connectionMode);
  const canPickDir = supportsDirectoryPicker();
  const hasIncompleteTasks = transfers.some((t) => t.status !== 'completed');
  const isDisconnected = connectionMode === 'disconnected';

  const handleFilesSelected = useCallback(
    async (sources: FileSliceSource[]) => {
      if (!isReady) {
        onNotify('加密通道仍在建立或重连中，请稍候…');
        return;
      }
      if (sources.length === 0) return;
      try {
        await onSendFiles(sources);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : '发送文件失败');
      }
    },
    [isReady, onSendFiles, onNotify],
  );

  // Global paste handler for screenshots / copied files
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!isReady) return;
      const target = e.target as HTMLElement | null;
      const isTextInput =
        target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT');

      const items = e.clipboardData?.items;
      if (!items) return;

      const files: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) {
            const namedFile =
              f.name && f.name !== 'image.png'
                ? f
                : new File([f], `截图_${new Date().toISOString().replace(/[:.]/g, '-')}.png`, {
                    type: f.type || 'image/png',
                  });
            files.push(namedFile);
          }
        }
      }

      if (files.length > 0) {
        e.preventDefault();
        void handleFilesSelected(files.map((f) => fileToSliceSource(f)));
        onNotify(`已粘贴 ${files.length} 个截图/文件并开始加密发送`);
        return;
      }

      if (!isTextInput) {
        const text = e.clipboardData?.getData('text/plain')?.trim();
        if (text) {
          e.preventDefault();
          void onSendText(text);
          onNotify('已秒传剪贴板文字');
        }
      }
    };

    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [isReady, handleFilesSelected, onSendText, onNotify]);

  const handlePasteButton = async () => {
    if (!isReady) return;
    try {
      if (navigator.clipboard?.read) {
        const clipItems = await navigator.clipboard.read();
        const files: File[] = [];
        for (const item of clipItems) {
          const imageType = item.types.find((t) => t.startsWith('image/'));
          if (imageType) {
            const blob = await item.getType(imageType);
            const ext = imageType.split('/')[1] || 'png';
            files.push(
              new File([blob], `剪贴板截图_${Date.now()}.${ext}`, { type: imageType }),
            );
          }
        }
        if (files.length > 0) {
          await handleFilesSelected(files.map((f) => fileToSliceSource(f)));
          onNotify('已发送剪贴板截图');
          return;
        }
      }
      const text = (await navigator.clipboard?.readText())?.trim();
      if (text) {
        await onSendText(text);
        onNotify('已秒传剪贴板文字');
      } else {
        onNotify('剪贴板为空，也可以直接按 Ctrl/Cmd+V 粘贴');
      }
    } catch {
      onNotify('请直接按 Ctrl+V / Cmd+V 粘贴文字或截图');
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const sources = await extractDroppedSources(e.dataTransfer);
    await handleFilesSelected(sources);
  };

  const handleTextSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = textDraft.trim();
    if (!trimmed || !isReady) return;
    setTextDraft('');
    await onSendText(trimmed);
  };

  const handleCopyText = async (item: TextItem) => {
    try {
      await navigator.clipboard.writeText(item.text);
      setCopiedId(item.id);
      setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1500);
    } catch {
      onNotify('复制失败，请手动选中复制');
    }
  };

  return (
    <div
      className="space-y-4"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      {/* Disconnected / Auto-Reconnecting Recovery Banner */}
      {isDisconnected && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-300/80 bg-amber-50 p-4 text-amber-950 shadow-sm dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-100">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <WifiOff className="h-5 w-5" />
            </div>
            <div>
              <p className="text-sm font-semibold">
                连接已中断，正在自动重连并保留断点…
              </p>
              <p className="mt-0.5 text-xs opacity-80">
                网络恢复后会自动接续传输；如果对方已离开或不再需要，可以直接清除原任务并释放缓存
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onRetryReconnect}
              className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-amber-700"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              立即重连
            </button>
            {hasIncompleteTasks && (
              <button
                type="button"
                onClick={() => void onClearIncomplete()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/70 bg-white px-3.5 py-2 text-xs font-semibold text-rose-600 transition hover:bg-rose-50 dark:border-amber-700 dark:bg-slate-900 dark:text-rose-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清除未完成任务
              </button>
            )}
          </div>
        </div>
      )}

      {/* Top Connected Peer & Security Bar */}
      <div className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200/80 dark:bg-slate-900 dark:ring-slate-800 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3.5">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-blue-500/10 text-blue-600 dark:bg-blue-500/20 dark:text-blue-400">
              <DeviceIcon type={remoteDevice?.type ?? 'desktop'} className="h-6 w-6" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                  {remoteDevice?.name ?? '对端设备'}
                </h2>
                <span
                  title={badge.description}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.colorClass}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`} />
                  {badge.label}
                  {activeChannels > 1 && connectionMode !== 'ws-relay' && !isDisconnected && (
                    <span className="opacity-75">· {activeChannels}x 并发</span>
                  )}
                </span>
                {wakeLockActive && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                    title="传输进行中已自动防熄屏，避免手机锁屏中断连接"
                  >
                    <Sun className="h-3 w-3" />
                    防熄屏
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                会话 <span className="font-mono font-medium">{roomCode}</span> ·{' '}
                {badge.description}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onToggleQuickSave}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                quickSave
                  ? 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                  : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
              }`}
              title="开启后收到文件免确认自动保存"
            >
              <Zap className="h-3.5 w-3.5" />
              快速接收：{quickSave ? '开' : '关'}
            </button>

            {security.e2eeActive && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowSasPopover((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-700 transition hover:bg-emerald-500/15 dark:text-emerald-300"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>端到端加密</span>
                  <span className="ml-0.5 font-mono text-[11px] opacity-80">
                    {security.sasEmojis.join('')}
                  </span>
                </button>
                {showSasPopover && (
                  <div className="absolute right-0 z-20 mt-2 w-72 rounded-2xl bg-white p-4 shadow-xl ring-1 ring-slate-200 dark:bg-slate-800 dark:ring-slate-700">
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-1.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                        <Lock className="h-3.5 w-3.5" />
                        AES-256-GCM 端到端加密已激活
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowSasPopover(false)}
                        className="text-slate-400 hover:text-slate-600"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                      文件与消息在离开本设备前已加密，中继服务器无法读取任何内容。核对双方校验码一致即可确认无中间人：
                    </p>
                    <div className="mt-3 flex items-center justify-between rounded-xl bg-slate-50 px-3 py-2.5 dark:bg-slate-900">
                      <span className="text-xl tracking-widest">{security.sasEmojis.join(' ')}</span>
                      <span className="font-mono text-sm font-bold text-slate-800 dark:text-slate-100">
                        {security.sasCode}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {canPickDir && (
              <button
                type="button"
                onClick={async () => {
                  const dir = await pickSaveDirectory();
                  if (dir) {
                    onSelectSaveDir(dir);
                    onNotify(`接收文件将自动流式写入目录：${dir.name}`);
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                title="大文件与文件夹可直接流式写入选定目录，保留完整文件夹层级"
              >
                <FolderOpen className="h-3.5 w-3.5 text-blue-500" />
                {saveDirName ? `保存至：${saveDirName}` : '保存目录'}
              </button>
            )}

            <button
              type="button"
              onClick={onDisconnect}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 dark:border-slate-700 dark:text-slate-300 dark:hover:border-rose-800 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
            >
              返回列表
            </button>
          </div>
        </div>
      </div>

      {/* Hidden Native File & Folder Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) {
            void handleFilesSelected(inputFilesToSources(e.target.files));
            e.target.value = '';
          }
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        className="hidden"
        onChange={(e) => {
          if (e.target.files) {
            void handleFilesSelected(inputFilesToSources(e.target.files));
            e.target.value = '';
          }
        }}
      />

      {/* Dropzone & Quick Send Bar */}
      <div
        className={`relative rounded-3xl border-2 border-dashed p-6 text-center transition-all sm:p-7 ${
          isDragging
            ? 'scale-[1.01] border-blue-500 bg-blue-500/8'
            : 'border-slate-300/90 bg-white/80 hover:border-blue-400/70 dark:border-slate-700 dark:bg-slate-900/60'
        }`}
      >
        <div className="mx-auto flex max-w-lg flex-col items-center">
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-md shadow-blue-500/20">
            <Upload className="h-5 w-5" />
          </div>
          <p className="text-sm font-semibold text-slate-800 dark:text-slate-100 sm:text-base">
            {isDragging ? '松开鼠标立即满速发送' : '拖入任意文件或整个文件夹到此处'}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            4 通道并发加速 · 跨刷新断点续传 · 断网自愈 · 按{' '}
            <kbd className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[11px] dark:bg-slate-800">
              Ctrl/Cmd + V
            </kbd>{' '}
            秒发截图
          </p>

          <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              disabled={!isReady}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-2xl bg-blue-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FileIcon className="h-4 w-4" />
              发送文件
            </button>
            <button
              type="button"
              disabled={!isReady}
              onClick={() => folderInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-2xl bg-slate-900 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-slate-700 dark:hover:bg-slate-600"
            >
              <FolderUp className="h-4 w-4" />
              发送文件夹
            </button>
            <button
              type="button"
              disabled={!isReady}
              onClick={() => void handlePasteButton()}
              className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <ClipboardPaste className="h-4 w-4" />
              粘贴剪贴板
            </button>
          </div>
        </div>
      </div>

      {/* Main Content Split: File Transfers + Instant Text/Clipboard */}
      <div className="grid gap-4 lg:grid-cols-12">
        {/* Left: File & Folder Transfers */}
        <div className="space-y-3 lg:col-span-7">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
              传输记录 ({transfers.length})
            </h3>
            {hasIncompleteTasks && (
              <button
                type="button"
                onClick={() => void onClearIncomplete()}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-rose-600 transition hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清除未完成任务
              </button>
            )}
          </div>

          {transfers.length === 0 ? (
            <div className="rounded-3xl bg-white/70 p-8 text-center text-xs text-slate-400 ring-1 ring-slate-200/70 dark:bg-slate-900/50 dark:ring-slate-800">
              尚无文件传输记录，拖入文件或点击上方按钮开始秒传
            </div>
          ) : (
            <div className="space-y-3">
              {transfers.map((tx) => {
                const pct =
                  tx.status === 'completed'
                    ? 100
                    : tx.totalSize > 0
                      ? Math.min(100, Math.round((tx.transferredBytes / tx.totalSize) * 100))
                      : 0;
                const isFolderBatch =
                  tx.files.length > 1 ||
                  tx.files.some((f) => f.relativePath.includes('/'));
                const totalResumedBytes = tx.files.reduce(
                  (sum, f) => sum + (f.resumedFromBytes ?? 0),
                  0,
                );

                return (
                  <div
                    key={tx.transferId}
                    className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200/80 dark:bg-slate-900 dark:ring-slate-800"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                              tx.direction === 'send'
                                ? 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
                                : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                            }`}
                          >
                            {tx.direction === 'send' ? '发送' : '接收'}
                          </span>
                          <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                            {isFolderBatch
                              ? `${tx.files[0]?.relativePath.split('/')[0] ?? '多文件'} (${tx.files.length} 个文件)`
                              : tx.files[0]?.name ?? '文件'}
                          </p>
                          {totalResumedBytes > 0 && (
                            <span className="rounded-md bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
                              断点续传 · 已跳过 {formatBytes(totalResumedBytes)}
                            </span>
                          )}
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                          <span>
                            {formatBytes(tx.transferredBytes)} / {formatBytes(tx.totalSize)}
                          </span>
                          {tx.awaitingAccept && (
                            <span className="font-medium text-blue-600">等待你确认接收</span>
                          )}
                          {tx.status === 'pending' && !tx.awaitingAccept && (
                            <span className="text-slate-400">等待对方确认…</span>
                          )}
                          {tx.status === 'transferring' && (
                            <>
                              <span className="font-medium text-blue-600 dark:text-blue-400">
                                {formatSpeed(tx.speedBps)}
                              </span>
                              <span>剩余 {formatEta(tx.etaSeconds)}</span>
                            </>
                          )}
                          {tx.status === 'reconnecting' && (
                            <span className="font-medium text-amber-600 dark:text-amber-400">
                              网络中断 · 等待自动续传（也可点击右侧清除）
                            </span>
                          )}
                          {tx.status === 'paused' && (
                            <span className="font-medium text-amber-600">已暂停（支持断点续传）</span>
                          )}
                          {tx.status === 'completed' && (
                            <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              已完成 · SHA-256 校验通过
                            </span>
                          )}
                          {tx.status === 'cancelled' && (
                            <span className="text-slate-400">{tx.error ?? '已取消'}</span>
                          )}
                          {tx.status === 'failed' && (
                            <span className="text-rose-600">{tx.error ?? '传输失败'}</span>
                          )}
                        </div>
                      </div>

                      {/* Controls */}
                      <div className="flex shrink-0 items-center gap-1">
                        {tx.awaitingAccept ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void onRejectTransfer(tx.transferId)}
                              className="rounded-xl border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                            >
                              拒绝
                            </button>
                            <button
                              type="button"
                              onClick={() => void onAcceptTransfer(tx.transferId)}
                              className="rounded-xl bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700"
                            >
                              接收
                            </button>
                          </>
                        ) : (
                          <>
                            {tx.status === 'transferring' && (
                              <button
                                type="button"
                                onClick={() => void onPause(tx.transferId)}
                                className="rounded-xl p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:hover:bg-slate-800"
                                title="暂停传输"
                              >
                                <Pause className="h-4 w-4" />
                              </button>
                            )}
                            {tx.status === 'paused' && isReady && (
                              <button
                                type="button"
                                onClick={() => void onResume(tx.transferId)}
                                className="rounded-xl p-1.5 text-blue-600 transition hover:bg-blue-50 dark:hover:bg-blue-950/40"
                                title="断点续传"
                              >
                                <Play className="h-4 w-4" />
                              </button>
                            )}
                            {tx.status === 'transferring' && (
                              <button
                                type="button"
                                onClick={() => void onCancel(tx.transferId)}
                                className="rounded-xl p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40"
                                title="取消传输"
                              >
                                <XCircle className="h-4 w-4" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void onDiscard(tx.transferId)}
                              className="rounded-xl p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40"
                              title={
                                tx.status === 'completed'
                                  ? '移除此条记录'
                                  : '清除此任务并删除未完成的临时缓存'
                              }
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Progress bar */}
                    <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      <div
                        className={`h-full rounded-full transition-all duration-150 ${
                          tx.status === 'completed'
                            ? 'bg-emerald-500'
                            : tx.status === 'failed'
                              ? 'bg-rose-500'
                              : tx.status === 'paused' || tx.status === 'reconnecting'
                                ? 'bg-amber-500'
                                : 'bg-blue-600'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>

                    {/* File items list */}
                    {(tx.files.length > 1 || tx.direction === 'receive') && (
                      <div className="mt-3 max-h-48 space-y-1.5 overflow-y-auto pr-1">
                        {tx.files.map((f) => {
                          const saved = savedFiles.get(`${tx.transferId}:${f.index}`);
                          const isImage = f.mimeType.startsWith('image/');
                          return (
                            <div
                              key={f.index}
                              className="flex items-center justify-between gap-2 rounded-xl bg-slate-50 px-2.5 py-1.5 text-xs dark:bg-slate-800/60"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                {saved?.downloadUrl && isImage ? (
                                  <img
                                    src={saved.downloadUrl}
                                    alt={f.name}
                                    className="h-8 w-8 shrink-0 rounded-lg object-cover ring-1 ring-slate-200 dark:ring-slate-700"
                                  />
                                ) : (
                                  <FileIcon className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                                )}
                                <span
                                  className="truncate text-slate-700 dark:text-slate-200"
                                  title={f.relativePath}
                                >
                                  {f.relativePath}
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-2">
                                <span className="text-[11px] text-slate-400">
                                  {formatBytes(f.size)}
                                </span>
                                {saved?.downloadUrl && (
                                  <a
                                    href={saved.downloadUrl}
                                    download={f.name}
                                    className="inline-flex items-center gap-1 rounded-lg bg-blue-600/10 px-2 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-600/20 dark:text-blue-400"
                                  >
                                    <Download className="h-3 w-3" />
                                    保存
                                  </a>
                                )}
                                {saved?.savedDirectlyToDir && (
                                  <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                                    已写入目录
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Instant Text / Link / Clipboard Feed */}
        <div className="flex flex-col space-y-3 lg:col-span-5">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
              文字与剪贴板速传
            </h3>
          </div>

          <div className="flex flex-1 flex-col rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200/80 dark:bg-slate-900 dark:ring-slate-800">
            <div className="max-h-72 min-h-[160px] flex-1 space-y-2.5 overflow-y-auto pr-1">
              {texts.length === 0 ? (
                <div className="flex h-full min-h-[140px] items-center justify-center text-center text-xs text-slate-400">
                  发送网址、验证码、文字片段，双方实时加密同步
                </div>
              ) : (
                texts.map((item) => {
                  const isUrl = /^https?:\/\/\S+$/i.test(item.text.trim());
                  return (
                    <div
                      key={item.id}
                      className={`group flex flex-col ${
                        item.direction === 'send' ? 'items-end' : 'items-start'
                      }`}
                    >
                      <div
                        className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed break-all ${
                          item.direction === 'send'
                            ? 'bg-blue-600 text-white'
                            : 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100'
                        }`}
                      >
                        {isUrl ? (
                          <a
                            href={item.text.trim()}
                            target="_blank"
                            rel="noreferrer"
                            className="underline underline-offset-2"
                          >
                            {item.text}
                          </a>
                        ) : (
                          <span className="whitespace-pre-wrap">{item.text}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleCopyText(item)}
                        className="mt-1 inline-flex items-center gap-1 px-1 text-[11px] text-slate-400 hover:text-blue-600 dark:hover:text-blue-400"
                      >
                        {copiedId === item.id ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-500" />
                            已复制
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            复制
                          </>
                        )}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <form onSubmit={(e) => void handleTextSubmit(e)} className="mt-3 flex gap-2">
              <input
                type="text"
                value={textDraft}
                onChange={(e) => setTextDraft(e.target.value)}
                disabled={!isReady}
                placeholder="输入文字或链接，回车秒发…"
                className="flex-1 rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 outline-none transition focus:border-blue-500 focus:bg-white dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:focus:border-blue-400"
              />
              <button
                type="submit"
                disabled={!isReady || !textDraft.trim()}
                className="inline-flex items-center justify-center rounded-2xl bg-blue-600 px-3.5 py-2 text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
                title="发送"
              >
                <Send className="h-4 w-4" />
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
