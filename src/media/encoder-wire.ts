import {
  CHUNK_PAYLOAD_BYTES,
  MAX_FRAGMENT_BYTES,
  MEDIA_HEADER_BYTES,
  MEDIA_MESSAGE_BYTES,
  chunkCountFor,
  chunkPayloadBytes,
  wireBytesFor,
  writeMediaHeader,
  type CommonMs,
  type Epoch,
  type Quality,
  type Seq,
  type StreamId,
} from '../contracts';

export interface WireFragmentFields {
  readonly epoch: Epoch;
  readonly streamId: StreamId;
  readonly quality: Quality;
  readonly seq: Seq;
  readonly captureTs: CommonMs;
  readonly flags: number;
}

export interface WireFragment {
  readonly wire: ArrayBuffer;
  readonly fragmentBytes: number;
  readonly chunkCount: number;
}

export function buildFragmentWire(parts: readonly Uint8Array[], fields: WireFragmentFields): WireFragment {
  let fragmentBytes = 0;
  for (const part of parts) fragmentBytes += part.byteLength;
  if (fragmentBytes < 1) throw new RangeError('empty fragment');
  if (fragmentBytes > MAX_FRAGMENT_BYTES) throw new RangeError(`fragment of ${fragmentBytes} bytes exceeds ${MAX_FRAGMENT_BYTES}`);
  const chunkCount = chunkCountFor(fragmentBytes);
  const wire = new ArrayBuffer(wireBytesFor(fragmentBytes));
  const view = new DataView(wire);
  const bytes = new Uint8Array(wire);
  const header = { ...fields, chunkIndex: 0, chunkOffset: 0, chunkCount, fragmentBytes };

  let partIndex = 0;
  let partOffset = 0;
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
    const messageStart = chunkIndex * MEDIA_MESSAGE_BYTES;
    header.chunkIndex = chunkIndex;
    header.chunkOffset = chunkIndex * CHUNK_PAYLOAD_BYTES;
    writeMediaHeader(view, messageStart, header);
    let remaining = chunkPayloadBytes(fragmentBytes, chunkIndex);
    let target = messageStart + MEDIA_HEADER_BYTES;
    while (remaining > 0) {
      const part = parts[partIndex];
      if (!part) throw new RangeError('fragment parts ended early');
      const available = part.byteLength - partOffset;
      if (available <= 0) {
        partIndex++;
        partOffset = 0;
        continue;
      }
      const take = Math.min(available, remaining);
      bytes.set(part.subarray(partOffset, partOffset + take), target);
      partOffset += take;
      target += take;
      remaining -= take;
    }
  }
  return { wire, fragmentBytes, chunkCount };
}

export const wireMessageBytes = (fragmentBytes: number, chunkIndex: number): number =>
  MEDIA_HEADER_BYTES + chunkPayloadBytes(fragmentBytes, chunkIndex);

export function wireMessage(wire: ArrayBuffer, fragmentBytes: number, chunkIndex: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(wire, chunkIndex * MEDIA_MESSAGE_BYTES, wireMessageBytes(fragmentBytes, chunkIndex));
}

export function wireMessages(wire: ArrayBuffer, fragmentBytes: number): Uint8Array<ArrayBuffer>[] {
  const count = chunkCountFor(fragmentBytes);
  const out: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < count; i++) out.push(wireMessage(wire, fragmentBytes, i));
  return out;
}
