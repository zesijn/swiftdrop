import { describe, expect, it } from 'vitest';
import {
  decodeChunkFrame,
  deriveSessionCrypto,
  encodeChunkFrame,
  exportPublicKeyJwk,
  generateEcdhKeyPair,
  hashCircleSecret,
  randomBytes,
  sha256Hex,
  StreamingSha256,
} from './index.js';

describe('StreamingSha256', () => {
  it('matches WebCrypto SHA-256 on empty, small, and chunked large payloads', async () => {
    const empty = new Uint8Array(0);
    expect(new StreamingSha256().update(empty).digestHex()).toBe(await sha256Hex(empty));

    const hello = new TextEncoder().encode('SwiftDrop 闪传 E2EE 🚀');
    expect(new StreamingSha256().update(hello).digestHex()).toBe(await sha256Hex(hello));

    // Multi-chunk 256KB payload with uneven boundaries
    const big = new Uint8Array(262_144);
    for (let i = 0; i < big.length; i++) {
      big[i] = (i * 31 + 17) & 0xff;
    }
    const streaming = new StreamingSha256();
    let offset = 0;
    const stepSizes = [1, 7, 63, 64, 65, 1024, 13_337, 65_536];
    let stepIdx = 0;
    while (offset < big.length) {
      const step = stepSizes[stepIdx % stepSizes.length]!;
      const end = Math.min(offset + step, big.length);
      streaming.update(big.subarray(offset, end));
      offset = end;
      stepIdx += 1;
    }
    expect(streaming.digestHex()).toBe(await sha256Hex(big));
  });
});

describe('E2EE ECDH + HKDF + AES-256-GCM', () => {
  it('derives matching directional keys & SAS and detects tampering or wrong secret', async () => {
    const [alice, bob] = await Promise.all([
      generateEcdhKeyPair(),
      generateEcdhKeyPair(),
    ]);
    const [alicePub, bobPub] = await Promise.all([
      exportPublicKeyJwk(alice.publicKey),
      exportPublicKeyJwk(bob.publicKey),
    ]);

    const roomSecret = 'test-room-secret-998877';
    const [aliceCrypto, bobCrypto] = await Promise.all([
      deriveSessionCrypto({
        localPrivateKey: alice.privateKey,
        remotePublicKeyJwk: bobPub,
        roomSecret,
        isInitiator: true,
      }),
      deriveSessionCrypto({
        localPrivateKey: bob.privateKey,
        remotePublicKeyJwk: alicePub,
        roomSecret,
        isInitiator: false,
      }),
    ]);

    expect(aliceCrypto.sasCode).toBe(bobCrypto.sasCode);
    expect(aliceCrypto.sasEmojis).toEqual(bobCrypto.sasEmojis);
    expect(aliceCrypto.sasEmojis).toHaveLength(4);

    // Bidirectional JSON + binary encryption
    const ctrlPacket = await aliceCrypto.cipher.encryptJson({ type: 'text', text: 'hello' });
    const decryptedCtrl = await bobCrypto.cipher.decryptJson<{ type: string; text: string }>(
      ctrlPacket,
    );
    expect(decryptedCtrl).toEqual({ type: 'text', text: 'hello' });

    const payload = randomBytes(4096);
    const encData = await bobCrypto.cipher.encryptBytes(payload);
    const decData = await aliceCrypto.cipher.decryptBytes(encData);
    expect(decData).toEqual(payload);

    // Tampered ciphertext must fail authentication
    const tampered = encData.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;
    await expect(aliceCrypto.cipher.decryptBytes(tampered)).rejects.toThrow();

    // Wrong room secret must fail decryption
    const wrongBob = await deriveSessionCrypto({
      localPrivateKey: bob.privateKey,
      remotePublicKeyJwk: alicePub,
      roomSecret: 'wrong-secret',
      isInitiator: false,
    });
    expect(wrongBob.sasCode).not.toBe(aliceCrypto.sasCode);
    await expect(wrongBob.cipher.decryptJson(ctrlPacket)).rejects.toThrow();
  });

  it('produces deterministic opaque hashes for device circles', async () => {
    const h1 = await hashCircleSecret('my-secret-circle');
    const h2 = await hashCircleSecret('my-secret-circle');
    const h3 = await hashCircleSecret('other-circle');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toHaveLength(64);
  });
});

describe('Chunk framing', () => {
  it('encodes and decodes binary chunk frames including >4GB offsets', () => {
    const rawData = randomBytes(1024);
    const frame = {
      transferId: 'tx_abc123',
      fileIndex: 3,
      chunkIndex: 99_999,
      byteOffset: 5_368_709_120, // 5 GB
      data: rawData,
    };

    const encoded = encodeChunkFrame(frame);
    const decoded = decodeChunkFrame(encoded);
    expect(decoded.transferId).toBe(frame.transferId);
    expect(decoded.fileIndex).toBe(frame.fileIndex);
    expect(decoded.chunkIndex).toBe(frame.chunkIndex);
    expect(decoded.byteOffset).toBe(frame.byteOffset);
    expect(decoded.data).toEqual(frame.data);
  });
});
