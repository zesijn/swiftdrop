import { afterEach, describe, expect, it } from 'vitest';
import {
  type FileManifestItem,
  type FileSliceSource,
  type FileStreamSink,
  hashCircleSecret,
  SignalingClient,
  type TextItem,
  type TransferRecord,
  TransferSession,
} from '@swiftdrop/core';
import { createSwiftDropServer, type SwiftDropServerInstance } from './signalingServer.js';

function createMemorySource(
  name: string,
  relativePath: string,
  bytes: Uint8Array,
): FileSliceSource {
  return {
    name,
    relativePath,
    size: bytes.byteLength,
    mimeType: 'application/octet-stream',
    lastModified: Date.now(),
    async readSlice(start, end) {
      return bytes.subarray(start, end);
    },
  };
}

function createMemorySink(expectedSize: number): {
  sink: FileStreamSink;
  getBytes: () => Uint8Array;
  isFinalized: () => boolean;
} {
  const buf = new Uint8Array(expectedSize);
  let finalized = false;
  return {
    sink: {
      async writeAt(offset, data) {
        buf.set(data, offset);
      },
      async finalize(_meta: FileManifestItem) {
        finalized = true;
      },
    },
    getBytes: () => buf,
    isFinalized: () => finalized,
  };
}

describe('SwiftDrop Signaling Server + E2EE TransferSession E2E', () => {
  let server: SwiftDropServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('auto-discovers nearby devices, supports direct invite, E2EE text + pipelined multi-file transfer & pause/resume', async () => {
    server = createSwiftDropServer({ port: 0, host: '127.0.0.1' });
    const { port } = await server.listen();
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const aliceSig = new SignalingClient({ url: wsUrl, autoReconnect: false });
    const bobSig = new SignalingClient({ url: wsUrl, autoReconnect: false });

    const aliceDevice = { id: 'dev-a', name: 'MacBook Pro', type: 'desktop' as const };
    const bobDevice = { id: 'dev-b', name: 'iPhone 16', type: 'phone' as const };

    const waitMessage = <T extends string>(
      client: SignalingClient,
      type: T,
    ): Promise<Extract<Parameters<Parameters<SignalingClient['onMessage']>[0]>[0], { type: T }>> =>
      new Promise((resolve) => {
        const unsub = client.onMessage((m) => {
          if (m.type === type) {
            unsub();
            resolve(m as never);
          }
        });
      });

    const aliceWelcome = waitMessage(aliceSig, 'welcome');
    const bobWelcome = waitMessage(bobSig, 'welcome');
    aliceSig.connect();
    bobSig.connect();
    const [, bobWelcomed] = await Promise.all([aliceWelcome, bobWelcome]);

    // 1. Test Same-LAN Nearby Auto-Discovery (LocalSend-style)
    const aliceSeesNearbyBob = new Promise<string>((resolve) => {
      const unsub = aliceSig.onMessage((m) => {
        if (m.type === 'nearby_peers' && m.peers.length === 1) {
          unsub();
          resolve(m.peers[0]!.device.name);
        }
      });
    });
    aliceSig.send({ type: 'register_nearby', device: aliceDevice });
    bobSig.send({ type: 'register_nearby', device: bobDevice });
    expect(await aliceSeesNearbyBob).toBe('iPhone 16');

    // 2. Test Device Circle cross-network discovery
    const circleHash = await hashCircleSecret('family-devices-secret');
    const aliceSeesCircleBob = new Promise<string>((resolve) => {
      const unsub = aliceSig.onMessage((m) => {
        if (m.type === 'circle_peers' && m.peers.length === 1) {
          unsub();
          resolve(m.peers[0]!.device.name);
        }
      });
    });
    aliceSig.send({ type: 'join_circle', circleHash, device: aliceDevice });
    bobSig.send({ type: 'join_circle', circleHash, device: bobDevice });
    expect(await aliceSeesCircleBob).toBe('iPhone 16');

    // 3. Test Direct Nearby Invite -> Room Join
    const roomCreated = waitMessage(aliceSig, 'room_created');
    aliceSig.send({ type: 'create_room', device: aliceDevice });
    const { code } = await roomCreated;

    const roomSecret = 'ephemeral-direct-secret-xyz';
    const bobReceivedInvite = waitMessage(bobSig, 'direct_invite');
    aliceSig.send({
      type: 'direct_invite',
      targetPeerId: bobWelcomed.peerId,
      scope: 'nearby',
      roomCode: code,
      roomSecret,
    });
    const invite = await bobReceivedInvite;
    expect(invite.roomCode).toBe(code);
    expect(invite.roomSecret).toBe(roomSecret);
    expect(invite.scope).toBe('nearby');

    const peerJoined = waitMessage(aliceSig, 'peer_joined');
    const roomJoined = waitMessage(bobSig, 'room_joined');
    bobSig.send({ type: 'join_room', code, device: bobDevice, keyMode: 'link' });
    await Promise.all([peerJoined, roomJoined]);

    const receivedTexts: TextItem[] = [];
    const receivedSinks = new Map<string, ReturnType<typeof createMemorySink>>();
    let aliceSas = '';
    let bobSas = '';

    let resolveAliceComplete!: (rec: TransferRecord) => void;
    let resolveBobComplete!: (rec: TransferRecord) => void;
    const aliceCompleted = new Promise<TransferRecord>((r) => {
      resolveAliceComplete = r;
    });
    const bobCompleted = new Promise<TransferRecord>((r) => {
      resolveBobComplete = r;
    });

    let aliceSession!: TransferSession;
    let bobSession!: TransferSession;

    const aliceSecurityReady = new Promise<void>((resolve) => {
      aliceSession = new TransferSession(
        aliceSig,
        aliceDevice,
        { roomCode: code, roomSecret, isInitiator: true, remoteDevice: bobDevice },
        {
          onSecurityReady: (sec) => {
            aliceSas = sec.sasCode;
            resolve();
          },
          onTransferUpdate: (rec) => {
            if (rec.status === 'completed') resolveAliceComplete(rec);
          },
          createReceiveSink: async (_tid, meta) => createMemorySink(meta.size).sink,
        },
      );
    });

    let bobPendingOfferId = '';
    const bobOfferArrived = new Promise<string>((resolve) => {
      bobSession = new TransferSession(
        bobSig,
        bobDevice,
        { roomCode: code, roomSecret, isInitiator: false, remoteDevice: aliceDevice },
        {
          // Test manual accept (Quick Save OFF)
          shouldAutoAccept: () => false,
          onSecurityReady: (sec) => {
            bobSas = sec.sasCode;
          },
          onTextMessage: (item) => receivedTexts.push(item),
          onTransferUpdate: (rec) => {
            if (rec.awaitingAccept && !bobPendingOfferId) {
              bobPendingOfferId = rec.transferId;
              resolve(rec.transferId);
            }
            if (rec.status === 'completed') resolveBobComplete(rec);
          },
          createReceiveSink: async (_tid, meta) => {
            const mem = createMemorySink(meta.size);
            receivedSinks.set(meta.relativePath, mem);
            return mem.sink;
          },
        },
      );
    });

    const bobReady = new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (bobSession.isReady) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });

    await Promise.all([aliceSession.start(), bobSession.start()]);
    await Promise.all([aliceSecurityReady, bobReady]);

    expect(aliceSas).toHaveLength(4);
    expect(aliceSas).toBe(bobSas);

    // 4. Send instant encrypted text
    const textReceived = new Promise<void>((resolve) => {
      const interval = setInterval(() => {
        if (receivedTexts.length > 0) {
          clearInterval(interval);
          resolve();
        }
      }, 15);
    });
    await aliceSession.sendText('你好 SwiftDrop! https://example.com');
    await textReceived;
    expect(receivedTexts[0]?.text).toBe('你好 SwiftDrop! https://example.com');

    // 5. Send a 1.5MB binary file + 0-byte empty file inside a folder with manual Accept + Pause/Resume
    const file1Bytes = new Uint8Array(1536 * 1024);
    for (let i = 0; i < file1Bytes.length; i++) {
      file1Bytes[i] = (i * 17 + 23) & 0xff;
    }
    const file2Bytes = new Uint8Array(0);

    const txId = await aliceSession.sendFiles([
      createMemorySource('video-clip.bin', 'Trip2026/video-clip.bin', file1Bytes),
      createMemorySource('empty.txt', 'Trip2026/empty.txt', file2Bytes),
    ]);

    // Receiver manually accepts transfer offer
    const offerId = await bobOfferArrived;
    expect(offerId).toBe(txId);
    await bobSession.acceptTransfer(offerId);

    // Exercise pause & resume mid-flight
    await new Promise((r) => setTimeout(r, 15));
    await aliceSession.pauseTransfer(txId);
    await new Promise((r) => setTimeout(r, 25));
    await bobSession.resumeTransfer(txId);

    const [senderFinal, receiverFinal] = await Promise.all([aliceCompleted, bobCompleted]);
    expect(senderFinal.transferredBytes).toBe(file1Bytes.byteLength);
    expect(receiverFinal.transferredBytes).toBe(file1Bytes.byteLength);
    expect(senderFinal.files.every((f) => f.verified === true)).toBe(true);
    expect(receiverFinal.files.every((f) => f.verified === true)).toBe(true);

    const received1 = receivedSinks.get('Trip2026/video-clip.bin')!;
    const received2 = receivedSinks.get('Trip2026/empty.txt')!;
    expect(received1.isFinalized()).toBe(true);
    expect(received2.isFinalized()).toBe(true);
    expect(received1.getBytes()).toEqual(file1Bytes);
    expect(received2.getBytes()).toEqual(file2Bytes);

    aliceSession.dispose();
    bobSession.dispose();
    aliceSig.disconnect();
    bobSig.disconnect();
  });

  it('supports cross-refresh persistent resume (initialOffset), rejoin_room auto-reconnect, and offline task discarding', async () => {
    server = createSwiftDropServer({ port: 0, host: '127.0.0.1' });
    const { port } = await server.listen();
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const aliceSig = new SignalingClient({ url: wsUrl, autoReconnect: false });
    const bobSig = new SignalingClient({ url: wsUrl, autoReconnect: false });
    const aliceDevice = { id: 'dev-a2', name: 'Mac', type: 'desktop' as const };
    const bobDevice = { id: 'dev-b2', name: 'iPad', type: 'tablet' as const };

    const waitMsg = <T extends string>(client: SignalingClient, type: T) =>
      new Promise<Extract<Parameters<Parameters<SignalingClient['onMessage']>[0]>[0], { type: T }>>(
        (resolve) => {
          const u = client.onMessage((m) => {
            if (m.type === type) {
              u();
              resolve(m as never);
            }
          });
        },
      );

    const wA = waitMsg(aliceSig, 'welcome');
    const wB = waitMsg(bobSig, 'welcome');
    aliceSig.connect();
    bobSig.connect();
    await Promise.all([wA, wB]);

    // Both use rejoin_room to establish room 654321
    const rc = waitMsg(aliceSig, 'room_created');
    aliceSig.send({ type: 'rejoin_room', code: '654321', device: aliceDevice, keyMode: 'link' });
    await rc;

    const pj = waitMsg(aliceSig, 'peer_joined');
    const rj = waitMsg(bobSig, 'room_joined');
    bobSig.send({ type: 'rejoin_room', code: '654321', device: bobDevice, keyMode: 'link' });
    await Promise.all([pj, rj]);

    // Prepare 1MB file where receiver already persisted the first 512KB on disk (simulating post-refresh resume)
    const totalBytes = 1024 * 1024;
    const prePersisted = 512 * 1024;
    const fullFile = new Uint8Array(totalBytes);
    for (let i = 0; i < fullFile.length; i++) {
      fullFile[i] = (i * 37 + 11) & 0xff;
    }

    const receiverDisk = new Uint8Array(totalBytes);
    receiverDisk.set(fullFile.subarray(0, prePersisted), 0);

    let aliceReadyResolve!: () => void;
    let bobReadyResolve!: () => void;
    const aliceReadyP = new Promise<void>((r) => {
      aliceReadyResolve = r;
    });
    const bobReadyP = new Promise<void>((r) => {
      bobReadyResolve = r;
    });

    let bobCompletedResolve!: (rec: TransferRecord) => void;
    const bobCompletedP = new Promise<TransferRecord>((r) => {
      bobCompletedResolve = r;
    });

    const removedIds: string[] = [];
    let abortedCount = 0;
    let minWriteOffset = Number.POSITIVE_INFINITY;

    const aliceSession = new TransferSession(
      aliceSig,
      aliceDevice,
      { roomCode: '654321', roomSecret: 'resume-secret', isInitiator: true },
      {
        onReady: () => aliceReadyResolve(),
        onTransferRemoved: (id) => removedIds.push(`send:${id}`),
        createReceiveSink: async (_tid, meta) => createMemorySink(meta.size).sink,
      },
    );

    const bobSession = new TransferSession(
      bobSig,
      bobDevice,
      { roomCode: '654321', roomSecret: 'resume-secret', isInitiator: false },
      {
        onReady: () => bobReadyResolve(),
        onTransferUpdate: (rec) => {
          if (rec.status === 'completed') bobCompletedResolve(rec);
        },
        onTransferRemoved: (id) => removedIds.push(`recv:${id}`),
        createReceiveSink: async (_tid, meta) => {
          if (meta.name === 'big.bin') {
            return {
              initialOffset: prePersisted,
              async readExistingSlice(start, end) {
                return receiverDisk.subarray(start, end);
              },
              async writeAt(offset, data) {
                minWriteOffset = Math.min(minWriteOffset, offset);
                receiverDisk.set(data, offset);
              },
              async finalize() {},
              async abort() {
                abortedCount += 1;
              },
            };
          }
          return {
            async writeAt() {},
            async finalize() {},
            async abort() {
              abortedCount += 1;
            },
          };
        },
      },
    );

    await Promise.all([aliceSession.start(), bobSession.start()]);
    await Promise.all([aliceReadyP, bobReadyP]);

    // 1. Send big.bin and confirm it skips the first 512KB and verifies full 1MB SHA-256!
    await aliceSession.sendFiles([createMemorySource('big.bin', 'big.bin', fullFile)]);
    const completed = await bobCompletedP;
    expect(minWriteOffset).toBeGreaterThanOrEqual(prePersisted);
    expect(completed.files[0]?.resumedFromBytes).toBe(prePersisted);
    expect(completed.files[0]?.verified).toBe(true);
    expect(receiverDisk).toEqual(fullFile);

    // 2. Start another transfer, simulate permanent disconnect, and discard incomplete task offline
    const stuckTx = await aliceSession.sendFiles([
      createMemorySource('stuck.bin', 'stuck.bin', new Uint8Array(512 * 1024)),
    ]);
    await new Promise((r) => setTimeout(r, 15));
    aliceSession.markDisconnectedForReconnect();
    bobSession.markDisconnectedForReconnect();

    const clearedSender = await aliceSession.discardIncompleteTransfers();
    const clearedReceiver = await bobSession.discardIncompleteTransfers();
    expect(clearedSender).toContain(stuckTx);
    expect(clearedReceiver).toContain(stuckTx);
    expect(abortedCount).toBeGreaterThanOrEqual(1);
    expect(removedIds).toContain(`send:${stuckTx}`);
    expect(removedIds).toContain(`recv:${stuckTx}`);

    aliceSession.dispose();
    bobSession.dispose();
    aliceSig.disconnect();
    bobSig.disconnect();
  });
});
