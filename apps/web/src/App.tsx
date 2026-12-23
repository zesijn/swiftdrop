import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  Edit3,
  FolderOpen,
  Globe,
  HardDrive,
  Link2,
  Plus,
  QrCode,
  Radar,
  RefreshCw,
  Settings,
  Trash2,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import {
  generateSecretToken,
  hashCircleSecret,
  SignalingClient,
  TransferSession,
  type ConnectionMode,
  type DeviceInfo,
  type FileSliceSource,
  type OnlinePeer,
  type SecurityVerification,
  type SignalingServerMessage,
  type TextItem,
  type TransferRecord,
} from '@swiftdrop/core';
import { DeviceIcon } from './components/DeviceIcon';
import { QrCodeBox } from './components/QrCodeBox';
import { TransferWorkspace } from './components/TransferWorkspace';
import {
  buildCircleInviteUrl,
  buildQuickShareUrl,
  getSignalingWsUrl,
  loadOrCreateCircleSecret,
  loadOrCreateDeviceInfo,
  parseCircleInviteInput,
  parseQuickShareInput,
  resetCircleSecret,
  saveCircleSecret,
  saveDeviceInfo,
} from './lib/device';
import { createBrowserReceiveSink, type SavedFileResult } from './lib/fileIO';
import { formatBytes } from './lib/format';
import {
  DEFAULT_CLOUD_SIGNALING_URL,
  getNativeEnv,
  getSavedCustomSignalingUrl,
  isTauriNative,
  openNativeDownloadFolder,
  saveCustomSignalingUrl,
  type NativeEnvInfo,
} from './lib/native';
import {
  clearAllCheckpoints,
  listCheckpoints,
  pruneExpiredCheckpoints,
  type ResumeCheckpoint,
} from './lib/resumeStore';
import { useWakeLock } from './lib/wakeLock';

interface IncomingInvite {
  scope: 'nearby' | 'circle';
  fromDevice: DeviceInfo;
  roomCode: string;
  roomSecret: string;
}

const QUICK_SAVE_KEY = 'swiftdrop:quick_save:v1';

export function App() {
  const [device, setDevice] = useState<DeviceInfo>(() => loadOrCreateDeviceInfo());
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(device.name);
  const [quickSave, setQuickSave] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem(QUICK_SAVE_KEY);
      return v === null ? true : v === 'true';
    } catch {
      return true;
    }
  });

  const [serverConnected, setServerConnected] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [checkpoints, setCheckpoints] = useState<ResumeCheckpoint[]>(() => listCheckpoints());
  const [nativeEnv, setNativeEnv] = useState<NativeEnvInfo | null>(null);
  const [showServerModal, setShowServerModal] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState<string>(
    () => getSavedCustomSignalingUrl() || getSignalingWsUrl(),
  );

  // LocalSend-style Unified Discovery
  const [nearbyPeers, setNearbyPeers] = useState<OnlinePeer[]>([]);
  const [circleSecret, setCircleSecret] = useState<string>(() => loadOrCreateCircleSecret());
  const [circleHash, setCircleHash] = useState<string>('');
  const [circlePeers, setCirclePeers] = useState<OnlinePeer[]>([]);
  const [showCircleModal, setShowCircleModal] = useState(false);
  const [pairCircleInput, setPairCircleInput] = useState('');
  const [copiedCircleLink, setCopiedCircleLink] = useState(false);

  // Compact Quick Share (Cross-network 6-digit code / QR)
  const [hostedRoomCode, setHostedRoomCode] = useState<string | null>(null);
  const [hostedRoomSecret, setHostedRoomSecret] = useState<string>(() => generateSecretToken(16));
  const [showQrModal, setShowQrModal] = useState(false);
  const [joinInput, setJoinInput] = useState('');
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  // Incoming Invite Banner
  const [incomingInvite, setIncomingInvite] = useState<IncomingInvite | null>(null);

  // Active P2P Transfer Session
  const [activeRoomCode, setActiveRoomCode] = useState<string | null>(null);
  const [remoteDevice, setRemoteDevice] = useState<DeviceInfo | null>(null);
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('disconnected');
  const [activeChannels, setActiveChannels] = useState(1);
  const [security, setSecurity] = useState<SecurityVerification>({
    sasCode: '',
    sasEmojis: [],
    e2eeActive: false,
  });
  const [sessionReady, setSessionReady] = useState(false);
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);
  const [texts, setTexts] = useState<TextItem[]>([]);
  const [savedFiles, setSavedFiles] = useState<Map<string, SavedFileResult>>(() => new Map());
  const [saveDirHandle, setSaveDirHandle] = useState<FileSystemDirectoryHandle | null>(null);

  const signalingRef = useRef<SignalingClient | null>(null);
  const sessionRef = useRef<TransferSession | null>(null);
  const pendingRoomSecretRef = useRef<string>('');
  const pendingDirectInviteRef = useRef<{
    targetPeerId: string;
    scope: 'nearby' | 'circle';
    roomSecret: string;
  } | null>(null);
  const deviceRef = useRef(device);
  const saveDirRef = useRef(saveDirHandle);
  const circleHashRef = useRef(circleHash);
  const hostedRoomSecretRef = useRef(hostedRoomSecret);
  const quickSaveRef = useRef(quickSave);

  deviceRef.current = device;
  saveDirRef.current = saveDirHandle;
  circleHashRef.current = circleHash;
  hostedRoomSecretRef.current = hostedRoomSecret;
  quickSaveRef.current = quickSave;

  const isSecure = typeof window !== 'undefined' ? window.isSecureContext : true;

  // Keep phone/tablet screen awake automatically while transferring or auto-reconnecting
  const hasActiveTransfer = transfers.some(
    (t) => t.status === 'transferring' || t.status === 'reconnecting',
  );
  const wakeLockActive = useWakeLock(hasActiveTransfer);

  const refreshCheckpoints = useCallback(() => {
    setCheckpoints(listCheckpoints());
  }, []);

  // Auto-prune stale checkpoints older than 24h on startup & detect native Tauri host environment
  useEffect(() => {
    void pruneExpiredCheckpoints().then(refreshCheckpoints);
    if (isTauriNative()) {
      void getNativeEnv().then((env) => {
        if (!env) return;
        setNativeEnv(env);
        // Upgrade default generic device name to real OS hostname on first launch
        if (/^(Mac 电脑|Windows 电脑|Android 手机|iPhone|iPad|我的设备)\s\d{3}$/.test(deviceRef.current.name)) {
          const nextDevice: DeviceInfo = {
            ...deviceRef.current,
            name: env.hostname,
            type:
              env.platform === 'android' || env.platform === 'ios' ? 'phone' : 'desktop',
          };
          setDevice(nextDevice);
          saveDeviceInfo(nextDevice);
        }
      });
    }
  }, [refreshCheckpoints]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3200);
  }, []);

  const toggleQuickSave = useCallback(() => {
    setQuickSave((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(QUICK_SAVE_KEY, String(next));
      } catch {
        // Ignore
      }
      showToast(next ? '快速接收已开启：免确认自动连接并保存文件' : '快速接收已关闭：收到连接与文件前会先询问');
      return next;
    });
  }, [showToast]);

  const discoveredPeers = useMemo(() => {
    const byId = new Map<string, OnlinePeer & { isCircle: boolean; isNearby: boolean }>();
    for (const p of circlePeers) {
      byId.set(p.peerId, { ...p, isCircle: true, isNearby: false });
    }
    for (const p of nearbyPeers) {
      const existing = byId.get(p.peerId);
      if (existing) {
        existing.isNearby = true;
      } else {
        byId.set(p.peerId, { ...p, isCircle: false, isNearby: true });
      }
    }
    return Array.from(byId.values());
  }, [nearbyPeers, circlePeers]);

  // Derive anonymous circle hash whenever circleSecret changes
  useEffect(() => {
    let active = true;
    if (!isSecure) return;
    hashCircleSecret(circleSecret)
      .then((h) => {
        if (!active) return;
        setCircleHash(h);
        if (signalingRef.current?.connected) {
          signalingRef.current.send({
            type: 'join_circle',
            circleHash: h,
            device: deviceRef.current,
          });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [circleSecret, isSecure]);

  const cleanupSession = useCallback((notifyLeave = true) => {
    const existing = sessionRef.current;
    if (existing) {
      if (notifyLeave) {
        signalingRef.current?.send({ type: 'leave_room', code: existing.roomCode });
      }
      existing.dispose();
      sessionRef.current = null;
    }
    setActiveRoomCode(null);
    setRemoteDevice(null);
    setConnectionMode('disconnected');
    setActiveChannels(1);
    setSecurity({ sasCode: '', sasEmojis: [], e2eeActive: false });
    setSessionReady(false);
    setTransfers([]);
    setTexts([]);
    setSavedFiles(new Map());
  }, []);

  const startTransferSession = useCallback(
    async (params: {
      roomCode: string;
      roomSecret: string;
      isInitiator: boolean;
      remotePeerDevice?: DeviceInfo;
    }) => {
      const sig = signalingRef.current;
      if (!sig) return;

      // If we are reconnecting to the SAME active room, preserve all jobs/checkpoints and rebuild transport!
      if (sessionRef.current && sessionRef.current.roomCode === params.roomCode) {
        setConnectionMode('connecting');
        setSessionReady(false);
        if (params.remotePeerDevice) setRemoteDevice(params.remotePeerDevice);
        await sessionRef.current.reconnectTransport(params.isInitiator);
        showToast('网络已恢复，正在自动继续传输…');
        return;
      }

      if (sessionRef.current) {
        sessionRef.current.dispose();
        sessionRef.current = null;
      }

      setActiveRoomCode(params.roomCode);
      setRemoteDevice(params.remotePeerDevice ?? null);
      setConnectionMode('connecting');
      setSessionReady(false);
      setTransfers([]);
      setTexts([]);
      setSavedFiles(new Map());
      setShowQrModal(false);
      setShowCircleModal(false);

      const session = new TransferSession(
        sig,
        deviceRef.current,
        {
          roomCode: params.roomCode,
          roomSecret: params.roomSecret,
          isInitiator: params.isInitiator,
          remoteDevice: params.remotePeerDevice,
        },
        {
          shouldAutoAccept: () => quickSaveRef.current,
          onReady: () => {
            setSessionReady(true);
            setActiveChannels(Math.max(1, session.activeDataChannelCount));
          },
          onConnectionModeChange: (mode) => {
            setConnectionMode(mode);
            setActiveChannels(Math.max(1, session.activeDataChannelCount));
            if (session.isReady) setSessionReady(true);
          },
          onRemoteDevice: (dev) => setRemoteDevice(dev),
          onSecurityReady: (sec) => {
            setSecurity(sec);
            if (session.isReady) setSessionReady(true);
          },
          onTextMessage: (item) => {
            setTexts((prev) => [...prev, item]);
          },
          onTransferUpdate: (record) => {
            setTransfers((prev) => {
              const idx = prev.findIndex((t) => t.transferId === record.transferId);
              if (idx === -1) return [record, ...prev];
              const next = [...prev];
              next[idx] = record;
              return next;
            });
          },
          onTransferRemoved: (transferId) => {
            setTransfers((prev) => prev.filter((t) => t.transferId !== transferId));
            refreshCheckpoints();
          },
          onPeerDisconnected: () => {
            setConnectionMode('disconnected');
            setSessionReady(false);
            showToast('对端暂时断开，正在等待自动重连（进度已保留）…');
          },
          onError: (err) => showToast(`提示：${err}`),
          createReceiveSink: async (transferId, meta) =>
            createBrowserReceiveSink(transferId, meta, {
              targetDirectory: saveDirRef.current,
              autoDownload: true,
              onCheckpointsChanged: refreshCheckpoints,
              onFileSaved: (saved) => {
                setSavedFiles((prev) => {
                  const next = new Map(prev);
                  next.set(`${saved.transferId}:${saved.fileIndex}`, saved);
                  return next;
                });
              },
            }),
        },
      );

      sessionRef.current = session;
      await session.start();
      if (session.isReady) {
        setSessionReady(true);
        setActiveChannels(Math.max(1, session.activeDataChannelCount));
      }
    },
    [showToast, refreshCheckpoints],
  );

  const requestNewQuickRoom = useCallback(() => {
    const newSecret = generateSecretToken(16);
    setHostedRoomSecret(newSecret);
    hostedRoomSecretRef.current = newSecret;
    signalingRef.current?.send({
      type: 'create_room',
      device: deviceRef.current,
    });
  }, []);

  const acceptInvite = useCallback((inv: IncomingInvite) => {
    setIncomingInvite(null);
    pendingRoomSecretRef.current = inv.roomSecret;
    signalingRef.current?.send({
      type: 'join_room',
      code: inv.roomCode,
      device: deviceRef.current,
      keyMode: 'link',
    });
  }, []);

  const triggerManualRejoin = useCallback(() => {
    const sig = signalingRef.current;
    const active = sessionRef.current;
    if (!sig || !active) return;
    if (!sig.connected) {
      sig.connect();
    }
    sig.send({
      type: 'rejoin_room',
      code: active.roomCode,
      device: deviceRef.current,
      keyMode: active.roomSecret === active.roomCode ? 'code' : 'link',
    });
    showToast(`正在尝试重新接入房间 ${active.roomCode}…`);
  }, [showToast]);

  // Listen to browser network online event for instant recovery after Wi-Fi/5G switch
  useEffect(() => {
    const onOnline = () => {
      if (sessionRef.current && !sessionRef.current.isReady) {
        triggerManualRejoin();
      } else {
        signalingRef.current?.connect();
      }
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [triggerManualRejoin]);

  // Initialize signaling WebSocket once
  useEffect(() => {
    const sig = new SignalingClient({ url: getSignalingWsUrl(), autoReconnect: true });
    signalingRef.current = sig;

    const unsubOpen = sig.onOpen(() => {
      setServerConnected(true);
      sig.send({ type: 'register_nearby', device: deviceRef.current });
      if (circleHashRef.current) {
        sig.send({
          type: 'join_circle',
          circleHash: circleHashRef.current,
          device: deviceRef.current,
        });
      }
      // If we were in an active session when the network dropped, auto-rejoin the SAME room!
      if (sessionRef.current) {
        const active = sessionRef.current;
        sig.send({
          type: 'rejoin_room',
          code: active.roomCode,
          device: deviceRef.current,
          keyMode: active.roomSecret === active.roomCode ? 'code' : 'link',
        });
      } else {
        sig.send({ type: 'create_room', device: deviceRef.current });
      }
    });

    const unsubClose = sig.onClose(() => {
      setServerConnected(false);
      if (sessionRef.current) {
        sessionRef.current.markDisconnectedForReconnect();
        setSessionReady(false);
      }
    });

    const unsubMsg = sig.onMessage((msg: SignalingServerMessage) => {
      switch (msg.type) {
        case 'nearby_peers': {
          setNearbyPeers(msg.peers);
          break;
        }

        case 'circle_peers': {
          setCirclePeers(msg.peers);
          break;
        }

        case 'room_created': {
          // If this is a rejoin_room response for our active session, wait silently for peer to rejoin too
          if (sessionRef.current && sessionRef.current.roomCode === msg.code) {
            return;
          }
          const invite = pendingDirectInviteRef.current;
          if (invite) {
            pendingDirectInviteRef.current = null;
            hostedRoomSecretRef.current = invite.roomSecret;
            setHostedRoomSecret(invite.roomSecret);
            sig.send({
              type: 'direct_invite',
              targetPeerId: invite.targetPeerId,
              scope: invite.scope,
              circleHash: invite.scope === 'circle' ? circleHashRef.current : undefined,
              roomCode: msg.code,
              roomSecret: invite.roomSecret,
            });
            showToast('正在向对方发起加密直连…');
          } else {
            setHostedRoomCode(msg.code);
          }
          break;
        }

        case 'peer_joined': {
          const existing = sessionRef.current;
          const secret =
            existing && existing.roomCode === msg.code
              ? existing.roomSecret
              : msg.keyMode === 'code'
                ? msg.code
                : hostedRoomSecretRef.current || msg.code;
          void startTransferSession({
            roomCode: msg.code,
            roomSecret: secret,
            isInitiator: true,
            remotePeerDevice: msg.device,
          });
          break;
        }

        case 'room_joined': {
          const existing = sessionRef.current;
          const secret =
            existing && existing.roomCode === msg.code
              ? existing.roomSecret
              : pendingRoomSecretRef.current || msg.code;
          pendingRoomSecretRef.current = '';
          void startTransferSession({
            roomCode: msg.code,
            roomSecret: secret,
            isInitiator: false,
            remotePeerDevice: msg.remotePeer?.device,
          });
          break;
        }

        case 'direct_invite': {
          const inv: IncomingInvite = {
            scope: msg.scope,
            fromDevice: msg.fromDevice,
            roomCode: msg.roomCode,
            roomSecret: msg.roomSecret,
          };
          if (quickSaveRef.current && !sessionRef.current) {
            showToast(`已自动接受「${inv.fromDevice.name}」的加密直连`);
            acceptInvite(inv);
          } else {
            setIncomingInvite(inv);
          }
          break;
        }

        case 'circle_invite': {
          const inv: IncomingInvite = {
            scope: 'circle',
            fromDevice: msg.fromDevice,
            roomCode: msg.roomCode,
            roomSecret: msg.roomSecret,
          };
          if (quickSaveRef.current && !sessionRef.current) {
            showToast(`已自动连接你的设备「${inv.fromDevice.name}」`);
            acceptInvite(inv);
          } else {
            setIncomingInvite(inv);
          }
          break;
        }

        case 'error': {
          showToast(msg.message);
          break;
        }
      }
    });

    sig.connect();

    return () => {
      unsubOpen();
      unsubClose();
      unsubMsg();
      sessionRef.current?.dispose();
      sig.disconnect();
    };
  }, [showToast, startTransferSession, acceptInvite]);

  // Handle URL deep links
  useEffect(() => {
    const url = new URL(window.location.href);
    const joinCode = url.searchParams.get('join');
    const isCircle = url.searchParams.get('circle');
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));

    if (joinCode && /^\d{6}$/.test(joinCode)) {
      const linkSecret = hashParams.get('k');
      const secret = linkSecret || joinCode;
      pendingRoomSecretRef.current = secret;
      window.history.replaceState({}, '', '/');
      setTimeout(() => {
        signalingRef.current?.send({
          type: 'join_room',
          code: joinCode,
          device: deviceRef.current,
          keyMode: linkSecret ? 'link' : 'code',
        });
      }, 250);
      showToast(`正在通过加密链接加入房间 ${joinCode}…`);
      return;
    }

    if (isCircle) {
      const secret = hashParams.get('c');
      window.history.replaceState({}, '', '/');
      if (secret && secret.length >= 12) {
        saveCircleSecret(secret);
        setCircleSecret(secret);
        showToast('已绑定到「我的设备圈」，跨网也能一键直连！');
      }
    }
  }, [showToast]);

  const quickShareUrl = useMemo(() => {
    if (!hostedRoomCode) return '';
    return buildQuickShareUrl(hostedRoomCode, hostedRoomSecret);
  }, [hostedRoomCode, hostedRoomSecret]);

  const circleInviteUrl = useMemo(() => buildCircleInviteUrl(circleSecret), [circleSecret]);

  const handleJoinRoomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseQuickShareInput(joinInput);
    if (!parsed) {
      showToast('请输入 6 位数字取件码，或粘贴完整直连链接');
      return;
    }
    pendingRoomSecretRef.current = parsed.secret ?? parsed.code;
    signalingRef.current?.send({
      type: 'join_room',
      code: parsed.code,
      device: deviceRef.current,
      keyMode: parsed.secret ? 'link' : 'code',
    });
    setJoinInput('');
  };

  const handleTapPeer = (peer: OnlinePeer & { isCircle: boolean; isNearby: boolean }) => {
    const roomSecret = generateSecretToken(16);
    pendingDirectInviteRef.current = {
      targetPeerId: peer.peerId,
      scope: peer.isNearby ? 'nearby' : 'circle',
      roomSecret,
    };
    signalingRef.current?.send({
      type: 'create_room',
      device: deviceRef.current,
    });
  };

  const handleJoinCircleByInput = (e: React.FormEvent) => {
    e.preventDefault();
    const secret = parseCircleInviteInput(pairCircleInput);
    if (!secret) {
      showToast('无效的设备圈绑定链接或密钥');
      return;
    }
    saveCircleSecret(secret);
    setCircleSecret(secret);
    setPairCircleInput('');
    setShowCircleModal(false);
    showToast('已加入该设备圈，跨网设备在线即自动显示！');
  };

  const handleSaveDeviceName = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = nameDraft.trim();
    if (!trimmed) return;
    const updated: DeviceInfo = { ...device, name: trimmed };
    setDevice(updated);
    saveDeviceInfo(updated);
    setEditingName(false);
    if (signalingRef.current?.connected) {
      signalingRef.current.send({ type: 'register_nearby', device: updated });
      if (circleHash) {
        signalingRef.current.send({
          type: 'join_circle',
          circleHash,
          device: updated,
        });
      }
    }
    showToast('设备名称已更新');
  };

  const handleClearCheckpoints = async () => {
    const count = await clearAllCheckpoints();
    refreshCheckpoints();
    showToast(count > 0 ? `已清理 ${count} 个未完成的断点缓存并释放磁盘空间` : '本地断点缓存已清空');
  };

  const totalCheckpointBytes = checkpoints.reduce((sum, cp) => sum + cp.ackedOffset, 0);

  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-50 to-slate-100/80 dark:from-slate-950 dark:to-slate-900">
      {/* Minimal Header */}
      <header className="sticky top-0 z-30 border-b border-slate-200/70 bg-white/80 backdrop-blur-md dark:border-slate-800/80 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-sm shadow-blue-500/25">
              <Zap className="h-5 w-5 fill-current" />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-base font-bold tracking-tight text-slate-900 dark:text-white">
                SwiftDrop
              </span>
              <span className="rounded-md bg-blue-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                闪传
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {!activeRoomCode && (
              <button
                type="button"
                onClick={toggleQuickSave}
                className={`hidden items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition sm:inline-flex ${
                  quickSave
                    ? 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                }`}
                title="开启后附近或绑定设备发来连接与文件时免确认自动接收"
              >
                <Zap className="h-3.5 w-3.5" />
                快速接收：{quickSave ? '开' : '关'}
              </button>
            )}

            {editingName ? (
              <form onSubmit={handleSaveDeviceName} className="flex items-center gap-1">
                <input
                  type="text"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  autoFocus
                  maxLength={24}
                  className="w-32 rounded-xl border border-blue-400 bg-white px-2.5 py-1 text-xs outline-none dark:bg-slate-800"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-blue-600 px-2 py-1 text-xs font-medium text-white"
                >
                  保存
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setNameDraft(device.name);
                  setEditingName(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                title="点击修改本机显示名称"
              >
                <DeviceIcon type={device.type} className="h-3.5 w-3.5 text-blue-500" />
                <span className="max-w-[110px] truncate">{device.name}</span>
                <Edit3 className="h-3 w-3 opacity-50" />
              </button>
            )}

            <div
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium ${
                serverConnected
                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                  : 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
              }`}
              title={serverConnected ? '在线' : '正在重连'}
            >
              {serverConnected ? (
                <Wifi className="h-3.5 w-3.5" />
              ) : (
                <WifiOff className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">{serverConnected ? '在线' : '重连中'}</span>
            </div>

            {nativeEnv && (nativeEnv.platform === 'macos' || nativeEnv.platform === 'windows' || nativeEnv.platform === 'linux') && (
              <button
                type="button"
                onClick={() => void openNativeDownloadFolder()}
                className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                title={`接收文件自动保存至：${nativeEnv.downloadDir}`}
              >
                <FolderOpen className="h-3.5 w-3.5 text-blue-500" />
                <span className="hidden md:inline">接收目录</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                setServerUrlDraft(getSavedCustomSignalingUrl() || getSignalingWsUrl());
                setShowServerModal(true);
              }}
              className="rounded-full border border-slate-200 bg-white p-1.5 text-slate-500 transition hover:bg-slate-50 hover:text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:text-white"
              title="服务器设置（切换云端或局域网自建信令）"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
        {!isSecure && (
          <div className="mb-5 flex items-start gap-3 rounded-2xl border border-amber-300/70 bg-amber-50 p-4 text-xs text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div>
              <p className="font-semibold">当前处于非 HTTPS 局域网地址，浏览器已限制端到端加密 API (WebCrypto)</p>
              <p className="mt-1 opacity-85">
                本机测试请访问 <code className="font-mono">http://localhost:5173</code>；手机/Pad 跨设备访问请通过 HTTPS（如 Cloudflare Workers 或 Docker + HTTPS）。
              </p>
            </div>
          </div>
        )}

        {incomingInvite && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-blue-500/30 bg-blue-600 p-4 text-white shadow-lg shadow-blue-600/20">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/15">
                <DeviceIcon type={incomingInvite.fromDevice.type} className="h-5 w-5" />
              </div>
              <div>
                <p className="text-sm font-semibold">
                  「{incomingInvite.fromDevice.name}」想要与你加密互传
                </p>
                <p className="text-xs text-blue-100">
                  {incomingInvite.scope === 'nearby' ? '同局域网附近设备' : '你的已绑定设备圈'} · 端到端加密
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setIncomingInvite(null)}
                className="rounded-xl bg-white/15 px-3.5 py-2 text-xs font-medium transition hover:bg-white/25"
              >
                忽略
              </button>
              <button
                type="button"
                onClick={() => acceptInvite(incomingInvite)}
                className="rounded-xl bg-white px-4 py-2 text-xs font-semibold text-blue-600 shadow-sm transition hover:bg-blue-50"
              >
                立即连接
              </button>
            </div>
          </div>
        )}

        {/* Persisted Leftover Resume Checkpoints Banner (shown in Lobby so user can resume or clear disk cache) */}
        {!activeRoomCode && checkpoints.length > 0 && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-indigo-200/80 bg-indigo-50/70 px-4 py-3 text-xs text-indigo-950 dark:border-indigo-800/60 dark:bg-indigo-950/30 dark:text-indigo-200">
            <div className="flex items-center gap-2.5">
              <HardDrive className="h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
              <span>
                本地保留了 <strong>{checkpoints.length}</strong> 个中断文件的断点缓存（已存{' '}
                <strong>{formatBytes(totalCheckpointBytes)}</strong>）：重新连上并再次发送原文件即可直接续传
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleClearCheckpoints()}
              className="inline-flex items-center gap-1 rounded-xl border border-indigo-300/80 bg-white px-3 py-1.5 font-medium text-rose-600 transition hover:bg-rose-50 dark:border-indigo-700 dark:bg-slate-900 dark:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清除原任务缓存
            </button>
          </div>
        )}

        {/* Active Transfer Workspace OR LocalSend-style Unified Lobby */}
        {activeRoomCode ? (
          <TransferWorkspace
            remoteDevice={remoteDevice}
            roomCode={activeRoomCode}
            connectionMode={connectionMode}
            activeChannels={activeChannels}
            security={security}
            isReady={sessionReady}
            quickSave={quickSave}
            wakeLockActive={wakeLockActive}
            onToggleQuickSave={toggleQuickSave}
            transfers={transfers}
            texts={texts}
            savedFiles={savedFiles}
            saveDirName={saveDirHandle?.name ?? null}
            onSelectSaveDir={setSaveDirHandle}
            onSendFiles={async (sources: FileSliceSource[]) => {
              await sessionRef.current?.sendFiles(sources);
            }}
            onSendText={async (txt: string) => {
              await sessionRef.current?.sendText(txt);
            }}
            onAcceptTransfer={async (id) => {
              await sessionRef.current?.acceptTransfer(id);
            }}
            onRejectTransfer={async (id) => {
              await sessionRef.current?.rejectTransfer(id);
            }}
            onPause={async (id) => {
              await sessionRef.current?.pauseTransfer(id);
            }}
            onResume={async (id) => {
              await sessionRef.current?.resumeTransfer(id);
            }}
            onCancel={async (id) => {
              await sessionRef.current?.cancelTransfer(id);
            }}
            onDiscard={async (id) => {
              await sessionRef.current?.discardTransfer(id);
              showToast('已清除该任务并释放临时缓存');
            }}
            onClearIncomplete={async () => {
              const removed = await sessionRef.current?.discardIncompleteTransfers();
              await clearAllCheckpoints();
              refreshCheckpoints();
              showToast(
                removed && removed.length > 0
                  ? `已清除 ${removed.length} 个未完成任务并释放缓存`
                  : '已清理未完成任务缓存',
              );
            }}
            onRetryReconnect={triggerManualRejoin}
            onDisconnect={() => {
              cleanupSession(true);
              requestNewQuickRoom();
            }}
            onNotify={showToast}
          />
        ) : (
          <div className="space-y-5">
            {/* Hero Section 1: LocalSend-style Instant Nearby + My Devices Radar */}
            <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200/80 dark:bg-slate-900 dark:ring-slate-800 sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                    <Radar className="h-5 w-5" />
                  </div>
                  <div>
                    <h1 className="text-base font-semibold text-slate-900 dark:text-white">
                      附近与我的设备
                    </h1>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      同局域网设备自动发现 · 已绑定设备跨网在线即见 · 点一下直接互传
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setShowCircleModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <Plus className="h-3.5 w-3.5 text-blue-500" />
                  绑定跨网设备
                </button>
              </div>

              <div className="mt-5">
                {discoveredPeers.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/70 px-4 py-10 text-center dark:border-slate-800 dark:bg-slate-800/30">
                    <div className="relative mb-3 flex h-12 w-12 items-center justify-center">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-blue-400/30" />
                      <span className="relative flex h-10 w-10 items-center justify-center rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400">
                        <DeviceIcon type={device.type} className="h-5 w-5" />
                      </span>
                    </div>
                    <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                      正在扫描附近与已绑定的在线设备…
                    </p>
                    <p className="mt-1 max-w-md text-xs text-slate-500 dark:text-slate-400">
                      在同 Wi-Fi 下的手机、Pad 或电脑上打开本页面即可自动出现；不同网络可使用下方取件码或点击右上角「绑定跨网设备」
                    </p>
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {discoveredPeers.map((peer) => (
                      <button
                        key={peer.peerId}
                        type="button"
                        onClick={() => handleTapPeer(peer)}
                        className="group flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50/80 p-4 text-left transition hover:-translate-y-0.5 hover:border-blue-400 hover:bg-blue-50/50 hover:shadow-sm dark:border-slate-700 dark:bg-slate-800/50 dark:hover:border-blue-500/60 dark:hover:bg-blue-950/30"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-white text-blue-600 shadow-sm ring-1 ring-slate-200/80 dark:bg-slate-900 dark:text-blue-400 dark:ring-slate-700">
                            <DeviceIcon type={peer.device.type} className="h-5 w-5" />
                            <span className="absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-slate-900" />
                          </div>
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                              {peer.device.name}
                            </p>
                            <div className="mt-0.5 flex items-center gap-1.5">
                              {peer.isNearby && (
                                <span className="rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                  附近直连
                                </span>
                              )}
                              {peer.isCircle && (
                                <span className="rounded-md bg-blue-500/12 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:text-blue-300">
                                  我的设备
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                        <ArrowRight className="h-4 w-4 shrink-0 text-slate-400 transition group-hover:translate-x-0.5 group-hover:text-blue-600" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Section 2: Compact Cross-Network Quick Share */}
            <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200/80 dark:bg-slate-900 dark:ring-slate-800 sm:p-6">
              <div className="mb-4 flex items-center gap-2">
                <Globe className="h-4 w-4 text-blue-500" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  跨网临时互传（不限局域网 · 免登录）
                </h2>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div className="flex flex-col justify-between rounded-2xl bg-slate-50/90 p-4 ring-1 ring-slate-200/60 dark:bg-slate-800/50 dark:ring-slate-700/60">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      本机取件码（对方输入即可连）
                    </span>
                    <button
                      type="button"
                      onClick={requestNewQuickRoom}
                      className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-200/60 hover:text-slate-700 dark:hover:bg-slate-700"
                      title="换一个取件码"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="my-3 flex items-center justify-between gap-2">
                    <span className="font-mono text-2xl font-bold tracking-[0.24em] text-slate-900 dark:text-white sm:text-3xl">
                      {hostedRoomCode
                        ? `${hostedRoomCode.slice(0, 3)} ${hostedRoomCode.slice(3)}`
                        : '··· ···'}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={async () => {
                          if (!hostedRoomCode) return;
                          await navigator.clipboard.writeText(hostedRoomCode);
                          setCopiedCode(true);
                          setTimeout(() => setCopiedCode(false), 1500);
                        }}
                        className="rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                      >
                        {copiedCode ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          '复制码'
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowQrModal(true)}
                        className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                      >
                        <QrCode className="h-3.5 w-3.5 text-blue-500" />
                        二维码
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={!quickShareUrl}
                    onClick={async () => {
                      await navigator.clipboard.writeText(quickShareUrl);
                      setCopiedLink(true);
                      showToast('已复制加密直连链接，发给对方点开即连');
                      setTimeout(() => setCopiedLink(false), 1800);
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  >
                    {copiedLink ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-500" />
                        已复制直连链接
                      </>
                    ) : (
                      <>
                        <Link2 className="h-3.5 w-3.5 text-blue-500" />
                        复制一键加密直连链接
                      </>
                    )}
                  </button>
                </div>

                <form
                  onSubmit={handleJoinRoomSubmit}
                  className="flex flex-col justify-between rounded-2xl bg-slate-50/90 p-4 ring-1 ring-slate-200/60 dark:bg-slate-800/50 dark:ring-slate-700/60"
                >
                  <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    输入对方的 6 位取件码或直连链接
                  </label>
                  <input
                    type="text"
                    value={joinInput}
                    onChange={(e) => setJoinInput(e.target.value)}
                    placeholder="例如：482910 或粘贴链接"
                    className="my-3 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-center font-mono text-base tracking-widest text-slate-900 outline-none transition placeholder:font-sans placeholder:text-xs placeholder:tracking-normal focus:border-blue-500 dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                  />
                  <button
                    type="submit"
                    disabled={!serverConnected || !joinInput.trim()}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    立即建立加密连接
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </form>
              </div>
            </section>
          </div>
        )}
      </main>

      {/* Modal: Quick Share QR Code */}
      {showQrModal && quickShareUrl && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
          onClick={() => setShowQrModal(false)}
        >
          <div
            className="w-full max-w-sm rounded-3xl bg-white p-6 text-center shadow-2xl dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                扫码直接建立加密传输
              </h3>
              <button
                type="button"
                onClick={() => setShowQrModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="my-4 flex justify-center">
              <QrCodeBox
                value={quickShareUrl}
                size={200}
                label={`房间号 ${hostedRoomCode} · 含端到端密钥`}
              />
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              用手机/Pad 相机扫码打开即自动建连，密钥片段不会经过服务器
            </p>
          </div>
        </div>
      )}

      {/* Modal: Bind Cross-Network Personal Device Circle */}
      {showCircleModal && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
          onClick={() => setShowCircleModal(false)}
        >
          <div
            className="w-full max-w-lg rounded-3xl bg-white p-6 shadow-2xl dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                  绑定你的跨网常用设备
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  绑定一次，以后手机、电脑、Pad 即使不在同一 Wi-Fi 下也能在首页自动互见
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCircleModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid gap-5 sm:grid-cols-2">
              <div className="flex flex-col items-center rounded-2xl bg-slate-50 p-4 text-center dark:bg-slate-800/50">
                <p className="mb-3 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  扫码加入本机设备圈
                </p>
                <QrCodeBox value={circleInviteUrl} size={148} />
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(circleInviteUrl);
                    setCopiedCircleLink(true);
                    showToast('已复制设备圈绑定链接');
                    setTimeout(() => setCopiedCircleLink(false), 1800);
                  }}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  {copiedCircleLink ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      复制绑定链接
                    </>
                  )}
                </button>
              </div>

              <div className="flex flex-col justify-between">
                <form onSubmit={handleJoinCircleByInput} className="space-y-2.5">
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    或粘贴其他设备的绑定链接
                  </p>
                  <input
                    type="text"
                    value={pairCircleInput}
                    onChange={(e) => setPairCircleInput(e.target.value)}
                    placeholder="粘贴设备圈绑定链接…"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                  />
                  <button
                    type="submit"
                    disabled={!pairCircleInput.trim()}
                    className="w-full rounded-xl bg-blue-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-blue-700 disabled:opacity-40"
                  >
                    确认加入设备圈
                  </button>
                </form>

                <div className="mt-4 border-t border-slate-100 pt-3 dark:border-slate-800">
                  <button
                    type="button"
                    onClick={() => {
                      const next = resetCircleSecret();
                      setCircleSecret(next);
                      setCirclePeers([]);
                      showToast('已重置并生成新的设备圈密钥');
                    }}
                    className="text-xs text-slate-400 underline underline-offset-2 hover:text-rose-500"
                  >
                    重置当前设备圈密钥
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Signaling Server Settings */}
      {showServerModal && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
          onClick={() => setShowServerModal(false)}
        >
          <div
            className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                  信令服务器设置
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  支持切换默认云端服务器、自定义域名或局域网自建节点
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowServerModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {nativeEnv && (
              <div className="mb-4 rounded-2xl bg-slate-50 p-3 text-xs text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
                <p className="font-medium text-slate-800 dark:text-slate-100">
                  原生客户端接收目录（流式直写磁盘）
                </p>
                <p className="mt-1 break-all font-mono text-[11px] opacity-80">
                  {nativeEnv.downloadDir}
                </p>
              </div>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const val = serverUrlDraft.trim();
                if (val && !/^wss?:\/\/.+/.test(val)) {
                  showToast('请输入合法的 ws:// 或 wss:// 地址');
                  return;
                }
                saveCustomSignalingUrl(val);
                setShowServerModal(false);
                showToast('服务器地址已保存，正在重新连接…');
                setTimeout(() => window.location.reload(), 400);
              }}
              className="space-y-3"
            >
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
                  WebSocket 信令地址
                </label>
                <input
                  type="text"
                  value={serverUrlDraft}
                  onChange={(e) => setServerUrlDraft(e.target.value)}
                  placeholder={DEFAULT_CLOUD_SIGNALING_URL}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    saveCustomSignalingUrl('');
                    setShowServerModal(false);
                    showToast('已恢复默认信令服务器，正在重连…');
                    setTimeout(() => window.location.reload(), 400);
                  }}
                  className="rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                >
                  恢复默认
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700"
                >
                  保存并重连
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Floating Toast */}
      {toast && (
        <div className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-2xl bg-slate-900/95 px-4 py-2.5 text-xs font-medium text-white shadow-xl backdrop-blur dark:bg-white dark:text-slate-900">
          {toast}
        </div>
      )}
    </div>
  );
}
