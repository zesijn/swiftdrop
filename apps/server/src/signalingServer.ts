import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  DeviceInfo,
  OnlinePeer,
  SignalingClientMessage,
  SignalingServerMessage,
} from '@swiftdrop/core';

interface PeerClient {
  peerId: string;
  ws: WebSocket;
  device: DeviceInfo | null;
  roomCode: string | null;
  nearbyGroup: string;
  nearbyRegistered: boolean;
  circles: Set<string>;
  connectedAt: number;
}

interface RoomState {
  code: string;
  peers: PeerClient[];
  createdAt: number;
}

export interface SwiftDropServerOptions {
  port?: number;
  host?: string;
  staticDir?: string;
  iceServers?: RTCIceServer[];
}

const MAX_RELAY_FRAME_BYTES = 512 * 1024; // 512 KB cap per encrypted relay message

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function normalizeIp(raw: string | undefined): string {
  if (!raw) return '127.0.0.1';
  const first = raw.split(',')[0]?.trim() ?? '127.0.0.1';
  if (first.startsWith('::ffff:')) {
    return first.slice(7);
  }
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

function resolveNearbyGroup(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  const headerIp = Array.isArray(xff) ? xff[0] : xff;
  const ip = normalizeIp(headerIp || req.socket.remoteAddress);
  // Devices on the same local network or local dev host share 'lan:local';
  // On public deployments, devices behind the same Wi-Fi/office NAT share their public egress IP.
  return isPrivateOrLoopbackIp(ip) ? 'lan:local' : `nat:${ip}`;
}

function generateSixDigitCode(existing: Set<string>): string {
  for (let i = 0; i < 100; i++) {
    const code = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
    if (!existing.has(code)) return code;
  }
  return String(Date.now() % 1_000_000).padStart(6, '0');
}

function sendJson(ws: WebSocket, msg: SignalingServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

export interface SwiftDropServerInstance {
  httpServer: Server;
  wss: WebSocketServer;
  listen: () => Promise<{ port: number; host: string }>;
  close: () => Promise<void>;
  stats: () => { peers: number; rooms: number; circles: number; nearbyGroups: number };
}

export function createSwiftDropServer(
  options: SwiftDropServerOptions = {},
): SwiftDropServerInstance {
  const defaultIceServers: RTCIceServer[] = options.iceServers ?? [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  const peers = new Map<string, PeerClient>();
  const rooms = new Map<string, RoomState>();
  const circles = new Map<string, Map<string, PeerClient>>();
  const nearbyGroups = new Map<string, Map<string, PeerClient>>();

  const staticRoot = options.staticDir ? resolve(options.staticDir) : null;

  const handleHttp = (req: IncomingMessage, res: ServerResponse) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';

    if (urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          peers: peers.size,
          rooms: rooms.size,
          circles: circles.size,
          nearbyGroups: nearbyGroups.size,
        }),
      );
      return;
    }

    if (staticRoot && existsSync(staticRoot)) {
      const requested = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const fullPath = resolve(staticRoot, requested);
      if (fullPath.startsWith(staticRoot) && existsSync(fullPath) && statSync(fullPath).isFile()) {
        const mime = MIME_TYPES[extname(fullPath)] ?? 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(readFileSync(fullPath));
        return;
      }
      const indexPath = join(staticRoot, 'index.html');
      if (existsSync(indexPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(readFileSync(indexPath));
        return;
      }
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('SwiftDrop Signaling Server is running. Connect via WebSocket at /ws\n');
  };

  const httpServer = createServer(handleHttp);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws', maxPayload: 1024 * 1024 });

  function broadcastNearbyPeers(groupKey: string): void {
    const members = nearbyGroups.get(groupKey);
    if (!members) return;
    const onlineList: OnlinePeer[] = [];
    for (const member of members.values()) {
      if (member.device) {
        onlineList.push({
          peerId: member.peerId,
          device: member.device,
          connectedAt: member.connectedAt,
          scope: 'nearby',
        });
      }
    }
    for (const member of members.values()) {
      sendJson(member.ws, {
        type: 'nearby_peers',
        peers: onlineList.filter((p) => p.peerId !== member.peerId),
      });
    }
  }

  function broadcastCirclePeers(circleHash: string): void {
    const members = circles.get(circleHash);
    if (!members) return;
    const onlineList: OnlinePeer[] = [];
    for (const member of members.values()) {
      if (member.device) {
        onlineList.push({
          peerId: member.peerId,
          device: member.device,
          connectedAt: member.connectedAt,
          scope: 'circle',
        });
      }
    }
    for (const member of members.values()) {
      sendJson(member.ws, {
        type: 'circle_peers',
        circleHash,
        peers: onlineList.filter((p) => p.peerId !== member.peerId),
      });
    }
  }

  function leaveCurrentRoom(client: PeerClient): void {
    if (!client.roomCode) return;
    const code = client.roomCode;
    client.roomCode = null;

    const room = rooms.get(code);
    if (!room) return;
    room.peers = room.peers.filter((p) => p.peerId !== client.peerId);
    for (const other of room.peers) {
      sendJson(other.ws, { type: 'peer_left', code, peerId: client.peerId });
    }
    if (room.peers.length === 0) {
      rooms.delete(code);
    }
  }

  function leaveCircle(client: PeerClient, circleHash: string): void {
    client.circles.delete(circleHash);
    const members = circles.get(circleHash);
    if (!members) return;
    members.delete(client.peerId);
    if (members.size === 0) {
      circles.delete(circleHash);
    } else {
      broadcastCirclePeers(circleHash);
    }
  }

  function leaveNearby(client: PeerClient): void {
    if (!client.nearbyRegistered) return;
    client.nearbyRegistered = false;
    const members = nearbyGroups.get(client.nearbyGroup);
    if (!members) return;
    members.delete(client.peerId);
    if (members.size === 0) {
      nearbyGroups.delete(client.nearbyGroup);
    } else {
      broadcastNearbyPeers(client.nearbyGroup);
    }
  }

  wss.on('connection', (ws, req) => {
    const peerId = randomUUID().slice(0, 12);
    const nearbyGroup = resolveNearbyGroup(req);
    const client: PeerClient = {
      peerId,
      ws,
      device: null,
      roomCode: null,
      nearbyGroup,
      nearbyRegistered: false,
      circles: new Set(),
      connectedAt: Date.now(),
    };
    peers.set(peerId, client);

    sendJson(ws, {
      type: 'welcome',
      peerId,
      iceServers: defaultIceServers,
    });

    ws.on('message', (raw) => {
      let msg: SignalingClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as SignalingClientMessage;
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
          client.device = msg.device;
          client.nearbyRegistered = true;
          let members = nearbyGroups.get(client.nearbyGroup);
          if (!members) {
            members = new Map();
            nearbyGroups.set(client.nearbyGroup, members);
          }
          members.set(peerId, client);
          broadcastNearbyPeers(client.nearbyGroup);
          return;
        }

        case 'create_room': {
          leaveCurrentRoom(client);
          client.device = msg.device;
          const preferred = msg.preferredCode?.trim();
          const code =
            preferred && /^\d{6}$/.test(preferred) && !rooms.has(preferred)
              ? preferred
              : generateSixDigitCode(new Set(rooms.keys()));

          rooms.set(code, {
            code,
            peers: [client],
            createdAt: Date.now(),
          });
          client.roomCode = code;
          sendJson(ws, { type: 'room_created', code, peerId });
          return;
        }

        case 'join_room': {
          const code = msg.code.trim();
          const room = rooms.get(code);
          if (!room) {
            sendJson(ws, {
              type: 'error',
              code: 'ROOM_NOT_FOUND',
              message: '取件码不存在或已过期',
            });
            return;
          }
          if (room.peers.length >= 2 && !room.peers.some((p) => p.peerId === peerId)) {
            sendJson(ws, {
              type: 'error',
              code: 'ROOM_FULL',
              message: '该传输房间已有两台设备在连接中',
            });
            return;
          }

          leaveCurrentRoom(client);
          client.device = msg.device;
          client.roomCode = code;

          const host = room.peers[0];
          if (!room.peers.some((p) => p.peerId === peerId)) {
            room.peers.push(client);
          }

          sendJson(ws, {
            type: 'room_joined',
            code,
            peerId,
            initiator: false,
            remotePeer: host?.device
              ? { peerId: host.peerId, device: host.device }
              : undefined,
          });

          if (host) {
            sendJson(host.ws, {
              type: 'peer_joined',
              code,
              peerId,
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
          const existingRoom = rooms.get(code);
          if (!existingRoom) {
            leaveCurrentRoom(client);
            client.device = msg.device;
            client.roomCode = code;
            rooms.set(code, { code, peers: [client], createdAt: Date.now() });
            sendJson(ws, { type: 'room_created', code, peerId });
            return;
          }
          if (existingRoom.peers.some((p) => p.peerId === peerId)) {
            sendJson(ws, { type: 'room_created', code, peerId });
            return;
          }
          if (existingRoom.peers.length >= 2) {
            sendJson(ws, {
              type: 'error',
              code: 'ROOM_FULL',
              message: '该传输房间已有两台设备在连接中',
            });
            return;
          }
          leaveCurrentRoom(client);
          client.device = msg.device;
          client.roomCode = code;
          const host = existingRoom.peers[0];
          existingRoom.peers.push(client);
          sendJson(ws, {
            type: 'room_joined',
            code,
            peerId,
            initiator: false,
            remotePeer: host?.device
              ? { peerId: host.peerId, device: host.device }
              : undefined,
          });
          if (host) {
            sendJson(host.ws, {
              type: 'peer_joined',
              code,
              peerId,
              device: msg.device,
              keyMode: msg.keyMode,
            });
          }
          return;
        }

        case 'leave_room': {
          leaveCurrentRoom(client);
          return;
        }

        case 'signal': {
          const room = rooms.get(msg.code);
          if (!room) return;
          for (const other of room.peers) {
            if (other.peerId !== peerId) {
              sendJson(other.ws, {
                type: 'signal',
                code: msg.code,
                fromPeerId: peerId,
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
          const room = rooms.get(msg.code);
          if (!room) return;
          for (const other of room.peers) {
            if (other.peerId !== peerId) {
              sendJson(other.ws, {
                type: 'relay_frame',
                code: msg.code,
                fromPeerId: peerId,
                channel: msg.channel,
                data: msg.data,
              });
            }
          }
          return;
        }

        case 'join_circle': {
          client.device = msg.device;
          client.circles.add(msg.circleHash);
          let members = circles.get(msg.circleHash);
          if (!members) {
            members = new Map();
            circles.set(msg.circleHash, members);
          }
          members.set(peerId, client);
          broadcastCirclePeers(msg.circleHash);
          return;
        }

        case 'leave_circle': {
          leaveCircle(client, msg.circleHash);
          return;
        }

        case 'circle_invite': {
          const members = circles.get(msg.circleHash);
          if (!members || !client.device) return;
          const target = members.get(msg.targetPeerId);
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
            fromPeerId: peerId,
            fromDevice: client.device,
            roomCode: msg.roomCode,
            roomSecret: msg.roomSecret,
          });
          return;
        }

        case 'direct_invite': {
          if (!client.device) return;
          let target: PeerClient | undefined;
          if (msg.scope === 'nearby') {
            target = nearbyGroups.get(client.nearbyGroup)?.get(msg.targetPeerId);
          } else if (msg.circleHash) {
            target = circles.get(msg.circleHash)?.get(msg.targetPeerId);
          }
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
            fromPeerId: peerId,
            fromDevice: client.device,
            roomCode: msg.roomCode,
            roomSecret: msg.roomSecret,
          });
          return;
        }
      }
    });

    ws.on('close', () => {
      leaveCurrentRoom(client);
      leaveNearby(client);
      for (const circleHash of [...client.circles]) {
        leaveCircle(client, circleHash);
      }
      peers.delete(peerId);
    });
  });

  return {
    httpServer,
    wss,
    listen: () =>
      new Promise((resolveListen, rejectListen) => {
        const port = options.port ?? 8787;
        const host = options.host ?? '0.0.0.0';
        httpServer.once('error', rejectListen);
        httpServer.listen(port, host, () => {
          const addr = httpServer.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolveListen({ port: actualPort, host });
        });
      }),
    close: () =>
      new Promise((resolveClose) => {
        for (const peer of peers.values()) {
          peer.ws.terminate();
        }
        wss.close(() => {
          httpServer.close(() => resolveClose());
        });
      }),
    stats: () => ({
      peers: peers.size,
      rooms: rooms.size,
      circles: circles.size,
      nearbyGroups: nearbyGroups.size,
    }),
  };
}
