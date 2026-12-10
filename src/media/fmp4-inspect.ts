export type TrackKind = 'video' | 'audio' | 'other';

export interface InitTrackInfo {
  readonly trackId: number;
  readonly kind: TrackKind;
  readonly handler: string;
  readonly timescale: number;
  readonly defaultDuration: number;
  readonly defaultFlags: number;
}

export interface InitInfo {
  readonly majorBrand: string | null;
  readonly tracks: readonly InitTrackInfo[];
  /** mvhd duration; 0 for a live init (no mehd), which Chromium treats as a live stream. */
  readonly movieDuration: number | null;
  readonly hasMehd: boolean;
}

export interface FragmentTrackInfo {
  readonly trackId: number;
  readonly kind: TrackKind;
  readonly timescale: number;
  readonly baseDecodeTime: number;
  readonly startTime: number;
  readonly duration: number;
  readonly samples: number;
  readonly firstIsSync: boolean | null;
  readonly syncCount: number;
}

export interface FragmentInfo {
  readonly sequenceNumber: number | null;
  readonly moofBytes: number;
  readonly mdatBytes: number;
  readonly tracks: readonly FragmentTrackInfo[];
}

interface Box {
  readonly type: string;
  readonly start: number;
  readonly bodyStart: number;
  readonly end: number;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function fourcc(view: DataView, offset: number): string {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

function readBoxes(view: DataView, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const type = fourcc(view, offset + 4);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) break;
    boxes.push({ type, start: offset, bodyStart: offset + header, end: offset + size });
    offset += size;
  }
  return boxes;
}

const childOf = (view: DataView, box: Box, type: string): Box | null => readBoxes(view, box.bodyStart, box.end).find((b) => b.type === type) ?? null;
const childrenOf = (view: DataView, box: Box, type: string): Box[] => readBoxes(view, box.bodyStart, box.end).filter((b) => b.type === type);

/** Sync sample = sample_is_non_sync_sample (bit 16 of the sample flags) is 0. */
export const isSyncSampleFlags = (flags: number): boolean => ((flags >>> 16) & 1) === 0;

export function inspectInit(bytes: Uint8Array): InitInfo | null {
  try {
    const view = viewOf(bytes);
    const top = readBoxes(view, 0, view.byteLength);
    const ftyp = top.find((b) => b.type === 'ftyp');
    const moov = top.find((b) => b.type === 'moov');
    if (!moov) return null;
    const tracks = new Map<number, { trackId: number; kind: TrackKind; handler: string; timescale: number; defaultDuration: number; defaultFlags: number }>();
    for (const trak of childrenOf(view, moov, 'trak')) {
      const tkhd = childOf(view, trak, 'tkhd');
      const mdia = childOf(view, trak, 'mdia');
      const mdhd = mdia ? childOf(view, mdia, 'mdhd') : null;
      const hdlr = mdia ? childOf(view, mdia, 'hdlr') : null;
      if (!tkhd || !mdhd || !hdlr) return null;
      const tkhdVersion = view.getUint8(tkhd.bodyStart);
      const trackId = view.getUint32(tkhd.bodyStart + (tkhdVersion === 1 ? 20 : 12));
      const mdhdVersion = view.getUint8(mdhd.bodyStart);
      const timescale = view.getUint32(mdhd.bodyStart + (mdhdVersion === 1 ? 20 : 12));
      const handler = fourcc(view, hdlr.bodyStart + 8);
      const kind: TrackKind = handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : 'other';
      tracks.set(trackId, { trackId, kind, handler, timescale, defaultDuration: 0, defaultFlags: 0 });
    }
    const mvex = childOf(view, moov, 'mvex');
    let hasMehd = false;
    if (mvex) {
      hasMehd = childOf(view, mvex, 'mehd') !== null;
      for (const trex of childrenOf(view, mvex, 'trex')) {
        const track = tracks.get(view.getUint32(trex.bodyStart + 4));
        if (track) {
          track.defaultDuration = view.getUint32(trex.bodyStart + 12);
          track.defaultFlags = view.getUint32(trex.bodyStart + 20);
        }
      }
    }
    const mvhd = childOf(view, moov, 'mvhd');
    let movieDuration: number | null = null;
    if (mvhd) {
      const version = view.getUint8(mvhd.bodyStart);
      movieDuration = version === 1 ? Number(view.getBigUint64(mvhd.bodyStart + 24)) : view.getUint32(mvhd.bodyStart + 16);
    }
    return {
      majorBrand: ftyp ? fourcc(view, ftyp.bodyStart) : null,
      tracks: [...tracks.values()],
      movieDuration,
      hasMehd,
    };
  } catch {
    return null;
  }
}

export function inspectFragment(bytes: Uint8Array, init: InitInfo): FragmentInfo | null {
  try {
    const view = viewOf(bytes);
    const top = readBoxes(view, 0, view.byteLength);
    const moof = top.find((b) => b.type === 'moof');
    if (!moof) return null;
    const mdat = top.find((b) => b.type === 'mdat');
    const mfhd = childOf(view, moof, 'mfhd');
    const tracks: FragmentTrackInfo[] = [];
    for (const traf of childrenOf(view, moof, 'traf')) {
      const tfhd = childOf(view, traf, 'tfhd');
      if (!tfhd) return null;
      const tfhdFlags = view.getUint32(tfhd.bodyStart) & 0xffffff;
      const trackId = view.getUint32(tfhd.bodyStart + 4);
      const info = init.tracks.find((t) => t.trackId === trackId);
      const timescale = info?.timescale ?? 1;
      let p = tfhd.bodyStart + 8;
      if (tfhdFlags & 0x01) p += 8; // base_data_offset
      if (tfhdFlags & 0x02) p += 4; // sample_description_index
      let defaultDuration = info?.defaultDuration ?? 0;
      let defaultFlags = info?.defaultFlags ?? 0;
      if (tfhdFlags & 0x08) {
        defaultDuration = view.getUint32(p);
        p += 4;
      }
      if (tfhdFlags & 0x10) p += 4; // default_sample_size
      if (tfhdFlags & 0x20) defaultFlags = view.getUint32(p);

      const tfdt = childOf(view, traf, 'tfdt');
      let baseDecodeTime = 0;
      if (tfdt) {
        baseDecodeTime = view.getUint8(tfdt.bodyStart) === 1 ? Number(view.getBigUint64(tfdt.bodyStart + 4)) : view.getUint32(tfdt.bodyStart + 4);
      }
      let decodeTime = baseDecodeTime;
      let earliest = Infinity;
      let totalDuration = 0;
      let samples = 0;
      let firstIsSync: boolean | null = null;
      let syncCount = 0;
      for (const trun of childrenOf(view, traf, 'trun')) {
        const version = view.getUint8(trun.bodyStart);
        const flags = view.getUint32(trun.bodyStart) & 0xffffff;
        const count = view.getUint32(trun.bodyStart + 4);
        let q = trun.bodyStart + 8;
        if (flags & 0x01) q += 4; // data_offset
        let firstSampleFlags: number | null = null;
        if (flags & 0x04) {
          firstSampleFlags = view.getUint32(q);
          q += 4;
        }
        for (let i = 0; i < count; i++) {
          let duration = defaultDuration;
          let sampleFlags = defaultFlags;
          let compositionOffset = 0;
          if (flags & 0x100) {
            duration = view.getUint32(q);
            q += 4;
          }
          if (flags & 0x200) q += 4; // sample_size
          if (flags & 0x400) {
            sampleFlags = view.getUint32(q);
            q += 4;
          }
          if (flags & 0x800) {
            compositionOffset = version === 0 ? view.getUint32(q) : view.getInt32(q);
            q += 4;
          }
          if (i === 0 && firstSampleFlags !== null) sampleFlags = firstSampleFlags;
          const sync = isSyncSampleFlags(sampleFlags);
          if (samples === 0) firstIsSync = sync;
          if (sync) syncCount++;
          earliest = Math.min(earliest, decodeTime + compositionOffset);
          decodeTime += duration;
          totalDuration += duration;
          samples++;
        }
      }
      tracks.push({
        trackId,
        kind: info?.kind ?? 'other',
        timescale,
        baseDecodeTime,
        startTime: (Number.isFinite(earliest) ? earliest : baseDecodeTime) / timescale,
        duration: totalDuration / timescale,
        samples,
        firstIsSync,
        syncCount,
      });
    }
    return {
      sequenceNumber: mfhd ? view.getUint32(mfhd.bodyStart + 4) : null,
      moofBytes: moof.end - moof.start,
      mdatBytes: mdat ? mdat.end - mdat.start : 0,
      tracks,
    };
  } catch {
    return null;
  }
}
