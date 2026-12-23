import {
  base64ToBytes,
  bytesToBase64,
  deriveSessionCrypto,
  exportPublicKeyJwk,
  generateEcdhKeyPair,
  generateSecretToken,
  SessionCipher,
} from './crypto.js';
import { decodeChunkFrame, encodeChunkFrame } from './framing.js';
import { StreamingSha256 } from './sha256.js';
import type { SignalingClient } from './signaling.js';
import type {
  ConnectionMode,
  ControlMessage,
  DeviceInfo,
  FileManifestItem,
  FileSliceSource,
  FileStreamSink,
  SecurityVerification,
  SignalingServerMessage,
  TextItem,
  TransferRecord,
} from './types.js';

const DATA_CHANNEL_COUNT = 4; // Parallel striped WebRTC DataChannels for max LAN/WAN speed
const DEFAULT_WEBRTC_CHUNK_SIZE = 128 * 1024; // 128 KB — optimal throughput under 256KB SCTP limit
const WS_RELAY_CHUNK_SIZE = 64 * 1024; // 64 KB — keeps base64 relay frames well under cap
const PIPELINE_BATCH_SIZE = 4; // Concurrent disk slice + AES-GCM encryption pipeline width
const PER_CHANNEL_HIGH_WATER = 4 * 1024 * 1024; // 4 MB per channel (16 MB total pipe)
const PER_CHANNEL_LOW_WATER = 1 * 1024 * 1024; // 1 MB resume threshold
const ACK_EVERY_BYTES = 2 * 1024 * 1024; // Durable checkpoint ACK every 2 MB
const P2P_FALLBACK_TIMEOUT_MS = 7_000;
const ICE_RESTART_FALLBACK_MS = 3_500;

export interface TransferSessionCallbacks {
  onReady?: () => void;
  onConnectionModeChange?: (mode: ConnectionMode) => void;
  onRemoteDevice?: (device: DeviceInfo) => void;
  onSecurityReady?: (verification: SecurityVerification) => void;
  onTextMessage?: (item: TextItem) => void;
  onTransferUpdate?: (record: TransferRecord) => void;
  onTransferRemoved?: (transferId: string) => void;
  onPeerDisconnected?: () => void;
  onError?: (error: string) => void;
  /** Return true (default) for LocalSend-style Quick Save; false to wait for acceptTransfer() */
  shouldAutoAccept?: (manifest: { transferId: string; totalSize: number; files: FileManifestItem[] }) => boolean;
  createReceiveSink: (transferId: string, meta: FileManifestItem) => Promise<FileStreamSink>;
}

interface ActiveSendJob {
  record: TransferRecord;
  sources: FileSliceSource[];
  paused: boolean;
  cancelled: boolean;
  running: boolean;
  shaByFile: Map<number, StreamingSha256>;
  sentOffsetByFile: Map<number, number>;
  /** Set when receiver requests a resume from an earlier offset after a network blip */
  pendingResyncOffsets: Record<number, number> | null;
  resumeWaiter: (() => void) | null;
  lastSpeedSampleAt: number;
  lastSpeedSampleBytes: number;
}

interface ActiveReceiveJob {
  record: TransferRecord;
  manifest: FileManifestItem[];
  accepted: boolean;
  sinks: Map<number, FileStreamSink>;
  shaByFile: Map<number, StreamingSha256>;
  receivedOffsetByFile: Map<number, number>;
  lastAckedByFile: Map<number, number>;
  /** Bounded per-file reorder buffer so parallel DataChannels still write & hash strictly in-order */
  pendingChunksByFile: Map<number, Map<number, Uint8Array>>;
  /** Deferred file_complete if arrived slightly before trailing parallel data chunks */
  pendingCompleteByFile: Map<number, { sha256: string; totalBytes: number }>;
  writeQueue: Promise<void>;
  lastSpeedSampleAt: number;
  lastSpeedSampleBytes: number;
}

function isPrivateOrLocalIp(ip: string): boolean {
  if (!ip) return false;
  if (ip.endsWith('.local')) return true;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  const match172 = /^172\.(\d+)\./.exec(ip);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export class TransferSession {
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private dataChannels: RTCDataChannel[] = [];
  private ecdhKeyPair: CryptoKeyPair | null = null;
  private cipher: SessionCipher | null = null;
  private remotePublicKeyJwk: JsonWebKey | null = null;
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private useWsRelay = false;
  private transportReady = false;
  private iceRestartAttempted = false;
  private nextChannelCursor = 0;
  private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeSignaling: (() => void) | null = null;
  private disposed = false;

  private readonly sendJobs = new Map<string, ActiveSendJob>();
  private readonly receiveJobs = new Map<string, ActiveReceiveJob>();
  private mode: ConnectionMode = 'connecting';
  private security: SecurityVerification = {
    sasCode: '',
    sasEmojis: [],
    e2eeActive: false,
  };

  public readonly roomCode: string;
  public readonly roomSecret: string;
  public isInitiator: boolean;
  public remoteDevice: DeviceInfo | null = null;

  constructor(
    private readonly signaling: SignalingClient,
    private readonly localDevice: DeviceInfo,
    params: {
      roomCode: string;
      roomSecret: string;
      isInitiator: boolean;
      remoteDevice?: DeviceInfo;
    },
    private readonly callbacks: TransferSessionCallbacks,
  ) {
    this.roomCode = params.roomCode;
    this.roomSecret = params.roomSecret;
    this.isInitiator = params.isInitiator;
    if (params.remoteDevice) {
      this.remoteDevice = params.remoteDevice;
    }
  }

  get connectionMode(): ConnectionMode {
    return this.mode;
  }

  get securityInfo(): SecurityVerification {
    return this.security;
  }

  get isReady(): boolean {
    return this.transportReady && this.cipher !== null;
  }

  get activeDataChannelCount(): number {
    return this.dataChannels.filter((c) => c.readyState === 'open').length;
  }

  async start(): Promise<void> {
    if (!this.unsubscribeSignaling) {
      this.unsubscribeSignaling = this.signaling.onMessage((msg) => {
        void this.handleSignalingMessage(msg);
      });
    }
    await this.startTransportHandshake();
  }

  /**
   * Call when signaling drops or peer leaves temporarily: pauses active transfers cleanly
   * in 'reconnecting' state and flushes receive checkpoints without deleting partial files.
   */
  markDisconnectedForReconnect(): void {
    this.clearTimers();
    this.transportReady = false;
    this.setMode('disconnected');

    for (const job of this.sendJobs.values()) {
      if (job.record.status === 'transferring' || job.record.status === 'pending') {
        job.paused = true;
        job.record.status = 'reconnecting';
        job.record.speedBps = 0;
        job.record.etaSeconds = null;
        this.emitTransferUpdate(job.record);
      }
    }

    for (const job of this.receiveJobs.values()) {
      if (job.record.status === 'transferring') {
        job.record.status = 'reconnecting';
        job.record.speedBps = 0;
        job.record.etaSeconds = null;
        for (const [idx, sink] of job.sinks.entries()) {
          const offset = job.receivedOffsetByFile.get(idx) ?? 0;
          if (offset > 0) {
            void sink.checkpoint?.(offset);
          }
        }
        this.emitTransferUpdate(job.record);
      }
    }
  }

  /**
   * Rebuilds E2EE + WebRTC transport after both peers rejoin the same room,
   * automatically resuming all interrupted transfers from their exact durable byte offsets.
   */
  async reconnectTransport(isInitiator: boolean): Promise<void> {
    if (this.disposed) return;
    this.isInitiator = isInitiator;
    this.teardownTransportOnly();
    await this.startTransportHandshake();
  }

  private teardownTransportOnly(): void {
    this.clearTimers();
    this.transportReady = false;
    this.useWsRelay = false;
    this.iceRestartAttempted = false;
    this.cipher = null;
    this.ecdhKeyPair = null;
    this.remotePublicKeyJwk = null;
    this.pendingIceCandidates = [];
    this.security = { sasCode: '', sasEmojis: [], e2eeActive: false };

    try {
      this.controlChannel?.close();
      for (const ch of this.dataChannels) {
        ch.close();
      }
      this.pc?.close();
    } catch {
      // Ignore close errors
    }
    this.controlChannel = null;
    this.dataChannels = [];
    this.pc = null;
  }

  private async startTransportHandshake(): Promise<void> {
    this.setMode('connecting');
    this.ecdhKeyPair = await generateEcdhKeyPair();
    const localPubJwk = await exportPublicKeyJwk(this.ecdhKeyPair.publicKey);

    this.signaling.send({
      type: 'signal',
      code: this.roomCode,
      payload: {
        kind: 'ecdh_pub',
        jwk: localPubJwk,
        device: this.localDevice,
      },
    });

    if (typeof RTCPeerConnection === 'undefined') {
      this.activateWsRelay(true);
      return;
    }

    this.setupPeerConnection();
    this.startFallbackTimer(P2P_FALLBACK_TIMEOUT_MS);

    if (this.isInitiator) {
      await this.createAndSendOffer(false);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.unsubscribeSignaling?.();
    this.unsubscribeSignaling = null;

    for (const job of this.sendJobs.values()) {
      job.cancelled = true;
      job.resumeWaiter?.();
    }
    this.sendJobs.clear();

    for (const job of this.receiveJobs.values()) {
      for (const sink of job.sinks.values()) {
        void sink.abort?.();
      }
    }
    this.receiveJobs.clear();

    try {
      this.controlChannel?.close();
      for (const ch of this.dataChannels) {
        ch.close();
      }
      this.pc?.close();
    } catch {
      // Ignore close errors
    }
    this.controlChannel = null;
    this.dataChannels = [];
    this.pc = null;
    this.setMode('disconnected');
  }

  async sendText(text: string): Promise<TextItem> {
    this.ensureReady();
    const item: TextItem = {
      id: generateSecretToken(8),
      direction: 'send',
      text,
      timestamp: Date.now(),
    };
    await this.sendControl({
      type: 'text',
      id: item.id,
      text: item.text,
      timestamp: item.timestamp,
    });
    this.callbacks.onTextMessage?.(item);
    return item;
  }

  async sendFiles(sources: FileSliceSource[]): Promise<string> {
    this.ensureReady();
    if (sources.length === 0) {
      throw new Error('No files selected');
    }

    const transferId = generateSecretToken(9);
    const filesManifest: FileManifestItem[] = sources.map((src, idx) => {
      const rel = src.relativePath || src.name;
      const lm = src.lastModified || 0;
      return {
        index: idx,
        name: src.name,
        relativePath: rel,
        size: src.size,
        mimeType: src.mimeType || 'application/octet-stream',
        lastModified: lm || Date.now(),
        fileKey: `${rel}::${src.size}::${lm}`,
      };
    });

    const totalSize = filesManifest.reduce((acc, f) => acc + f.size, 0);
    const now = Date.now();
    const record: TransferRecord = {
      transferId,
      direction: 'send',
      status: 'pending',
      totalSize,
      transferredBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      startedAt: now,
      files: filesManifest.map((f) => ({
        index: f.index,
        name: f.name,
        relativePath: f.relativePath,
        size: f.size,
        mimeType: f.mimeType,
        transferredBytes: 0,
        ackedBytes: 0,
        status: 'pending',
      })),
    };

    const job: ActiveSendJob = {
      record,
      sources,
      paused: false,
      cancelled: false,
      running: false,
      shaByFile: new Map(),
      sentOffsetByFile: new Map(),
      pendingResyncOffsets: null,
      resumeWaiter: null,
      lastSpeedSampleAt: now,
      lastSpeedSampleBytes: 0,
    };

    this.sendJobs.set(transferId, job);
    this.emitTransferUpdate(record);

    await this.sendControl({
      type: 'transfer_offer',
      transferId,
      totalSize,
      files: filesManifest,
      timestamp: now,
    });

    return transferId;
  }

  async acceptTransfer(transferId: string): Promise<void> {
    const job = this.receiveJobs.get(transferId);
    if (!job || job.accepted) return;
    job.accepted = true;
    job.record.awaitingAccept = false;
    job.record.status = 'transferring';
    job.lastSpeedSampleAt = Date.now();

    const resumeOffsets: Record<number, number> = {};
    let totalResumed = 0;
    for (const f of job.manifest) {
      const sink = await this.callbacks.createReceiveSink(transferId, f);
      const sha = new StreamingSha256();
      let initialOffset = 0;

      // Cross-refresh persistent resume: if sink already holds verified prefix bytes on disk, hash & resume from there!
      if (
        typeof sink.initialOffset === 'number' &&
        sink.initialOffset > 0 &&
        sink.initialOffset < f.size &&
        typeof sink.readExistingSlice === 'function'
      ) {
        initialOffset = sink.initialOffset;
        let pos = 0;
        const step = 256 * 1024;
        while (pos < initialOffset) {
          const end = Math.min(pos + step, initialOffset);
          const slice = await sink.readExistingSlice(pos, end);
          sha.update(slice);
          pos = end;
        }
      }

      job.sinks.set(f.index, sink);
      job.shaByFile.set(f.index, sha);
      job.receivedOffsetByFile.set(f.index, initialOffset);
      job.lastAckedByFile.set(f.index, initialOffset);
      job.pendingChunksByFile.set(f.index, new Map());
      resumeOffsets[f.index] = initialOffset;

      const fileProg = job.record.files[f.index];
      if (fileProg && initialOffset > 0) {
        fileProg.transferredBytes = initialOffset;
        fileProg.ackedBytes = initialOffset;
        fileProg.resumedFromBytes = initialOffset;
      }
      totalResumed += initialOffset;
    }

    job.record.transferredBytes = totalResumed;
    job.lastSpeedSampleBytes = totalResumed;
    this.emitTransferUpdate(job.record);
    await this.sendControl({
      type: 'transfer_accept',
      transferId,
      resumeOffsets,
    });
  }

  async rejectTransfer(transferId: string, reason = '对方拒绝了此次传输'): Promise<void> {
    const job = this.receiveJobs.get(transferId);
    if (!job) return;
    job.record.awaitingAccept = false;
    job.record.status = 'cancelled';
    job.record.error = reason;
    this.emitTransferUpdate(job.record);
    await this.sendControl({ type: 'transfer_reject', transferId, reason });
  }

  async pauseTransfer(transferId: string): Promise<void> {
    const sendJob = this.sendJobs.get(transferId);
    if (sendJob) {
      sendJob.paused = true;
      sendJob.record.status = 'paused';
      sendJob.record.speedBps = 0;
      sendJob.record.etaSeconds = null;
      this.emitTransferUpdate(sendJob.record);
      await this.sendControl({ type: 'transfer_pause', transferId });
      return;
    }

    const recvJob = this.receiveJobs.get(transferId);
    if (recvJob) {
      recvJob.record.status = 'paused';
      recvJob.record.speedBps = 0;
      recvJob.record.etaSeconds = null;
      this.emitTransferUpdate(recvJob.record);
      await this.sendControl({ type: 'transfer_pause', transferId });
    }
  }

  async resumeTransfer(transferId: string): Promise<void> {
    const sendJob = this.sendJobs.get(transferId);
    if (sendJob) {
      sendJob.paused = false;
      sendJob.record.status = 'transferring';
      sendJob.lastSpeedSampleAt = Date.now();
      sendJob.lastSpeedSampleBytes = sendJob.record.transferredBytes;
      this.emitTransferUpdate(sendJob.record);
      const offsets: Record<number, number> = {};
      for (const f of sendJob.record.files) {
        offsets[f.index] = f.ackedBytes || sendJob.sentOffsetByFile.get(f.index) || 0;
      }
      await this.sendControl({ type: 'transfer_resume', transferId, resumeOffsets: offsets });
      sendJob.resumeWaiter?.();
      sendJob.resumeWaiter = null;
      if (!sendJob.running) {
        void this.runSendLoop(sendJob, offsets);
      }
      return;
    }

    const recvJob = this.receiveJobs.get(transferId);
    if (recvJob) {
      const resumeOffsets: Record<number, number> = {};
      for (const f of recvJob.record.files) {
        resumeOffsets[f.index] = recvJob.receivedOffsetByFile.get(f.index) ?? 0;
      }
      recvJob.record.status = 'transferring';
      recvJob.lastSpeedSampleAt = Date.now();
      recvJob.lastSpeedSampleBytes = recvJob.record.transferredBytes;
      this.emitTransferUpdate(recvJob.record);
      await this.sendControl({ type: 'transfer_resume', transferId, resumeOffsets });
    }
  }

  async cancelTransfer(transferId: string): Promise<void> {
    const sendJob = this.sendJobs.get(transferId);
    if (sendJob) {
      sendJob.cancelled = true;
      sendJob.paused = false;
      sendJob.resumeWaiter?.();
      sendJob.record.status = 'cancelled';
      sendJob.record.speedBps = 0;
      this.emitTransferUpdate(sendJob.record);
      if (this.isReady) {
        await this.sendControl({ type: 'transfer_cancel', transferId }).catch(() => {});
      }
      return;
    }

    const recvJob = this.receiveJobs.get(transferId);
    if (recvJob) {
      recvJob.record.status = 'cancelled';
      recvJob.record.speedBps = 0;
      for (const sink of recvJob.sinks.values()) {
        await sink.abort?.();
      }
      this.emitTransferUpdate(recvJob.record);
      if (this.isReady) {
        await this.sendControl({ type: 'transfer_cancel', transferId }).catch(() => {});
      }
    }
  }

  /**
   * Discards and removes a task completely (aborts partial disk files & clears UI record).
   * Safe to call even when completely offline / network never recovers.
   */
  async discardTransfer(transferId: string): Promise<void> {
    const sendJob = this.sendJobs.get(transferId);
    if (sendJob) {
      const wasActive =
        sendJob.record.status === 'transferring' ||
        sendJob.record.status === 'paused' ||
        sendJob.record.status === 'reconnecting' ||
        sendJob.record.status === 'pending';
      sendJob.cancelled = true;
      sendJob.paused = false;
      sendJob.resumeWaiter?.();
      this.sendJobs.delete(transferId);
      if (wasActive && this.isReady) {
        await this.sendControl({ type: 'transfer_cancel', transferId }).catch(() => {});
      }
      this.callbacks.onTransferRemoved?.(transferId);
      return;
    }

    const recvJob = this.receiveJobs.get(transferId);
    if (recvJob) {
      const wasIncomplete = recvJob.record.status !== 'completed';
      if (wasIncomplete) {
        for (const sink of recvJob.sinks.values()) {
          await sink.abort?.();
        }
        if (this.isReady) {
          await this.sendControl({ type: 'transfer_cancel', transferId }).catch(() => {});
        }
      }
      this.receiveJobs.delete(transferId);
      this.callbacks.onTransferRemoved?.(transferId);
    }
  }

  /** Discards all non-completed tasks (reconnecting / paused / failed / cancelled / pending). */
  async discardIncompleteTransfers(): Promise<string[]> {
    const toRemove: string[] = [];
    for (const [id, job] of this.sendJobs.entries()) {
      if (job.record.status !== 'completed') toRemove.push(id);
    }
    for (const [id, job] of this.receiveJobs.entries()) {
      if (job.record.status !== 'completed') toRemove.push(id);
    }
    for (const id of toRemove) {
      await this.discardTransfer(id);
    }
    return toRemove;
  }

  private getOptimalChunkSize(): number {
    if (this.useWsRelay) {
      return WS_RELAY_CHUNK_SIZE;
    }
    const maxMsg = this.pc?.sctp?.maxMessageSize;
    if (typeof maxMsg === 'number' && Number.isFinite(maxMsg) && maxMsg > 16 * 1024) {
      // Leave comfortable 4KB headroom for framing + AES-GCM tag
      return Math.max(32 * 1024, Math.min(DEFAULT_WEBRTC_CHUNK_SIZE, Math.floor(maxMsg - 4096)));
    }
    return DEFAULT_WEBRTC_CHUNK_SIZE;
  }

  private setupPeerConnection(): void {
    const pc = new RTCPeerConnection({
      iceServers: this.signaling.iceServers,
      iceCandidatePoolSize: 4,
    });
    this.pc = pc;

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.signaling.send({
          type: 'signal',
          code: this.roomCode,
          payload: { kind: 'ice', candidate: ev.candidate.toJSON() },
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') {
        this.clearFallbackTimer();
        this.iceRestartAttempted = false;
        void this.detectConnectionMode();
        this.startStatsPolling();
      } else if (state === 'failed') {
        if (!this.useWsRelay) {
          this.activateWsRelay(true);
        }
      } else if (state === 'disconnected' && !this.useWsRelay) {
        // Attempt self-healing ICE restart once before failing over to E2EE WS relay
        if (this.isInitiator && !this.iceRestartAttempted) {
          this.iceRestartAttempted = true;
          void this.createAndSendOffer(true);
        }
        this.startFallbackTimer(ICE_RESTART_FALLBACK_MS);
      }
    };

    if (this.isInitiator) {
      const ctrl = pc.createDataChannel('control', { ordered: true });
      this.attachControlChannel(ctrl);
      for (let i = 0; i < DATA_CHANNEL_COUNT; i++) {
        const ch = pc.createDataChannel(`data-${i}`, { ordered: true });
        this.attachDataChannel(ch);
      }
    } else {
      pc.ondatachannel = (ev) => {
        if (ev.channel.label === 'control') {
          this.attachControlChannel(ev.channel);
        } else if (ev.channel.label.startsWith('data')) {
          this.attachDataChannel(ev.channel);
        }
      };
    }
  }

  private attachControlChannel(ch: RTCDataChannel): void {
    ch.binaryType = 'arraybuffer';
    this.controlChannel = ch;
    ch.onopen = () => this.checkTransportReady();
    ch.onmessage = (ev) => {
      const bytes = this.toUint8Array(ev.data);
      void this.handleEncryptedControlPacket(bytes);
    };
  }

  private attachDataChannel(ch: RTCDataChannel): void {
    ch.binaryType = 'arraybuffer';
    ch.bufferedAmountLowThreshold = PER_CHANNEL_LOW_WATER;
    this.dataChannels.push(ch);
    ch.onopen = () => this.checkTransportReady();
    ch.onmessage = (ev) => {
      const bytes = this.toUint8Array(ev.data);
      void this.handleEncryptedDataPacket(bytes);
    };
  }

  private async createAndSendOffer(iceRestart: boolean): Promise<void> {
    if (!this.pc) return;
    try {
      const offer = await this.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      await this.pc.setLocalDescription(offer);
      this.signaling.send({
        type: 'signal',
        code: this.roomCode,
        payload: { kind: 'offer', sdp: offer },
      });
    } catch {
      if (iceRestart && !this.useWsRelay) {
        this.activateWsRelay(true);
      }
    }
  }

  private async handleSignalingMessage(msg: SignalingServerMessage): Promise<void> {
    if (this.disposed) return;

    if (msg.type === 'peer_left' && msg.code === this.roomCode) {
      this.markDisconnectedForReconnect();
      this.callbacks.onPeerDisconnected?.();
      return;
    }

    if (msg.type === 'relay_frame' && msg.code === this.roomCode) {
      if (!this.useWsRelay) {
        this.activateWsRelay(false);
      }
      const bytes = base64ToBytes(msg.data);
      if (msg.channel === 'control') {
        await this.handleEncryptedControlPacket(bytes);
      } else {
        await this.handleEncryptedDataPacket(bytes);
      }
      return;
    }

    if (msg.type !== 'signal' || msg.code !== this.roomCode) {
      return;
    }

    const payload = msg.payload;
    try {
      if (payload.kind === 'ecdh_pub') {
        const hadRemoteKey = this.remotePublicKeyJwk !== null;
        this.remotePublicKeyJwk = payload.jwk;
        this.remoteDevice = payload.device;
        this.callbacks.onRemoteDevice?.(payload.device);
        await this.tryDeriveSessionCrypto();
        if (!hadRemoteKey && this.ecdhKeyPair) {
          const localPubJwk = await exportPublicKeyJwk(this.ecdhKeyPair.publicKey);
          this.signaling.send({
            type: 'signal',
            code: this.roomCode,
            payload: { kind: 'ecdh_pub', jwk: localPubJwk, device: this.localDevice },
          });
        }
        return;
      }

      if (payload.kind === 'use_ws_relay') {
        this.activateWsRelay(false);
        return;
      }

      if (!this.pc) return;

      if (payload.kind === 'offer') {
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await this.flushPendingIce();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.signaling.send({
          type: 'signal',
          code: this.roomCode,
          payload: { kind: 'answer', sdp: answer },
        });
      } else if (payload.kind === 'answer') {
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await this.flushPendingIce();
      } else if (payload.kind === 'ice') {
        if (this.pc.remoteDescription) {
          await this.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        } else {
          this.pendingIceCandidates.push(payload.candidate);
        }
      }
    } catch (err) {
      this.callbacks.onError?.(err instanceof Error ? err.message : String(err));
    }
  }

  private async flushPendingIce(): Promise<void> {
    if (!this.pc) return;
    while (this.pendingIceCandidates.length > 0) {
      const candidate = this.pendingIceCandidates.shift()!;
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
  }

  private async tryDeriveSessionCrypto(): Promise<void> {
    if (!this.ecdhKeyPair || !this.remotePublicKeyJwk || this.cipher) return;

    const derived = await deriveSessionCrypto({
      localPrivateKey: this.ecdhKeyPair.privateKey,
      remotePublicKeyJwk: this.remotePublicKeyJwk,
      roomSecret: this.roomSecret,
      isInitiator: this.isInitiator,
    });

    this.cipher = derived.cipher;
    this.security = {
      sasCode: derived.sasCode,
      sasEmojis: derived.sasEmojis,
      e2eeActive: true,
    };
    this.callbacks.onSecurityReady?.(this.security);
    this.checkTransportReady();
  }

  private checkTransportReady(): void {
    const webrtcOpen =
      this.controlChannel?.readyState === 'open' &&
      this.dataChannels.some((ch) => ch.readyState === 'open');

    if ((webrtcOpen || this.useWsRelay) && this.cipher) {
      const wasReady = this.transportReady;
      this.transportReady = true;
      this.clearFallbackTimer();
      if (!wasReady) {
        if (this.useWsRelay) {
          this.setMode('ws-relay');
        } else {
          void this.detectConnectionMode();
        }
        this.callbacks.onReady?.();
        void this.sendControl({
          type: 'hello',
          device: this.localDevice,
          protocolVersion: 1,
        });
        // Auto-resume any interrupted receive jobs as soon as encrypted transport comes back!
        for (const job of this.receiveJobs.values()) {
          if (job.accepted && job.record.status === 'reconnecting') {
            const resumeOffsets: Record<number, number> = {};
            for (const f of job.record.files) {
              resumeOffsets[f.index] = job.receivedOffsetByFile.get(f.index) ?? 0;
            }
            job.record.status = 'transferring';
            job.lastSpeedSampleAt = Date.now();
            job.lastSpeedSampleBytes = job.record.transferredBytes;
            this.emitTransferUpdate(job.record);
            void this.sendControl({
              type: 'transfer_resume',
              transferId: job.record.transferId,
              resumeOffsets,
            });
          }
        }
      }
    }
  }

  private activateWsRelay(notifyPeer: boolean): void {
    if (this.useWsRelay) return;
    this.useWsRelay = true;
    this.clearFallbackTimer();
    this.setMode('ws-relay');
    if (notifyPeer) {
      this.signaling.send({
        type: 'signal',
        code: this.roomCode,
        payload: { kind: 'use_ws_relay' },
      });
    }
    this.checkTransportReady();

    // Self-heal any in-flight receive jobs by asking sender to resume from exact durable byte offsets
    if (this.cipher) {
      for (const job of this.receiveJobs.values()) {
        if (job.accepted && job.record.status === 'transferring') {
          const resumeOffsets: Record<number, number> = {};
          for (const f of job.record.files) {
            resumeOffsets[f.index] = job.receivedOffsetByFile.get(f.index) ?? 0;
          }
          void this.sendControl({
            type: 'transfer_resume',
            transferId: job.record.transferId,
            resumeOffsets,
          });
        }
      }
    }
  }

  private async detectConnectionMode(): Promise<void> {
    if (this.useWsRelay) {
      this.setMode('ws-relay');
      return;
    }
    if (!this.pc) return;
    try {
      const stats = await this.pc.getStats();
      let selectedPair: Record<string, unknown> | null = null;
      const candidates = new Map<string, Record<string, unknown>>();

      stats.forEach((report) => {
        const rec = report as unknown as Record<string, unknown>;
        if (rec['type'] === 'local-candidate' || rec['type'] === 'remote-candidate') {
          candidates.set(String(rec['id']), rec);
        } else if (
          rec['type'] === 'candidate-pair' &&
          (rec['selected'] === true || rec['state'] === 'succeeded')
        ) {
          if (!selectedPair || rec['selected'] === true) {
            selectedPair = rec;
          }
        }
      });

      if (!selectedPair) {
        if (this.transportReady) this.setMode('p2p');
        return;
      }

      const local = candidates.get(String(selectedPair['localCandidateId']));
      const remote = candidates.get(String(selectedPair['remoteCandidateId']));
      const localType = String(local?.['candidateType'] ?? '');
      const remoteType = String(remote?.['candidateType'] ?? '');
      const remoteAddr = String(remote?.['address'] ?? remote?.['ip'] ?? '');

      if (localType === 'relay' || remoteType === 'relay') {
        this.setMode('turn');
      } else if (localType === 'host' && remoteType === 'host' && isPrivateOrLocalIp(remoteAddr)) {
        this.setMode('lan');
      } else if (localType === 'host' && remoteType === 'host') {
        this.setMode('lan');
      } else {
        this.setMode('p2p');
      }
    } catch {
      if (this.transportReady && this.mode === 'connecting') {
        this.setMode('p2p');
      }
    }
  }

  private startFallbackTimer(ms = P2P_FALLBACK_TIMEOUT_MS): void {
    this.clearFallbackTimer();
    this.fallbackTimer = setTimeout(() => {
      if (!this.disposed && !this.useWsRelay) {
        const channelsHealthy =
          this.controlChannel?.readyState === 'open' &&
          this.dataChannels.some((ch) => ch.readyState === 'open');
        if (!this.transportReady || !channelsHealthy || this.pc?.iceConnectionState === 'disconnected') {
          this.activateWsRelay(true);
        }
      }
    }, ms);
  }

  private clearFallbackTimer(): void {
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  private startStatsPolling(): void {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      if (!this.disposed && !this.useWsRelay) {
        void this.detectConnectionMode();
      }
    }, 5_000);
  }

  private clearTimers(): void {
    this.clearFallbackTimer();
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private setMode(next: ConnectionMode): void {
    if (this.mode !== next) {
      this.mode = next;
      this.callbacks.onConnectionModeChange?.(next);
    }
  }

  private ensureReady(): void {
    if (!this.isReady) {
      throw new Error('Encrypted session is not ready yet');
    }
  }

  private async sendControl(msg: ControlMessage): Promise<void> {
    if (!this.cipher) {
      throw new Error('Cipher not initialized');
    }
    const encrypted = await this.cipher.encryptJson(msg);
    if (!this.useWsRelay && this.controlChannel?.readyState === 'open') {
      this.controlChannel.send(encrypted as Uint8Array<ArrayBuffer>);
    } else {
      this.signaling.send({
        type: 'relay_frame',
        code: this.roomCode,
        channel: 'control',
        data: bytesToBase64(encrypted),
      });
    }
  }

  private pickLeastBufferedChannel(): RTCDataChannel | null {
    const open = this.dataChannels.filter((ch) => ch.readyState === 'open');
    if (open.length === 0) return null;
    // Prefer channel with lowest bufferedAmount for balanced multi-channel striping
    let best = open[this.nextChannelCursor % open.length]!;
    this.nextChannelCursor = (this.nextChannelCursor + 1) % open.length;
    for (const ch of open) {
      if (ch.bufferedAmount < best.bufferedAmount) {
        best = ch;
      }
    }
    return best;
  }

  private async sendDataBytes(encryptedPacket: Uint8Array): Promise<void> {
    if (!this.useWsRelay) {
      const ch = this.pickLeastBufferedChannel();
      if (ch) {
        await this.waitForDataChannelDrain(ch);
        if (ch.readyState === 'open' && !this.useWsRelay) {
          ch.send(encryptedPacket as Uint8Array<ArrayBuffer>);
          return;
        }
      }
    }

    this.signaling.send({
      type: 'relay_frame',
      code: this.roomCode,
      channel: 'data',
      data: bytesToBase64(encryptedPacket),
    });
    await new Promise((r) => setTimeout(r, 1));
  }

  private waitForDataChannelDrain(ch: RTCDataChannel): Promise<void> {
    if (ch.bufferedAmount < PER_CHANNEL_HIGH_WATER) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        ch.removeEventListener('bufferedamountlow', onLow);
        clearInterval(poll);
        resolve();
      };
      const onLow = () => {
        if (ch.bufferedAmount <= PER_CHANNEL_LOW_WATER) done();
      };
      ch.addEventListener('bufferedamountlow', onLow);
      const poll = setInterval(() => {
        if (this.useWsRelay || ch.readyState !== 'open' || ch.bufferedAmount <= PER_CHANNEL_LOW_WATER) {
          done();
        }
      }, 15);
    });
  }

  private async handleEncryptedControlPacket(packet: Uint8Array): Promise<void> {
    if (!this.cipher) return;
    try {
      const msg = await this.cipher.decryptJson<ControlMessage>(packet);
      await this.handleControlMessage(msg);
    } catch (err) {
      this.callbacks.onError?.(
        `Failed to decrypt control message: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handleControlMessage(msg: ControlMessage): Promise<void> {
    switch (msg.type) {
      case 'hello': {
        this.remoteDevice = msg.device;
        this.callbacks.onRemoteDevice?.(msg.device);
        return;
      }

      case 'text': {
        this.callbacks.onTextMessage?.({
          id: msg.id,
          direction: 'receive',
          text: msg.text,
          timestamp: msg.timestamp,
        });
        return;
      }

      case 'transfer_offer': {
        const now = Date.now();
        const autoAccept =
          this.callbacks.shouldAutoAccept?.({
            transferId: msg.transferId,
            totalSize: msg.totalSize,
            files: msg.files,
          }) ?? true;

        const record: TransferRecord = {
          transferId: msg.transferId,
          direction: 'receive',
          status: autoAccept ? 'transferring' : 'pending',
          totalSize: msg.totalSize,
          transferredBytes: 0,
          speedBps: 0,
          etaSeconds: null,
          startedAt: now,
          awaitingAccept: !autoAccept,
          files: msg.files.map((f) => ({
            index: f.index,
            name: f.name,
            relativePath: f.relativePath,
            size: f.size,
            mimeType: f.mimeType,
            transferredBytes: 0,
            ackedBytes: 0,
            status: 'pending',
          })),
        };

        const job: ActiveReceiveJob = {
          record,
          manifest: msg.files,
          accepted: false,
          sinks: new Map(),
          shaByFile: new Map(),
          receivedOffsetByFile: new Map(),
          lastAckedByFile: new Map(),
          pendingChunksByFile: new Map(),
          pendingCompleteByFile: new Map(),
          writeQueue: Promise.resolve(),
          lastSpeedSampleAt: now,
          lastSpeedSampleBytes: 0,
        };
        this.receiveJobs.set(msg.transferId, job);

        if (autoAccept) {
          await this.acceptTransfer(msg.transferId);
        } else {
          this.emitTransferUpdate(record);
        }
        return;
      }

      case 'transfer_accept': {
        const job = this.sendJobs.get(msg.transferId);
        if (!job || job.cancelled) return;
        job.record.status = 'transferring';
        job.lastSpeedSampleAt = Date.now();
        this.emitTransferUpdate(job.record);
        void this.runSendLoop(job, msg.resumeOffsets);
        return;
      }

      case 'transfer_reject': {
        const job = this.sendJobs.get(msg.transferId);
        if (!job) return;
        job.cancelled = true;
        job.record.status = 'cancelled';
        job.record.error = msg.reason ?? '对方拒绝了此次传输';
        this.emitTransferUpdate(job.record);
        return;
      }

      case 'transfer_pause': {
        const sendJob = this.sendJobs.get(msg.transferId);
        if (sendJob) {
          sendJob.paused = true;
          sendJob.record.status = 'paused';
          sendJob.record.speedBps = 0;
          sendJob.record.etaSeconds = null;
          this.emitTransferUpdate(sendJob.record);
        }
        const recvJob = this.receiveJobs.get(msg.transferId);
        if (recvJob) {
          recvJob.record.status = 'paused';
          recvJob.record.speedBps = 0;
          recvJob.record.etaSeconds = null;
          this.emitTransferUpdate(recvJob.record);
        }
        return;
      }

      case 'transfer_resume': {
        const sendJob = this.sendJobs.get(msg.transferId);
        if (sendJob && !sendJob.cancelled) {
          sendJob.paused = false;
          sendJob.record.status = 'transferring';
          sendJob.lastSpeedSampleAt = Date.now();
          sendJob.lastSpeedSampleBytes = sendJob.record.transferredBytes;
          this.emitTransferUpdate(sendJob.record);
          if (sendJob.running) {
            sendJob.pendingResyncOffsets = msg.resumeOffsets;
            sendJob.resumeWaiter?.();
            sendJob.resumeWaiter = null;
          } else {
            void this.runSendLoop(sendJob, msg.resumeOffsets);
          }
        }
        const recvJob = this.receiveJobs.get(msg.transferId);
        if (recvJob) {
          recvJob.record.status = 'transferring';
          recvJob.lastSpeedSampleAt = Date.now();
          recvJob.lastSpeedSampleBytes = recvJob.record.transferredBytes;
          this.emitTransferUpdate(recvJob.record);
        }
        return;
      }

      case 'transfer_cancel': {
        const sendJob = this.sendJobs.get(msg.transferId);
        if (sendJob) {
          sendJob.cancelled = true;
          sendJob.paused = false;
          sendJob.resumeWaiter?.();
          sendJob.record.status = 'cancelled';
          sendJob.record.speedBps = 0;
          this.emitTransferUpdate(sendJob.record);
        }
        const recvJob = this.receiveJobs.get(msg.transferId);
        if (recvJob) {
          recvJob.record.status = 'cancelled';
          recvJob.record.speedBps = 0;
          for (const sink of recvJob.sinks.values()) {
            await sink.abort?.();
          }
          this.emitTransferUpdate(recvJob.record);
        }
        return;
      }

      case 'chunk_ack': {
        const sendJob = this.sendJobs.get(msg.transferId);
        if (!sendJob) return;
        const fileProg = sendJob.record.files[msg.fileIndex];
        if (fileProg) {
          fileProg.ackedBytes = Math.max(fileProg.ackedBytes, msg.ackedOffset);
          this.emitTransferUpdate(sendJob.record);
        }
        return;
      }

      case 'file_complete': {
        const recvJob = this.receiveJobs.get(msg.transferId);
        if (!recvJob) return;
        recvJob.writeQueue = recvJob.writeQueue.then(async () => {
          recvJob.pendingCompleteByFile.set(msg.fileIndex, {
            sha256: msg.sha256,
            totalBytes: msg.totalBytes,
          });
          await this.tryFinalizeReceivedFile(recvJob, msg.fileIndex);
        });
        return;
      }

      case 'file_verified': {
        const sendJob = this.sendJobs.get(msg.transferId);
        if (!sendJob) return;
        const fileProg = sendJob.record.files[msg.fileIndex];
        if (!fileProg) return;
        fileProg.sha256 = msg.actualHash;
        fileProg.verified = msg.ok;
        fileProg.transferredBytes = fileProg.size;
        fileProg.ackedBytes = fileProg.size;
        fileProg.status = msg.ok ? 'completed' : 'failed';
        if (!msg.ok) {
          fileProg.error = 'Integrity mismatch on receiver';
        }

        sendJob.record.transferredBytes = sendJob.record.files.reduce(
          (sum, f) => sum + f.transferredBytes,
          0,
        );

        const allDone = sendJob.record.files.every(
          (f) => f.status === 'completed' || f.status === 'failed',
        );
        if (allDone) {
          const anyFailed = sendJob.record.files.some((f) => f.status === 'failed');
          sendJob.record.status = anyFailed ? 'failed' : 'completed';
          sendJob.record.completedAt = Date.now();
          sendJob.record.speedBps = 0;
          sendJob.record.etaSeconds = 0;
        }
        this.emitTransferUpdate(sendJob.record);
        return;
      }
    }
  }

  private async tryFinalizeReceivedFile(
    recvJob: ActiveReceiveJob,
    fileIndex: number,
  ): Promise<void> {
    const completeInfo = recvJob.pendingCompleteByFile.get(fileIndex);
    if (!completeInfo) return;

    const received = recvJob.receivedOffsetByFile.get(fileIndex) ?? 0;
    if (received < completeInfo.totalBytes) {
      // Trailing parallel chunks are still in flight; will finalize automatically once received === totalBytes
      return;
    }

    recvJob.pendingCompleteByFile.delete(fileIndex);
    const fileProg = recvJob.record.files[fileIndex];
    const sink = recvJob.sinks.get(fileIndex);
    const sha = recvJob.shaByFile.get(fileIndex);
    if (!fileProg || !sink || !sha) return;

    const actualHash = sha.digestHex();
    const ok = actualHash === completeInfo.sha256;
    fileProg.sha256 = actualHash;
    fileProg.verified = ok;
    fileProg.transferredBytes = completeInfo.totalBytes;
    fileProg.ackedBytes = completeInfo.totalBytes;

    if (ok) {
      await sink.finalize({
        index: fileProg.index,
        name: fileProg.name,
        relativePath: fileProg.relativePath,
        size: fileProg.size,
        mimeType: fileProg.mimeType,
        lastModified: Date.now(),
      });
      fileProg.status = 'completed';
    } else {
      fileProg.status = 'failed';
      fileProg.error = 'SHA-256 verification failed';
    }

    recvJob.record.transferredBytes = recvJob.record.files.reduce(
      (sum, f) => sum + f.transferredBytes,
      0,
    );

    await this.sendControl({
      type: 'file_verified',
      transferId: recvJob.record.transferId,
      fileIndex,
      ok,
      expectedHash: completeInfo.sha256,
      actualHash,
    });

    const allDone = recvJob.record.files.every(
      (f) => f.status === 'completed' || f.status === 'failed',
    );
    if (allDone) {
      const anyFailed = recvJob.record.files.some((f) => f.status === 'failed');
      recvJob.record.status = anyFailed ? 'failed' : 'completed';
      recvJob.record.completedAt = Date.now();
      recvJob.record.speedBps = 0;
      recvJob.record.etaSeconds = 0;
    }
    this.emitTransferUpdate(recvJob.record);
  }

  private async runSendLoop(
    job: ActiveSendJob,
    resumeOffsets: Record<number, number>,
  ): Promise<void> {
    if (job.running) return;
    job.running = true;

    try {
      for (let fileIndex = 0; fileIndex < job.sources.length; fileIndex++) {
        if (job.cancelled) break;
        const source = job.sources[fileIndex]!;
        const fileProg = job.record.files[fileIndex]!;
        if (fileProg.status === 'completed') continue;

        fileProg.status = 'transferring';
        let offset = Math.max(
          resumeOffsets[fileIndex] ?? 0,
          job.sentOffsetByFile.get(fileIndex) ?? 0,
        );

        if (offset > 0 && fileProg.transferredBytes < offset) {
          fileProg.transferredBytes = offset;
          fileProg.ackedBytes = offset;
          fileProg.resumedFromBytes = fileProg.resumedFromBytes ?? offset;
          job.record.transferredBytes = job.record.files.reduce(
            (sum, f) => sum + f.transferredBytes,
            0,
          );
          job.lastSpeedSampleBytes = job.record.transferredBytes;
          this.emitTransferUpdate(job.record);
        }

        let sha = job.shaByFile.get(fileIndex);
        if (!sha) {
          sha = new StreamingSha256();
          job.shaByFile.set(fileIndex, sha);
          if (offset > 0) {
            await this.hashPrefix(source, sha, offset);
          }
        }

        let chunkIndex = Math.floor(offset / this.getOptimalChunkSize());

        while (offset < source.size) {
          if (job.cancelled) break;
          if (job.paused) {
            await new Promise<void>((resolve) => {
              job.resumeWaiter = resolve;
            });
            if (job.cancelled) break;
          }

          // Check if receiver asked to resync to an earlier durable offset (e.g. after relay failover)
          if (job.pendingResyncOffsets) {
            const requested = job.pendingResyncOffsets[fileIndex];
            job.pendingResyncOffsets = null;
            if (typeof requested === 'number' && requested < offset) {
              offset = requested;
              sha = new StreamingSha256();
              job.shaByFile.set(fileIndex, sha);
              if (offset > 0) {
                await this.hashPrefix(source, sha, offset);
              }
            }
          }

          const chunkSize = this.getOptimalChunkSize();
          const batchSpecs: Array<{ start: number; end: number; idx: number }> = [];
          let cursor = offset;
          for (let b = 0; b < PIPELINE_BATCH_SIZE && cursor < source.size; b++) {
            const end = Math.min(cursor + chunkSize, source.size);
            batchSpecs.push({ start: cursor, end, idx: chunkIndex + b });
            cursor = end;
          }

          // 1. Read slices from disk concurrently
          const slices = await Promise.all(
            batchSpecs.map((spec) => source.readSlice(spec.start, spec.end)),
          );

          // 2. Update streaming SHA-256 strictly in order
          for (const slice of slices) {
            sha.update(slice);
          }

          // 3. Encrypt the mini-batch in parallel (monotonic IVs assigned synchronously!)
          const encryptedBatch = await Promise.all(
            batchSpecs.map((spec, i) => {
              const rawFrame = encodeChunkFrame({
                transferId: job.record.transferId,
                fileIndex,
                chunkIndex: spec.idx,
                byteOffset: spec.start,
                data: slices[i]!,
              });
              return this.cipher!.encryptBytes(rawFrame);
            }),
          );

          // 4. Dispatch encrypted chunks across parallel DataChannels
          for (let i = 0; i < encryptedBatch.length; i++) {
            if (job.cancelled) break;
            await this.sendDataBytes(encryptedBatch[i]!);
            const spec = batchSpecs[i]!;
            offset = spec.end;
            chunkIndex = spec.idx + 1;
            job.sentOffsetByFile.set(fileIndex, offset);
            fileProg.transferredBytes = offset;
            this.recomputeTransferMetrics(job);
          }
        }

        if (job.cancelled) break;

        const fileShaHex = sha.digestHex();
        fileProg.sha256 = fileShaHex;
        await this.sendControl({
          type: 'file_complete',
          transferId: job.record.transferId,
          fileIndex,
          sha256: fileShaHex,
          totalBytes: source.size,
        });
      }
    } catch (err) {
      job.record.status = 'failed';
      job.record.error = err instanceof Error ? err.message : String(err);
      this.emitTransferUpdate(job.record);
    } finally {
      job.running = false;
    }
  }

  private async hashPrefix(
    source: FileSliceSource,
    sha: StreamingSha256,
    limit: number,
  ): Promise<void> {
    let pos = 0;
    const step = 256 * 1024;
    while (pos < limit) {
      const end = Math.min(pos + step, limit);
      const slice = await source.readSlice(pos, end);
      sha.update(slice);
      pos = end;
    }
  }

  private async handleEncryptedDataPacket(packet: Uint8Array): Promise<void> {
    if (!this.cipher) return;
    try {
      const plaintext = await this.cipher.decryptBytes(packet);
      const frame = decodeChunkFrame(plaintext);
      const job = this.receiveJobs.get(frame.transferId);
      if (!job || !job.accepted || job.record.status === 'cancelled') return;

      job.writeQueue = job.writeQueue.then(async () => {
        const sink = job.sinks.get(frame.fileIndex);
        const sha = job.shaByFile.get(frame.fileIndex);
        const fileProg = job.record.files[frame.fileIndex];
        const reorderMap = job.pendingChunksByFile.get(frame.fileIndex);
        if (!sink || !sha || !fileProg || !reorderMap) return;

        let expectedOffset = job.receivedOffsetByFile.get(frame.fileIndex) ?? 0;
        if (frame.byteOffset < expectedOffset) {
          // Duplicate chunk retransmitted after resume — ignore cleanly
          return;
        }

        // Buffer chunk and drain all contiguous bytes strictly in-order
        reorderMap.set(frame.byteOffset, frame.data);
        fileProg.status = 'transferring';

        while (reorderMap.has(expectedOffset)) {
          const chunk = reorderMap.get(expectedOffset)!;
          reorderMap.delete(expectedOffset);

          await sink.writeAt(expectedOffset, chunk);
          sha.update(chunk);

          expectedOffset += chunk.byteLength;
          job.receivedOffsetByFile.set(frame.fileIndex, expectedOffset);
          fileProg.transferredBytes = expectedOffset;
        }

        const lastAck = job.lastAckedByFile.get(frame.fileIndex) ?? 0;
        if (expectedOffset - lastAck >= ACK_EVERY_BYTES || expectedOffset >= fileProg.size) {
          job.lastAckedByFile.set(frame.fileIndex, expectedOffset);
          fileProg.ackedBytes = expectedOffset;
          await sink.checkpoint?.(expectedOffset);
          void this.sendControl({
            type: 'chunk_ack',
            transferId: frame.transferId,
            fileIndex: frame.fileIndex,
            ackedOffset: expectedOffset,
          });
        }

        this.recomputeTransferMetrics(job);

        // If file_complete arrived slightly earlier than the last parallel chunk, finalize now
        if (job.pendingCompleteByFile.has(frame.fileIndex)) {
          await this.tryFinalizeReceivedFile(job, frame.fileIndex);
        }
      });
    } catch (err) {
      this.callbacks.onError?.(
        `Failed to process data chunk: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private recomputeTransferMetrics(job: ActiveSendJob | ActiveReceiveJob): void {
    const totalTransferred = job.record.files.reduce(
      (sum, f) => sum + f.transferredBytes,
      0,
    );
    job.record.transferredBytes = totalTransferred;

    const now = Date.now();
    const dtMs = now - job.lastSpeedSampleAt;
    if (dtMs >= 200 || totalTransferred >= job.record.totalSize) {
      const deltaBytes = totalTransferred - job.lastSpeedSampleBytes;
      const instantBps = dtMs > 0 ? (deltaBytes * 1000) / dtMs : 0;
      job.record.speedBps =
        job.record.speedBps === 0
          ? instantBps
          : job.record.speedBps * 0.65 + instantBps * 0.35;
      const remaining = Math.max(0, job.record.totalSize - totalTransferred);
      job.record.etaSeconds =
        job.record.speedBps > 0 ? remaining / job.record.speedBps : null;

      job.lastSpeedSampleAt = now;
      job.lastSpeedSampleBytes = totalTransferred;
      this.emitTransferUpdate(job.record);
    }
  }

  private emitTransferUpdate(record: TransferRecord): void {
    this.callbacks.onTransferUpdate?.({
      ...record,
      files: record.files.map((f) => ({ ...f })),
    });
  }

  private toUint8Array(data: unknown): Uint8Array {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    throw new Error('Unexpected binary data type on DataChannel');
  }
}
