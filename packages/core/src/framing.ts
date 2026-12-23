import type { ChunkFrame } from './types.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const CHUNK_MAGIC = 0x53; // 'S' for SwiftDrop binary chunk

/**
 * Encodes a ChunkFrame into a compact binary buffer:
 * [1B magic][1B idLen][N bytes transferId UTF-8][4B fileIndex BE][4B chunkIndex BE][8B byteOffset BE][raw data]
 */
export function encodeChunkFrame(frame: ChunkFrame): Uint8Array {
  const idBytes = textEncoder.encode(frame.transferId);
  if (idBytes.length > 255) {
    throw new Error('transferId exceeds 255 UTF-8 bytes');
  }

  const headerSize = 1 + 1 + idBytes.length + 4 + 4 + 8;
  const out = new Uint8Array(headerSize + frame.data.byteLength);
  out[0] = CHUNK_MAGIC;
  out[1] = idBytes.length;
  out.set(idBytes, 2);

  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const numStart = 2 + idBytes.length;
  view.setUint32(numStart, frame.fileIndex, false);
  view.setUint32(numStart + 4, frame.chunkIndex, false);
  view.setBigUint64(numStart + 8, BigInt(frame.byteOffset), false);

  out.set(frame.data, headerSize);
  return out;
}

export function decodeChunkFrame(buf: Uint8Array): ChunkFrame {
  if (buf.byteLength < 18) {
    throw new Error('Chunk frame too short');
  }
  if (buf[0] !== CHUNK_MAGIC) {
    throw new Error(`Invalid chunk frame magic: ${buf[0]}`);
  }
  const idLen = buf[1]!;
  const headerSize = 2 + idLen + 16;
  if (buf.byteLength < headerSize) {
    throw new Error('Truncated chunk frame header');
  }

  const transferId = textDecoder.decode(buf.subarray(2, 2 + idLen));
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const numStart = 2 + idLen;
  const fileIndex = view.getUint32(numStart, false);
  const chunkIndex = view.getUint32(numStart + 4, false);
  const byteOffset = Number(view.getBigUint64(numStart + 8, false));
  const data = buf.subarray(headerSize);

  return {
    transferId,
    fileIndex,
    chunkIndex,
    byteOffset,
    data,
  };
}
