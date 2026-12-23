import { DurableObject } from 'cloudflare:workers';
import type {
  DeviceInfo,
  OnlinePeer,
  SignalingClientMessage,
  SignalingServerMessage,
} from '@swiftdrop/core';

interface PeerAttachment {
  peerId: string;
  device: DeviceInfo | null;
  roomCode: string | null;
  nearbyGroup: string;
  nearbyRegistered: boolean;
  circles: string[];
  connectedAt: number;
}

const MAX_RELAY_FRAME_BYTES = 512 * 1024;

interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const DEFAULT_ICE_SERVERS: IceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

function secureSixDigitCode(existing: Set<string>): string {
  const buf = new Uint32Array(1);
  for (let i = 0; i < 64; i++) {
    crypto.getRandomValues(buf);
    const code = String(buf[0]! % 1_000_000).padStart(6, '0');
    if (!existing.has(code)) return code;
  }
  crypto.getRandomValues(buf);
  return String(buf[0]! % 1_000_000).padStart(6, '0');
}

function normalizeIp(raw: string | null): string {
  if (!raw) return '127.0.0.1';
  const first = raw.split(',')[0]?.trim() ?? '127.0.0.1';
  if (first.startsWith('::ffff:')) return first.slice(7);
  return first;
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  const match172 = /^172\.(\d+)\./.exec(ip);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function resolveNearbyGroup(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip');
  const xff = request.headers.get('x-forwarded-for');
  const ip = normalizeIp(cfIp || xff);
  return isPrivateOrLoopbackIp(ip) ? 'lan:local' : `nat:${ip}`;
}

function sendJson(ws: WebSocket, msg: SignalingServerMessage): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Socket already closed
  }
}

function getIceServers(env: Env): IceServer[] {
  const custom = (env as unknown as Record<string, unknown>)['SWIFTDROP_ICE_SERVERS'];
  if (typeof custom === 'string' && custom.trim().length > 0) {
    try {
      const parsed = JSON.parse(custom) as IceServer[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // Fall back to default STUN
    }
  }
  return DEFAULT_ICE_SERVERS;
}

/**
 * Hibernatable Durable Object implementing SwiftDrop's full signaling protocol:
 * - Same-NAT Nearby Auto-Discovery (LocalSend-style)
 * - Cross-network Personal Device Circles (zero-knowledge opaque hashes)
 * - 6-digit Quick Share rooms (max 2 peers)
 * - E2EE WebSocket Relay Fallback for strict symmetric NATs
 *
 * All peer session state is stored via WebSocket.serializeAttachment(),
 * so connections survive DO hibernation seamlessly with zero idle duration cost.
 */
export class SignalingHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Respond to heartbeat pings without waking the Durable Object from hibernation!
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
    );
  }

  private getPeers(): Array<{ ws: WebSocket; meta: PeerAttachment }> {
    const result: Array<{ ws: WebSocket; meta: PeerAttachment }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() as PeerAttachment | null;
      if (meta) {
        result.push({ ws, meta });
      }
    }
    return result;
  }

  private saveMeta(ws: WebSocket, meta: PeerAttachment): void {
    ws.serializeAttachment(meta);
  }

  private broadcastNearby(group: string): void {
    const all = this.getPeers().filter(
      (p) => p.meta.nearbyRegistered && p.meta.nearbyGroup === group && p.meta.device !== null,
    );
    const list: OnlinePeer[] = all.map((p) => ({
      peerId: p.meta.peerId,
      device: p.meta.device!,
      connectedAt: p.meta.connectedAt,
      scope: 'nearby',
    }));
    for (const member of all) {
      sendJson(member.ws, {
        type: 'nearby_peers',
        peers: list.filter((x) => x.peerId !== member.meta.peerId),
      });
    }
  }

  private broadcastCircle(circleHash: string): void {
    const all = this.getPeers().filter(
      (p) => p.meta.circles.includes(circleHash) && p.meta.device !== null,
    );
    const list: OnlinePeer[] = all.map((p) => ({
      peerId: p.meta.peerId,
      device: p.meta.device!,
      connectedAt: p.meta.connectedAt,
      scope: 'circle',
    }));
    for (const member of all) {
      sendJson(member.ws, {
        type: 'circle_peers',
        circleHash,
        peers: list.filter((x) => x.peerId !== member.meta.peerId),
      });
    }
  }

  private leaveCurrentRoom(ws: WebSocket, meta: PeerAttachment): void {
    if (!meta.roomCode) return;
    const oldCode = meta.roomCode;
    meta.roomCode = null;
    this.saveMeta(ws, meta);

    for (const other of this.getPeers()) {
      if (other.ws !== ws && other.meta.roomCode === oldCode) {
        sendJson(other.ws, {
          type: 'peer_left',
          code: oldCode,
          peerId: meta.peerId,
        });
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      const peers = this.getPeers();
      const rooms = new Set(peers.map((p) => p.meta.roomCode).filter(Boolean));
      const circles = new Set(peers.flatMap((p) => p.meta.circles));
      const nearbyGroups = new Set(
        peers.filter((p) => p.meta.nearbyRegistered).map((p) => p.meta.nearbyGroup),
      );
      return Response.json({
        status: 'ok',
        runtime: 'cloudflare-workers-do',
        peers: peers.length,
        rooms: rooms.size,
        circles: circles.size,
        nearbyGroups: nearbyGroups.size,
      });
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    const peerId = crypto.randomUUID().slice(0, 12);
    const meta: PeerAttachment = {
      peerId,
      device: null,
      roomCode: null,
      nearbyGroup: resolveNearbyGroup(request),
      nearbyRegistered: false,
      circles: [],
      connectedAt: Date.now(),
    };

    this.ctx.acceptWebSocket(server);
    this.saveMeta(server, meta);

    sendJson(server, {
      type: 'welcome',
      peerId,
      iceServers: getIceServers(this.env),
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    const meta = ws.deserializeAttachment() as PeerAttachment | null;
    if (!meta) return;

    const text =
      typeof rawMessage === 'string' ? rawMessage : new TextDecoder().decode(rawMessage);

    let msg: SignalingClientMessage;
    try {
      msg = JSON.parse(text) as SignalingClientMessage;
    } catch {
      sendJson(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON message' });
      return;
    }

    switch (msg.type) {
      case 'ping': {
        sendJson(ws, { type: 'pong' });
        return;
      }

      case 'register_nearby': {
        meta.device = msg.device;
        meta.nearbyRegistered = true;
        this.saveMeta(ws, meta);
        this.broadcastNearby(meta.nearbyGroup);
        return;
      }

      case 'create_room': {
        this.leaveCurrentRoom(ws, meta);
        meta.device = msg.device;

        const activeCodes = new Set(
          this.getPeers()
            .map((p) => p.meta.roomCode)
            .filter((c): c is string => typeof c === 'string'),
        );
        const preferred = msg.preferredCode?.trim();
        const code =
          preferred && /^\d{6}$/.test(preferred) && !activeCodes.has(preferred)
            ? preferred
            : secureSixDigitCode(activeCodes);

        meta.roomCode = code;
        this.saveMeta(ws, meta);
        sendJson(ws, { type: 'room_created', code, peerId: meta.peerId });
        return;
      }

      case 'join_room': {
        const code = msg.code.trim();
        const roomMembers = this.getPeers().filter((p) => p.meta.roomCode === code);
        if (roomMembers.length === 0) {
          sendJson(ws, {
            type: 'error',
            code: 'ROOM_NOT_FOUND',
            message: '取件码不存在或已过期',
          });
          return;
        }
        const alreadyIn = roomMembers.some((p) => p.meta.peerId === meta.peerId);
        if (roomMembers.length >= 2 && !alreadyIn) {
          sendJson(ws, {
            type: 'error',
            code: 'ROOM_FULL',
            message: '该传输房间已有两台设备在连接中',
          });
          return;
        }

        this.leaveCurrentRoom(ws, meta);
        meta.device = msg.device;
        meta.roomCode = code;
        this.saveMeta(ws, meta);

        const host = roomMembers.find((p) => p.meta.peerId !== meta.peerId);
        sendJson(ws, {
          type: 'room_joined',
          code,
          peerId: meta.peerId,
          initiator: false,
          remotePeer: host?.meta.device
            ? { peerId: host.meta.peerId, device: host.meta.device }
            : undefined,
        });

        if (host) {
          sendJson(host.ws, {
            type: 'peer_joined',
            code,
            peerId: meta.peerId,
            device: msg.device,
            keyMode: msg.keyMode,
          });
        }
        return;
      }

      case 'rejoin_room': {
        const code = msg.code.trim();
        if (!/^\d{6}$/.test(code)) {
          sendJson(ws, { type: 'error', code: 'BAD_CODE', message: '无效房间号' });
          return;
        }
        const roomMembers = this.getPeers().filter((p) => p.meta.roomCode === code);
        const alreadyIn = roomMembers.some((p) => p.meta.peerId === meta.peerId);
        if (roomMembers.length === 0 || (roomMembers.length === 1 && alreadyIn)) {
          if (!alreadyIn) {
            this.leaveCurrentRoom(ws, meta);
            meta.device = msg.device;
            meta.roomCode = code;
            this.saveMeta(ws, meta);
          }
          sendJson(ws, { type: 'room_created', code, peerId: meta.peerId });
          return;
        }
        if (roomMembers.length >= 2 && !alreadyIn) {
          sendJson(ws, {
            type: 'error',
            code: 'ROOM_FULL',
            message: '该传输房间已有两台设备在连接中',
          });
          return;
        }

        this.leaveCurrentRoom(ws, meta);
        meta.device = msg.device;
        meta.roomCode = code;
        this.saveMeta(ws, meta);

        const host = roomMembers.find((p) => p.meta.peerId !== meta.peerId);
        sendJson(ws, {
          type: 'room_joined',
          code,
          peerId: meta.peerId,
          initiator: false,
          remotePeer: host?.meta.device
            ? { peerId: host.meta.peerId, device: host.meta.device }
            : undefined,
        });
        if (host) {
          sendJson(host.ws, {
            type: 'peer_joined',
            code,
            peerId: meta.peerId,
            device: msg.device,
            keyMode: msg.keyMode,
          });
        }
        return;
      }

      case 'leave_room': {
        this.leaveCurrentRoom(ws, meta);
        return;
      }

      case 'signal': {
        for (const other of this.getPeers()) {
          if (other.ws !== ws && other.meta.roomCode === msg.code) {
            sendJson(other.ws, {
              type: 'signal',
              code: msg.code,
              fromPeerId: meta.peerId,
              payload: msg.payload,
            });
          }
        }
        return;
      }

      case 'relay_frame': {
        if (msg.data.length > MAX_RELAY_FRAME_BYTES) {
          sendJson(ws, {
            type: 'error',
            code: 'FRAME_TOO_LARGE',
            message: 'Relay frame exceeds maximum allowed size',
          });
          return;
        }
        for (const other of this.getPeers()) {
          if (other.ws !== ws && other.meta.roomCode === msg.code) {
            sendJson(other.ws, {
              type: 'relay_frame',
              code: msg.code,
              fromPeerId: meta.peerId,
              channel: msg.channel,
              data: msg.data,
            });
          }
        }
        return;
      }

      case 'join_circle': {
        meta.device = msg.device;
        if (!meta.circles.includes(msg.circleHash)) {
          meta.circles = [...meta.circles, msg.circleHash];
        }
        this.saveMeta(ws, meta);
        this.broadcastCircle(msg.circleHash);
        return;
      }

      case 'leave_circle': {
        meta.circles = meta.circles.filter((c) => c !== msg.circleHash);
        this.saveMeta(ws, meta);
        this.broadcastCircle(msg.circleHash);
        return;
      }

      case 'circle_invite': {
        if (!meta.device) return;
        const target = this.getPeers().find(
          (p) =>
            p.meta.peerId === msg.targetPeerId && p.meta.circles.includes(msg.circleHash),
        );
        if (!target) {
          sendJson(ws, {
            type: 'error',
            code: 'PEER_OFFLINE',
            message: '目标设备当前不在线',
          });
          return;
        }
        sendJson(target.ws, {
          type: 'circle_invite',
          circleHash: msg.circleHash,
          fromPeerId: meta.peerId,
          fromDevice: meta.device,
          roomCode: msg.roomCode,
          roomSecret: msg.roomSecret,
        });
        return;
      }

      case 'direct_invite': {
        if (!meta.device) return;
        const target = this.getPeers().find((p) => {
          if (p.meta.peerId !== msg.targetPeerId) return false;
          if (msg.scope === 'nearby') {
            return p.meta.nearbyRegistered && p.meta.nearbyGroup === meta.nearbyGroup;
          }
          return Boolean(msg.circleHash && p.meta.circles.includes(msg.circleHash));
        });
        if (!target) {
          sendJson(ws, {
            type: 'error',
            code: 'PEER_OFFLINE',
            message: '目标设备当前不在线',
          });
          return;
        }
        sendJson(target.ws, {
          type: 'direct_invite',
          scope: msg.scope,
          fromPeerId: meta.peerId,
          fromDevice: meta.device,
          roomCode: msg.roomCode,
          roomSecret: msg.roomSecret,
        });
        return;
      }
    }
  }

  private handleDisconnect(ws: WebSocket): void {
    const meta = ws.deserializeAttachment() as PeerAttachment | null;
    if (!meta) return;

    const oldRoom = meta.roomCode;
    const oldGroup = meta.nearbyGroup;
    const wasNearby = meta.nearbyRegistered;
    const oldCircles = [...meta.circles];

    meta.roomCode = null;
    meta.nearbyRegistered = false;
    meta.circles = [];
    this.saveMeta(ws, meta);

    if (oldRoom) {
      for (const other of this.getPeers()) {
        if (other.ws !== ws && other.meta.roomCode === oldRoom) {
          sendJson(other.ws, {
            type: 'peer_left',
            code: oldRoom,
            peerId: meta.peerId,
          });
        }
      }
    }
    if (wasNearby) {
      this.broadcastNearby(oldGroup);
    }
    for (const c of oldCircles) {
      this.broadcastCircle(c);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.handleDisconnect(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws' || url.pathname === '/health') {
      const stub = env.SIGNALING_HUB.getByName('swiftdrop-hub-v1');
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
