import type { SignalingClientMessage, SignalingServerMessage } from './types.js';

export type SignalingEventListener = (msg: SignalingServerMessage) => void;

export interface SignalingClientOptions {
  url: string;
  autoReconnect?: boolean;
  heartbeatIntervalMs?: number;
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private readonly listeners = new Set<SignalingEventListener>();
  private readonly openListeners = new Set<() => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly pendingQueue: SignalingClientMessage[] = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private closedManually = false;

  public peerId: string | null = null;
  public iceServers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  constructor(private readonly options: SignalingClientOptions) {}

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  connect(): void {
    this.closedManually = false;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const ws = new WebSocket(this.options.url);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      while (this.pendingQueue.length > 0 && ws.readyState === WebSocket.OPEN) {
        const msg = this.pendingQueue.shift()!;
        ws.send(JSON.stringify(msg));
      }
      for (const cb of this.openListeners) {
        cb();
      }
    };

    ws.onmessage = (event) => {
      try {
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        const msg = JSON.parse(raw) as SignalingServerMessage;
        if (msg.type === 'welcome') {
          this.peerId = msg.peerId;
          if (msg.iceServers && msg.iceServers.length > 0) {
            this.iceServers = msg.iceServers;
          }
        }
        for (const cb of this.listeners) {
          cb(msg);
        }
      } catch {
        // Ignore malformed messages
      }
    };

    ws.onclose = () => {
      this.stopHeartbeat();
      if (this.ws === ws) {
        this.ws = null;
      }
      for (const cb of this.closeListeners) {
        cb();
      }
      if (!this.closedManually && this.options.autoReconnect !== false) {
        this.scheduleReconnect();
      }
    };

    ws.onerror = () => {
      // Let onclose handle reconnect
    };
  }

  disconnect(): void {
    this.closedManually = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.pendingQueue.length = 0;
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  send(msg: SignalingClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else {
      this.pendingQueue.push(msg);
    }
  }

  onMessage(listener: SignalingEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onOpen(listener: () => void): () => void {
    this.openListeners.add(listener);
    return () => this.openListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const interval = this.options.heartbeatIntervalMs ?? 25_000;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(1000 * 2 ** this.reconnectAttempt, 10_000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}
