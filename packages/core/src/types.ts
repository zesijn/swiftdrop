export type DeviceType = 'phone' | 'tablet' | 'desktop';

export interface DeviceInfo {
  id: string;
  name: string;
  type: DeviceType;
}

export type ConnectionMode =
  | 'disconnected'
  | 'connecting'
  | 'lan'
  | 'p2p'
  | 'turn'
  | 'ws-relay';

export interface OnlinePeer {
  peerId: string;
  device: DeviceInfo;
  connectedAt: number;
  scope: 'nearby' | 'circle';
}

export type OnlineCirclePeer = OnlinePeer;

export interface FileManifestItem {
  index: number;
  name: string;
  /** Relative path for folder transfers, e.g. "Photos/2026/a.jpg". For single files, equals name. */
  relativePath: string;
  size: number;
  mimeType: string;
  lastModified: number;
  /** Deterministic fingerprint for cross-refresh resumable checkpoint matching */
  fileKey?: string;
}

export type TransferDirection = 'send' | 'receive';

export type TransferStatus =
  | 'pending'
  | 'transferring'
  | 'paused'
  | 'reconnecting'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface FileTransferProgress {
  index: number;
  name: string;
  relativePath: string;
  size: number;
  mimeType: string;
  transferredBytes: number;
  ackedBytes: number;
  resumedFromBytes?: number;
  status: TransferStatus;
  sha256?: string;
  verified?: boolean;
  error?: string;
}

export interface TransferRecord {
  transferId: string;
  direction: TransferDirection;
  status: TransferStatus;
  totalSize: number;
  transferredBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  startedAt: number;
  completedAt?: number;
  files: FileTransferProgress[];
  error?: string;
  /** True when receiver hasn't clicked Accept yet (Quick Save off) */
  awaitingAccept?: boolean;
}

export interface TextItem {
  id: string;
  direction: TransferDirection;
  text: string;
  timestamp: number;
}

export type SignalPayload =
  | { kind: 'offer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'answer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'ice'; candidate: RTCIceCandidateInit }
  | { kind: 'ecdh_pub'; jwk: JsonWebKey; device: DeviceInfo }
  | { kind: 'use_ws_relay' };

export type SignalingClientMessage =
  | { type: 'register_nearby'; device: DeviceInfo }
  | { type: 'create_room'; device: DeviceInfo; preferredCode?: string }
  | { type: 'join_room'; code: string; device: DeviceInfo; keyMode?: 'link' | 'code' }
  | { type: 'rejoin_room'; code: string; device: DeviceInfo; keyMode?: 'link' | 'code' }
  | { type: 'leave_room'; code: string }
  | { type: 'signal'; code: string; payload: SignalPayload }
  | { type: 'relay_frame'; code: string; channel: 'control' | 'data'; data: string }
  | { type: 'join_circle'; circleHash: string; device: DeviceInfo }
  | { type: 'leave_circle'; circleHash: string }
  | {
      type: 'circle_invite';
      circleHash: string;
      targetPeerId: string;
      roomCode: string;
      roomSecret: string;
    }
  | {
      type: 'direct_invite';
      targetPeerId: string;
      roomCode: string;
      roomSecret: string;
      scope: 'nearby' | 'circle';
      circleHash?: string;
    }
  | { type: 'ping' };

export type SignalingServerMessage =
  | { type: 'welcome'; peerId: string; iceServers?: RTCIceServer[] }
  | { type: 'nearby_peers'; peers: OnlinePeer[] }
  | { type: 'room_created'; code: string; peerId: string }
  | {
      type: 'room_joined';
      code: string;
      peerId: string;
      initiator: boolean;
      remotePeer?: { peerId: string; device: DeviceInfo };
    }
  | {
      type: 'peer_joined';
      code: string;
      peerId: string;
      device: DeviceInfo;
      keyMode?: 'link' | 'code';
    }
  | { type: 'peer_left'; code: string; peerId: string }
  | { type: 'signal'; code: string; fromPeerId: string; payload: SignalPayload }
  | {
      type: 'relay_frame';
      code: string;
      fromPeerId: string;
      channel: 'control' | 'data';
      data: string;
    }
  | { type: 'circle_peers'; circleHash: string; peers: OnlinePeer[] }
  | {
      type: 'circle_invite';
      circleHash: string;
      fromPeerId: string;
      fromDevice: DeviceInfo;
      roomCode: string;
      roomSecret: string;
    }
  | {
      type: 'direct_invite';
      scope: 'nearby' | 'circle';
      fromPeerId: string;
      fromDevice: DeviceInfo;
      roomCode: string;
      roomSecret: string;
    }
  | { type: 'error'; code: string; message: string }
  | { type: 'pong' };

export type ControlMessage =
  | { type: 'hello'; device: DeviceInfo; protocolVersion: 1 }
  | { type: 'text'; id: string; text: string; timestamp: number }
  | {
      type: 'transfer_offer';
      transferId: string;
      totalSize: number;
      files: FileManifestItem[];
      timestamp: number;
    }
  | {
      type: 'transfer_accept';
      transferId: string;
      resumeOffsets: Record<number, number>;
    }
  | { type: 'transfer_reject'; transferId: string; reason?: string }
  | { type: 'transfer_pause'; transferId: string }
  | {
      type: 'transfer_resume';
      transferId: string;
      resumeOffsets: Record<number, number>;
    }
  | { type: 'transfer_cancel'; transferId: string }
  | {
      type: 'chunk_ack';
      transferId: string;
      fileIndex: number;
      ackedOffset: number;
    }
  | {
      type: 'file_complete';
      transferId: string;
      fileIndex: number;
      sha256: string;
      totalBytes: number;
    }
  | {
      type: 'file_verified';
      transferId: string;
      fileIndex: number;
      ok: boolean;
      expectedHash: string;
      actualHash: string;
    };

export interface ChunkFrame {
  transferId: string;
  fileIndex: number;
  chunkIndex: number;
  byteOffset: number;
  data: Uint8Array;
}

export interface FileSliceSource {
  readonly name: string;
  readonly relativePath: string;
  readonly size: number;
  readonly mimeType: string;
  readonly lastModified: number;
  readSlice(start: number, end: number): Promise<Uint8Array>;
}

export interface FileStreamSink {
  /** Bytes already durably persisted from an earlier interrupted session (0 for fresh transfers) */
  readonly initialOffset?: number;
  /** Optional reader for hashing already-persisted prefix bytes [0, initialOffset) */
  readExistingSlice?(start: number, end: number): Promise<Uint8Array>;
  writeAt(offset: number, data: Uint8Array): Promise<void>;
  /** Periodic durable checkpoint notification so offsets survive unexpected refresh/crash */
  checkpoint?(offset: number): Promise<void>;
  finalize(meta: FileManifestItem): Promise<void>;
  abort?(): Promise<void>;
}

export interface SecurityVerification {
  sasCode: string;
  sasEmojis: string[];
  e2eeActive: boolean;
}
