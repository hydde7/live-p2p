export interface InitTracks {
  readonly video: number;
  readonly audio: number;
  readonly other: number;
}

const fourcc = (view: DataView, at: number): string =>
  String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));

interface Box {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

function* boxes(view: DataView, from: number, to: number): Generator<Box> {
  let at = from;
  while (at + 8 <= to) {
    let size = view.getUint32(at);
    const type = fourcc(view, at + 4);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) return;
      const high = view.getUint32(at + 8);
      const low = view.getUint32(at + 12);
      size = high * 2 ** 32 + low;
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header || at + size > to) return;
    yield { type, start: at + header, end: at + size };
    at += size;
  }
}

const child = (view: DataView, parent: Box, type: string): Box | null => {
  for (const box of boxes(view, parent.start, parent.end)) if (box.type === type) return box;
  return null;
};

export function readInitTracks(init: ArrayBuffer | Uint8Array): InitTracks | null {
  const view = init instanceof Uint8Array ? new DataView(init.buffer, init.byteOffset, init.byteLength) : new DataView(init);
  let moov: Box | null = null;
  for (const box of boxes(view, 0, view.byteLength)) {
    if (box.type === 'moov') {
      moov = box;
      break;
    }
  }
  if (!moov) return null;
  let video = 0;
  let audio = 0;
  let other = 0;
  for (const trak of boxes(view, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(view, trak, 'mdia');
    const hdlr = mdia ? child(view, mdia, 'hdlr') : null;
    // hdlr payload: version+flags (4), pre_defined (4), handler_type (4).
    if (!hdlr || hdlr.start + 12 > hdlr.end) {
      other++;
      continue;
    }
    const handler = fourcc(view, hdlr.start + 8);
    if (handler === 'vide') video++;
    else if (handler === 'soun') audio++;
    else other++;
  }
  return { video, audio, other };
}

export const sameTrackLayout = (a: InitTracks | null, b: InitTracks | null): boolean =>
  a !== null && b !== null && a.video === b.video && a.audio === b.audio;
