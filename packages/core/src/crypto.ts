const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const SAS_EMOJI_ALPHABET = [
  '🦊', '🐳', '🦉', '🐝', '🦋', '🐢', '🐬', '🦩',
  '🌊', '🔥', '⚡', '🌙', '☀️', '🌈', '❄️', '🍀',
  '🔑', '🛡️', '🧭', '🚀', '💎', '🎯', '🔔', '🎈',
  '🍎', '🍋', '🍉', '🍇', '🍒', '🥑', '🌽', '🍄',
];

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error(
      'WebCrypto API (crypto.subtle) is unavailable. Ensure HTTPS or localhost context.',
    );
  }
  return subtle;
}

export function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function generateSecretToken(byteLength = 16): string {
  return bytesToBase64(randomBytes(byteLength))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function generateRoomCode(): string {
  const bytes = randomBytes(4);
  const num =
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  return String(num % 1_000_000).padStart(6, '0');
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  const digest = await getSubtle().digest('SHA-256', bytes as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

export async function hashCircleSecret(circleSecret: string): Promise<string> {
  return sha256Hex(`swiftdrop:circle:v1:${circleSecret}`);
}

export async function generateEcdhKeyPair(): Promise<CryptoKeyPair> {
  return getSubtle().generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
}

export async function exportPublicKeyJwk(publicKey: CryptoKey): Promise<JsonWebKey> {
  return getSubtle().exportKey('jwk', publicKey);
}

export async function importPublicKeyJwk(jwk: JsonWebKey): Promise<CryptoKey> {
  return getSubtle().importKey(
    'jwk',
    jwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    [],
  );
}

export interface DerivedSessionCrypto {
  cipher: SessionCipher;
  sasCode: string;
  sasEmojis: string[];
}

export async function deriveSessionCrypto(params: {
  localPrivateKey: CryptoKey;
  remotePublicKeyJwk: JsonWebKey;
  roomSecret: string;
  isInitiator: boolean;
}): Promise<DerivedSessionCrypto> {
  const subtle = getSubtle();
  const remoteKey = await importPublicKeyJwk(params.remotePublicKeyJwk);
  const sharedBits = await subtle.deriveBits(
    { name: 'ECDH', public: remoteKey },
    params.localPrivateKey,
    256,
  );

  const hkdfKey = await subtle.importKey(
    'raw',
    sharedBits,
    'HKDF',
    false,
    ['deriveBits'],
  );

  const salt = new Uint8Array(
    await subtle.digest(
      'SHA-256',
      textEncoder.encode(`swiftdrop:e2ee:v1:${params.roomSecret}`),
    ),
  );

  // Derive 32B initiator key + 32B responder key + 8B SAS material = 72 bytes
  const derivedRaw = new Uint8Array(
    await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: textEncoder.encode('swiftdrop-session-keys-v1'),
      },
      hkdfKey,
      72 * 8,
    ),
  );

  const initKeyBytes = derivedRaw.slice(0, 32);
  const respKeyBytes = derivedRaw.slice(32, 64);
  const sasBytes = derivedRaw.slice(64, 72);

  const [initKey, respKey] = await Promise.all([
    subtle.importKey('raw', initKeyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    subtle.importKey('raw', respKeyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
  ]);

  const sendKey = params.isInitiator ? initKey : respKey;
  const recvKey = params.isInitiator ? respKey : initKey;

  const sasEmojis = [
    SAS_EMOJI_ALPHABET[sasBytes[0]! % SAS_EMOJI_ALPHABET.length]!,
    SAS_EMOJI_ALPHABET[sasBytes[1]! % SAS_EMOJI_ALPHABET.length]!,
    SAS_EMOJI_ALPHABET[sasBytes[2]! % SAS_EMOJI_ALPHABET.length]!,
    SAS_EMOJI_ALPHABET[sasBytes[3]! % SAS_EMOJI_ALPHABET.length]!,
  ];

  const numericSas =
    (((sasBytes[4]! << 24) |
      (sasBytes[5]! << 16) |
      (sasBytes[6]! << 8) |
      sasBytes[7]!) >>>
      0) %
    10_000;
  const sasCode = String(numericSas).padStart(4, '0');

  return {
    cipher: new SessionCipher(sendKey, recvKey),
    sasCode,
    sasEmojis,
  };
}

/**
 * Stateful directional AES-256-GCM cipher with strictly monotonic 96-bit nonces
 * (4-byte random prefix + 8-byte counter) so nonces are never reused.
 */
export class SessionCipher {
  private readonly noncePrefix = randomBytes(4);
  private sendCounter = 0n;

  constructor(
    private readonly sendKey: CryptoKey,
    private readonly recvKey: CryptoKey,
  ) {}

  private nextIv(): Uint8Array {
    const iv = new Uint8Array(12);
    iv.set(this.noncePrefix, 0);
    const view = new DataView(iv.buffer);
    this.sendCounter += 1n;
    view.setBigUint64(4, this.sendCounter, false);
    return iv;
  }

  async encryptBytes(plaintext: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
    const iv = this.nextIv();
    const algorithm: AesGcmParams = aad
      ? { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource }
      : { name: 'AES-GCM', iv: iv as BufferSource };

    const encrypted = new Uint8Array(
      await getSubtle().encrypt(algorithm, this.sendKey, plaintext as BufferSource),
    );
    const packet = new Uint8Array(12 + encrypted.length);
    packet.set(iv, 0);
    packet.set(encrypted, 12);
    return packet;
  }

  async decryptBytes(packet: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
    if (packet.length < 12 + 16) {
      throw new Error('Encrypted packet too short');
    }
    const iv = packet.subarray(0, 12);
    const ciphertext = packet.subarray(12);
    const algorithm: AesGcmParams = aad
      ? { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource }
      : { name: 'AES-GCM', iv: iv as BufferSource };

    const decrypted = await getSubtle().decrypt(
      algorithm,
      this.recvKey,
      ciphertext as BufferSource,
    );
    return new Uint8Array(decrypted);
  }

  async encryptJson(payload: unknown): Promise<Uint8Array> {
    const plaintext = textEncoder.encode(JSON.stringify(payload));
    return this.encryptBytes(plaintext, textEncoder.encode('swiftdrop:ctrl:v1'));
  }

  async decryptJson<T>(packet: Uint8Array): Promise<T> {
    const plaintext = await this.decryptBytes(
      packet,
      textEncoder.encode('swiftdrop:ctrl:v1'),
    );
    return JSON.parse(textDecoder.decode(plaintext)) as T;
  }
}
