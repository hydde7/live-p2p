import {
  CHUNK_PAYLOAD_BYTES, MAX_CHUNKS_PER_FRAGMENT, MAX_FRAGMENT_BYTES, MEDIA, MEDIA_FLAG_REPAIR,
  MEDIA_HEADER_BYTES, MEDIA_HEADER_LAYOUT, MEDIA_MESSAGE_BYTES, OVERLAY, QUALITIES, SESSION_TIMING as timing,
  chunkCountFor, chunkPayloadBytes, readMediaHeader, wireBytesFor,
  type ClockPort, type CommonMs, type ControlMessageOf, type DiagnosticCode, type EncodedFragment,
  type ImmutableBytes, type LocalMs, type MediaControlMessage, type MediaHeader, type PeerId, type Quality,
  type RoomSettings, type Seq, type SessionState, type StreamInit, type TimerPort, type TopologyEvents,
  type TransportPort, type TreeAssignment, type TreeMessage, type TreeVersion,
} from '../contracts';
import { numberIn, quality, record, uint } from '../host/validation';

type Announcement = ControlMessageOf<'frag'>;
type Have = ControlMessageOf<'have'>;
type Subscribe = ControlMessageOf<'subscribe'>;
type LinkTick = ControlMessageOf<'link-tick'>;
type Repair = ControlMessageOf<'repair'>;

interface ChunkRequest {
  peer: PeerId;
  until: number;
  tried: Set<PeerId>;
}

interface Fragment {
  seq: Seq;
  captureTs: CommonMs;
  count: number;
  chunks: (ImmutableBytes | undefined)[];
  received: number;
  announcedAt: LocalMs | null;
  fragmentBytes: number;
  repaired: boolean;
  delivered: boolean;
  missed: boolean;
  requests: Map<number, ChunkRequest>;
}

interface Upstream {
  peer: PeerId;
  version: number;
  fromSeq: Seq;
  heardAt: number;
}

interface Joining extends Upstream {
  requestedAt: number;
  confirmed: boolean;
  firstSeen: Seq | null;
  emergency: boolean;
}

interface Subscription {
  version: number;
  start: Seq;
  end: Seq;
  lastSent: number;
  confirmed: boolean;
}

interface Track {
  init: StreamInit;
  tip: Seq;
  window: Map<Seq, Fragment>;
  have: Map<PeerId, Have>;
  down: Map<PeerId, Subscription[]>;
  failed: Map<PeerId, number>;
  upstream: Upstream | null;
  joining: Joining | null;
  previous: { peer: PeerId; end: Seq; expires: number } | null;
  haveDirty: boolean;
}

type DeferredChunk = { readonly from: PeerId; readonly bytes: ImmutableBytes };

interface DistributionHooks {
  emit<K extends keyof TopologyEvents>(event: K, data: TopologyEvents[K]): void;
  diagnose(code: DiagnosticCode, peer?: PeerId, detail?: string): void;
  canOriginate(captureTs?: CommonMs): boolean;
  acceptsMedia(): boolean;
  mediaReady(peer: PeerId): boolean;
  holder(): PeerId | null;
  settings(): RoomSettings | null;
  upload(peer: PeerId): number;
  parentFailed(peer: PeerId, quality: Quality): void;
}

// Window by sequence as well as count, and never retain arbitrary future streams.
const INIT_MAX_BYTES = 256 * 1024;
const FAILED_PARENT_RETRY_MS = 2000;
const REASSEMBLY_POOL_SIZE = 4;

export class Distribution {
  private readonly self: PeerId;
  private readonly tracks = new Map<Quality, Track>();
  private readonly earlyAnnouncements = new Map<Quality, Map<Seq, Announcement>>();
  private readonly initRequested = new Map<Quality, number>();
  private readonly pendingInits = new Map<Quality, StreamInit>();
  private readonly pool: ArrayBuffer[] = [];
  private readonly deferred = new Map<Quality, Map<Seq, Map<number, DeferredChunk>>>();
  private pendingLoans = 0;
  private streamId = 0;
  private originMinStreamId = 1;
  private anticipatedStream = 0;
  private epoch = 0;
  private holder: PeerId | null = null;
  private readonly recentTrees = new Map<number, { tree: TreeVersion; expires: number }>();
  private displayed: Quality | null = null;
  private shownSeq = -1;
  private shownFrom = 0;
  private chosen: Quality = '720p';
  private latestCapture: CommonMs | null = null;
  private uploadedBytes = 0;
  private downloadedBytes = 0;
  private missed = 0;
  private repaired = 0;
  private dropped = 0;
  tree: TreeVersion | null = null;

  constructor(
    private readonly transport: TransportPort,
    private readonly clock: ClockPort,
    private readonly timers: Pick<TimerPort, 'now'>,
    private readonly hooks: DistributionHooks,
  ) { this.self = transport.selfId; }

  setAuthority(epoch: number, holder: PeerId | null): void {
    if (this.epoch === epoch && this.holder === holder) return;
    this.epoch = epoch;
    this.holder = holder;
    this.tree = null;
    this.recentTrees.clear();
    this.initRequested.clear();
    this.pendingInits.clear();
    this.originMinStreamId = 1;
    this.earlyAnnouncements.clear();
    this.anticipatedStream = 0;
    this.resetStreams(0);
  }

  private resetStreams(streamId: number): void {
    this.streamId = streamId;
    this.tracks.clear();
    this.deferred.clear();
    this.displayed = null;
    this.shownSeq = -1;
    this.shownFrom = 0;
    this.latestCapture = null;
  }

  stop(): void {
    this.setAuthority(0, null);
    this.pool.length = 0;
  }

  setQuality(quality: Quality): void {
    this.chosen = quality;
  }

  captureEnded(): void {
    this.originMinStreamId = Math.max(this.originMinStreamId, this.streamId + 1,
      ...Array.from(this.pendingInits.values(), init => init.streamId + 1));
    this.pendingInits.clear();
    this.earlyAnnouncements.clear();
    this.resetStreams(this.streamId);
  }

  private preferred(): Quality {
    const qualities = this.hooks.settings()?.qualities;
    return qualities?.includes(this.chosen) ? this.chosen : qualities?.[0] ?? this.chosen;
  }

  setTree(tree: TreeVersion): void {
    if (this.tree && this.tree.version >= tree.version) return;
    if (this.tree) this.recentTrees.set(this.tree.version, { tree: this.tree, expires: this.timers.now() + this.delay() });
    this.tree = tree;
    for (const track of this.tracks.values()) track.haveDirty = true;
    this.hooks.emit('tree', tree);
  }

  restoreStreams(streams: SessionState['streams']): void {
    if (!record(streams)) return;
    for (const q of QUALITIES) {
      const stream = streams[q];
      if (stream && uint(stream.streamId, 1) && uint(stream.lastSeq) && stream.streamId > this.anticipatedStream) {
        this.anticipatedStream = stream.streamId;
      }
    }
  }

  getClockCut(earliest: CommonMs): CommonMs {
    if (this.latestCapture === null) return earliest;
    const duration = this.tracks.values().next().value?.init.fragmentDurationMs ?? MEDIA.fragmentDurationMs;
    return (this.latestCapture + Math.max(0, Math.ceil((earliest - this.latestCapture) / duration)) * duration) as CommonMs;
  }

  snapshot(): SessionState['streams'] {
    const streams: Partial<Record<Quality, { streamId: number; lastSeq: Seq }>> = {};
    for (const [quality, track] of this.tracks) {
      streams[quality] = { streamId: track.init.streamId, lastSeq: Math.max(0, track.tip) };
    }
    return streams;
  }

  readTraffic(): { uploadedBytes: number; downloadedBytes: number; missed: number; repaired: number; dropped: number } {
    const sample = {
      uploadedBytes: this.uploadedBytes, downloadedBytes: this.downloadedBytes,
      missed: this.missed, repaired: this.repaired, dropped: this.dropped,
    };
    this.uploadedBytes = this.downloadedBytes = this.dropped = 0;
    return sample;
  }

  syncPeer(peer: PeerId): void {
    if (!this.hooks.canOriginate() || this.streamId < this.originMinStreamId) return;
    for (const track of this.tracks.values()) {
      this.sendInit(peer, track.init);
      for (const fragment of track.window.values()) {
        if (fragment.announcedAt !== null && this.usable(fragment) && this.hooks.canOriginate(fragment.captureTs)) {
          this.announce(peer, track, fragment);
        }
      }
    }
  }

  publishInit(init: StreamInit): void {
    if (this.self !== this.holder || init.epoch !== this.epoch || !quality(init.quality) ||
      !uint(init.streamId, this.originMinStreamId) || !(init.init instanceof ArrayBuffer) ||
      init.init.byteLength > INIT_MAX_BYTES) return;
    if (!this.hooks.canOriginate()) {
      const waiting = this.pendingInits.get(init.quality);
      if (!waiting || waiting.streamId <= init.streamId) this.pendingInits.set(init.quality, init);
      return;
    }
    this.pendingInits.delete(init.quality);
    if (this.addInit(init, init.init)) this.sendInit('all', init);
  }

  publish(fragment: EncodedFragment): void {
    const { key, captureTs, chunkCount, fragmentBytes, wire } = fragment;
    const track = this.tracks.get(key.quality);
    if (key.epoch !== this.epoch || !track || track.init.streamId !== key.streamId || key.streamId < this.originMinStreamId ||
      !this.hooks.canOriginate(captureTs) || !uint(key.seq) || !uint(fragmentBytes, 1, MAX_FRAGMENT_BYTES) ||
      !uint(chunkCount, 1, MAX_CHUNKS_PER_FRAGMENT) || chunkCount !== chunkCountFor(fragmentBytes) ||
      wire.byteLength !== wireBytesFor(fragmentBytes) || numberIn(captureTs, 1) === false ||
      track.window.has(key.seq) || key.seq <= track.tip - OVERLAY.haveWindow) return;
    const view = new DataView(wire);
    for (let i = 0; i < chunkCount; i++) {
      const parsed = readMediaHeader(view, i * MEDIA_MESSAGE_BYTES, MEDIA_HEADER_BYTES + chunkPayloadBytes(fragmentBytes, i));
      if (!parsed.ok || parsed.header.epoch !== key.epoch || parsed.header.quality !== key.quality ||
        parsed.header.streamId !== key.streamId || parsed.header.seq !== key.seq || parsed.header.captureTs !== captureTs ||
        parsed.header.chunkIndex !== i || parsed.header.fragmentBytes !== fragmentBytes) return;
    }
    const entry = this.fragment(track, key.seq, captureTs, chunkCount);
    if (!entry) return;
    entry.announcedAt = this.timers.now();
    if (this.latestCapture === null || this.latestCapture < captureTs) this.latestCapture = captureTs;
    this.announce('all', track, entry);
    for (let i = 0; i < chunkCount; i++) {
      const bytes = new Uint8Array(wire, i * MEDIA_MESSAGE_BYTES, MEDIA_HEADER_BYTES + chunkPayloadBytes(fragmentBytes, i));
      this.receiveChunk(track, entry, i, fragmentBytes, bytes, false);
    }
  }

  private sendInit(to: PeerId | 'all', init: StreamInit): void {
    const { init: attachment, ...fields } = init;
    this.transport.sendControl(to, { t: 'stream-init', ...fields }, attachment);
  }

  private addInit(init: Omit<StreamInit, 'init'>, attachment: ArrayBuffer | null): boolean {
    const { epoch, streamId, quality: q, mime, width, height, mediaZeroCaptureTs, fragmentDurationMs } = init;
    if (!quality(q) || !this.hooks.settings()?.qualities.includes(q) || !uint(streamId, 1) ||
      streamId < this.streamId || streamId < this.anticipatedStream ||
      !(attachment instanceof ArrayBuffer) || attachment.byteLength === 0 || attachment.byteLength > INIT_MAX_BYTES ||
      typeof mime !== 'string' || mime.length > 200 || !mime.startsWith('video/mp4') ||
      !uint(width, 1, 7680) || !uint(height, 1, 4320) || !numberIn(mediaZeroCaptureTs, 1) ||
      !numberIn(fragmentDurationMs, 1, 10_000)) return false;
    if (streamId > this.streamId) this.resetStreams(streamId);
    if (this.tracks.has(q)) return false;
    const track: Track = {
      init: { epoch, streamId, quality: q, mime, width, height, mediaZeroCaptureTs, fragmentDurationMs, init: attachment },
      tip: -1, window: new Map(), have: new Map(), down: new Map(), failed: new Map(),
      upstream: null, joining: null, previous: null, haveDirty: false,
    };
    this.tracks.set(q, track);
    if (q === this.preferred() && this.displayed === null) this.useInit(track);
    for (const announcement of this.earlyAnnouncements.get(q)?.values() ?? []) {
      if (announcement.streamId === streamId) this.receiveAnnouncement(announcement);
    }
    this.earlyAnnouncements.delete(q);
    return true;
  }

  control(from: PeerId, message: TreeMessage | MediaControlMessage, attachment: ArrayBuffer | null): void {
    if (message.t === 'tree' || message.epoch !== this.epoch || this.epoch === 0) return;
    if (message.t === 'stream-init') {
      if (from === this.holder && this.hooks.acceptsMedia()) this.addInit(message, attachment);
      return;
    }
    if (message.t === 'frag') {
      if (from === this.holder && this.hooks.acceptsMedia()) this.receiveAnnouncement(message);
      return;
    }
    if (message.t === 'link-tick') {
      this.receiveTick(from, message);
      return;
    }
    if (!quality(message.quality)) return;
    const track = this.tracks.get(message.quality);
    if (!track) return;
    if (message.t === 'init-request') {
      if (this.self === this.holder && this.hooks.canOriginate() && this.streamId >= this.originMinStreamId) {
        this.sendInit(from, track.init);
      }
      return;
    }
    if (message.t === 'unsubscribe') {
      if (message.streamId !== undefined && message.streamId !== track.init.streamId) return;
      if (uint(message.afterSeq)) for (const sub of track.down.get(from) ?? []) {
        // An unsubscribe for an older boundary must not cancel a newer subscription from the same child.
        if (sub.start <= message.afterSeq && (message.treeVersion === undefined || message.treeVersion === sub.version)) {
          sub.end = Math.min(sub.end, message.afterSeq);
        }
      }
      return;
    }
    if (message.streamId !== track.init.streamId) return;
    switch (message.t) {
      case 'subscribe':
        this.subscribe(from, track, message);
        break;
      case 'have':
        this.receiveHave(from, track, message);
        break;
      case 'repair':
        this.answerRepair(from, track, message);
        break;
      case 'repair-nack': {
        const fragment = uint(message.seq) ? track.window.get(message.seq) : undefined;
        if (fragment && this.validIndices(message.chunks, fragment.count)) {
          for (const i of message.chunks) {
            const request = fragment.requests.get(i);
            if (request?.peer === from) request.until = 0;
          }
        }
        break;
      }
    }
  }

  private announce(to: PeerId | 'all', track: Track, fragment: Fragment): void {
    this.transport.sendControl(to, {
      t: 'frag', epoch: this.epoch, streamId: track.init.streamId, seq: fragment.seq,
      captureTs: fragment.captureTs, chunks: { [track.init.quality]: fragment.count },
    });
  }

  private receiveAnnouncement(message: Announcement): void {
    if (!uint(message.streamId, 1) || message.streamId < this.streamId || message.streamId < this.anticipatedStream ||
      !uint(message.seq) || !numberIn(message.captureTs, 1) || !record(message.chunks)) return;
    if (message.streamId > this.anticipatedStream) {
      this.anticipatedStream = message.streamId;
      this.earlyAnnouncements.clear();
    }
    for (const q of QUALITIES) {
      const count = message.chunks[q];
      if (!uint(count, 1, MAX_CHUNKS_PER_FRAGMENT) || !this.hooks.settings()?.qualities.includes(q)) continue;
      const track = this.tracks.get(q);
      if (!track || track.init.streamId !== message.streamId) {
        const window = this.earlyAnnouncements.get(q) ?? new Map();
        window.set(message.seq, message);
        const first = window.keys().next().value;
        if (window.size > OVERLAY.haveWindow && first !== undefined) window.delete(first);
        this.earlyAnnouncements.set(q, window);
        this.askInit(q);
        continue;
      }
      const entry = this.fragment(track, message.seq, message.captureTs, count);
      if (!entry || entry.announcedAt !== null) continue;
      entry.announcedAt = this.timers.now();
      const waiting = this.deferred.get(q)?.get(entry.seq);
      this.deferred.get(q)?.delete(entry.seq);
      if (!waiting) continue;
      for (const { from, bytes } of waiting.values()) if (this.hooks.mediaReady(from)) this.media(from, bytes);
    }
  }

  private askInit(quality: Quality): void {
    const now = this.timers.now();
    const holder = this.hooks.holder();
    if (holder && holder !== this.self && now - (this.initRequested.get(quality) ?? -Infinity) >= timing.heartbeatMs) {
      this.initRequested.set(quality, now);
      this.transport.sendControl(holder, { t: 'init-request', epoch: this.epoch, quality });
    }
  }

  media(from: PeerId, bytes: ImmutableBytes): void {
    if (this.holder === this.self || !this.hooks.acceptsMedia()) return;
    const header = this.read(bytes);
    if (!header || header.epoch !== this.epoch || header.streamId !== this.streamId ||
      header.streamId < this.anticipatedStream) return;
    const track = this.tracks.get(header.quality);
    if (!track || header.seq <= track.tip - OVERLAY.haveWindow) return;
    const now = this.timers.now();
    const entry = track.window.get(header.seq);
    const requested = entry?.requests.get(header.chunkIndex);
    const joining = track.joining?.peer === from && header.seq >= track.joining.fromSeq ? track.joining : null;
    const active = track.upstream?.peer === from && header.seq >= track.upstream.fromSeq ? track.upstream : null;
    const previous = track.previous?.peer === from && header.seq <= track.previous.end && now < track.previous.expires;
    if (!active && !joining && !previous && requested?.peer !== from) return;
    if (!entry) {
      // Control and SCTP media can overtake each other. Keep a small staging window until the holder declares the key.
      const window = this.deferred.get(header.quality) ?? new Map<Seq, Map<number, DeferredChunk>>();
      const chunks = window.get(header.seq) ?? new Map<number, DeferredChunk>();
      if (!chunks.has(header.chunkIndex)) chunks.set(header.chunkIndex, { from, bytes });
      window.set(header.seq, chunks);
      const oldest = window.keys().next().value;
      if (window.size > 2 && oldest !== undefined) window.delete(oldest);
      this.deferred.set(header.quality, window);
    } else if (entry.captureTs === header.captureTs && entry.count === header.chunkCount &&
      (!entry.fragmentBytes || entry.fragmentBytes === header.fragmentBytes) && this.usable(entry)) {
      if (active) active.heardAt = now;
      if (joining) {
        joining.firstSeen ??= header.seq;
        if (joining.confirmed) this.switchParent(track, joining, joining.firstSeen);
      }
      this.receiveChunk(track, entry, header.chunkIndex, header.fragmentBytes, bytes,
        requested?.peer === from || !!(header.flags & MEDIA_FLAG_REPAIR));
    }
  }

  private read(bytes: ImmutableBytes): MediaHeader | null {
    const result = readMediaHeader(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return result.ok ? result.header : null;
  }

  private fragment(track: Track, seq: Seq, captureTs: CommonMs, count: number): Fragment | null {
    if (seq <= track.tip - OVERLAY.haveWindow) return null;
    const existing = track.window.get(seq);
    if (existing) return existing.captureTs === captureTs && existing.count === count ? existing : null;
    track.tip = Math.max(track.tip, seq);
    for (const key of track.window.keys()) if (key <= track.tip - OVERLAY.haveWindow) track.window.delete(key);
    const fragment: Fragment = {
      seq, captureTs, count, chunks: new Array<ImmutableBytes | undefined>(count), received: 0, announcedAt: null,
      fragmentBytes: 0, repaired: false, delivered: false, missed: false, requests: new Map(),
    };
    track.window.set(seq, fragment);
    return fragment;
  }

  private receiveChunk(track: Track, entry: Fragment, index: number, length: number, bytes: ImmutableBytes, repaired: boolean): void {
    if (entry.chunks[index] || (entry.fragmentBytes && length !== entry.fragmentBytes) || !this.usable(entry)) return;
    entry.chunks[index] = bytes;
    entry.fragmentBytes = length;
    entry.received++;
    if (repaired) {
      entry.repaired = true;
      this.repaired++;
    }
    if (this.holder !== this.self) this.downloadedBytes += bytes.byteLength;
    this.forward(track, entry, bytes);
    track.haveDirty = true;
    if (entry.received === entry.count) this.deliver(track, entry);
  }

  private useInit(track: Track, fromSeq = 0): void {
    this.displayed = track.init.quality;
    this.shownFrom = fromSeq;
    this.hooks.emit('stream-init', track.init);
  }

  private deliver(track: Track, entry: Fragment): void {
    const remaining = this.remaining(entry);
    if (this.pendingLoans >= REASSEMBLY_POOL_SIZE || entry.delivered || entry.received !== entry.count ||
      !this.usable(entry)) return;
    const q = track.init.quality;
    const preferred = this.preferred();
    if (q === this.displayed && entry.seq < this.shownFrom) return;
    if (q !== this.displayed && (q !== preferred || entry.seq <= this.shownSeq)) return;
    if (q !== preferred && (this.holder === this.self || this.assignment(preferred)) && entry.seq > this.shownSeq) {
      const target = this.tracks.get(preferred);
      const alternate = target?.window.get(entry.seq);
      if (target && alternate && alternate.received === alternate.count && this.usable(alternate)) {
        this.deliver(target, alternate);
        return;
      }
      // Let the requested quality reach the same boundary. Keep the old fragment as a fallback
      // until there are two repair round trips left before the append deadline.
      if (remaining > timing.repairRequestTimeoutMs * 2) return;
    }
    if (q !== this.displayed) this.useInit(track, entry.seq);
    this.shownSeq = Math.max(this.shownSeq, entry.seq);
    entry.delivered = true;
    const index = this.pool.findIndex(buffer => buffer.byteLength >= entry.fragmentBytes);
    const buffer = (index < 0 ? undefined : this.pool.splice(index, 1)[0]) ?? new ArrayBuffer(entry.fragmentBytes);
    const bytes = new Uint8Array(buffer, 0, entry.fragmentBytes);
    for (let i = 0; i < entry.count; i++) {
      const chunk = entry.chunks[i];
      if (chunk) bytes.set(chunk.subarray(MEDIA_HEADER_BYTES), i * CHUNK_PAYLOAD_BYTES);
    }
    const loans: Promise<unknown>[] = [];
    let dispatching = true;
    const release = () => {
      this.pendingLoans--;
      if (this.pool.length < REASSEMBLY_POOL_SIZE && buffer.byteLength > 0) this.pool.push(buffer);
    };
    this.pendingLoans++;
    try {
      this.hooks.emit('fragment', {
        meta: {
          key: { epoch: this.epoch, streamId: track.init.streamId, quality: q, seq: entry.seq },
          captureTs: entry.captureTs, fragmentBytes: entry.fragmentBytes, repaired: entry.repaired,
        },
        bytes, holdUntil: done => { if (dispatching) loans.push(done); },
      });
    } finally {
      dispatching = false;
      if (loans.length) void Promise.allSettled(loans).then(release);
      else release();
    }
  }

  private delay(): number {
    return MEDIA.liveLatencyMs + (this.hooks.settings()?.playoutDelayMs ?? MEDIA.playoutDelayMs);
  }

  private remaining(fragment: Fragment): number {
    const now = this.timers.now();
    if (this.clock.ready || this.holder === this.self) {
      return fragment.captureTs + this.delay() - MEDIA.appendMarginMs - this.clock.toCommon(now);
    }
    return this.delay() - MEDIA.expectedEmitDelayMs - MEDIA.appendMarginMs - (now - (fragment.announcedAt ?? now));
  }

  private usable(fragment: Fragment): boolean {
    return this.remaining(fragment) > -MEDIA.lateFragmentMs;
  }

  private assignment(q: Quality, peer = this.self, tree = this.tree): TreeAssignment | undefined {
    return tree?.trees[q]?.find(edge => edge.peer === peer);
  }

  private treeFor(version: number): TreeVersion | null {
    if (this.tree?.version === version) return this.tree;
    const recent = this.recentTrees.get(version);
    if (recent && this.timers.now() < recent.expires) return recent.tree;
    return null;
  }

  private subscribe(from: PeerId, track: Track, message: Subscribe): void {
    const version = message.treeVersion ?? this.tree?.version;
    if (!uint(message.fromSeq) || !uint(version, 1) || !this.hooks.mediaReady(from)) return;
    const tree = this.treeFor(version);
    const edge = this.assignment(track.init.quality, from, tree);
    if (!edge || (edge.parent !== this.self && edge.backup !== this.self)) return;
    const subs = track.down.get(from) ?? [];
    const existing = subs.find(sub => sub.version === version);
    if (!existing || existing.start !== message.fromSeq) {
      const subscription: Subscription = {
        version, start: message.fromSeq, end: Infinity, lastSent: -Infinity, confirmed: false,
      };
      const retained = subs.filter(sub => sub.version !== version && this.treeFor(sub.version));
      retained.push(subscription);
      track.down.set(from, retained);
      this.readySubscriber(track, from, subscription);
    }
  }

  private canServe(track: Track, version: number): boolean {
    if (!this.treeFor(version) || !this.hooks.acceptsMedia()) return false;
    return this.holder === this.self ? this.hooks.canOriginate() : (track.upstream?.version ?? 0) >= version;
  }

  private readySubscriber(track: Track, peer: PeerId, sub: Subscription): void {
    if (!this.canServe(track, sub.version) || !this.hooks.mediaReady(peer) || sub.start > sub.end) return;
    const now = this.timers.now();
    if (sub.confirmed && now - sub.lastSent < timing.parentTickMs) return;
    this.transport.sendControl(peer, {
      t: 'link-tick', epoch: this.epoch, streamId: track.init.streamId, quality: track.init.quality,
      fromSeq: sub.start, treeVersion: sub.version,
    });
    sub.lastSent = now;
    if (sub.confirmed) return;
    sub.confirmed = true;
    for (const fragment of track.window.values()) {
      if (fragment.seq < sub.start || fragment.seq > sub.end || !this.canSend(fragment)) continue;
      for (const chunk of fragment.chunks) if (chunk) this.send(peer, chunk, fragment);
    }
  }

  private canSend(fragment: Fragment): boolean {
    return this.usable(fragment) && (this.holder !== this.self || this.hooks.canOriginate(fragment.captureTs));
  }

  private forward(track: Track, fragment: Fragment, bytes: ImmutableBytes): void {
    if (!this.canSend(fragment)) return;
    for (const [peer, subs] of track.down) {
      if (!this.hooks.mediaReady(peer)) continue;
      let attempted = false;
      let sent = false;
      for (const sub of subs) {
        if (!sub.confirmed || sub.start > fragment.seq || sub.end < fragment.seq || !this.canServe(track, sub.version)) continue;
        if (!attempted) {
          sent = this.send(peer, bytes, fragment);
          attempted = true;
        }
        if (sent) sub.lastSent = this.timers.now();
      }
    }
  }

  private send(peer: PeerId, bytes: ImmutableBytes, fragment: Fragment): boolean {
    // A chunk still queued when its fragment can no longer play only delays the next one.
    const deadline = (this.timers.now() + this.remaining(fragment) + MEDIA.lateFragmentMs) as LocalMs;
    const result = this.transport.sendMedia(peer, bytes, deadline);
    if (result === 'sent') this.uploadedBytes += bytes.byteLength;
    if (result === 'dropped') this.dropped++;
    return result === 'sent' || result === 'queued' || result === 'dropped';
  }

  private receiveTick(from: PeerId, msg: LinkTick): void {
    if (!quality(msg.quality)) return;
    const track = this.tracks.get(msg.quality);
    if (!track || msg.streamId !== track.init.streamId) return;
    const now = this.timers.now();
    if (track.upstream?.peer === from && track.upstream.version === msg.treeVersion &&
      track.upstream.fromSeq === msg.fromSeq) track.upstream.heardAt = now;
    const joining = track.joining;
    if (joining && joining.peer === from && joining.version === msg.treeVersion && joining.fromSeq === msg.fromSeq) {
      joining.confirmed = true;
      joining.heardAt = now;
      if (joining.emergency || !track.upstream || joining.firstSeen !== null) {
        this.switchParent(track, joining, joining.firstSeen ?? joining.fromSeq);
      }
    }
  }

  private switchParent(track: Track, next: Joining, seq: Seq): void {
    const previous = track.upstream;
    track.upstream = { peer: next.peer, version: next.version, fromSeq: next.fromSeq, heardAt: this.timers.now() };
    track.joining = null;
    if (previous && previous.peer !== next.peer) {
      const end = Math.max(0, seq - 1);
      const q = track.init.quality;
      track.previous = { peer: previous.peer, end, expires: this.timers.now() + this.delay() };
      this.transport.sendControl(previous.peer, {
        t: 'unsubscribe', epoch: this.epoch, streamId: track.init.streamId,
        quality: q, afterSeq: end, treeVersion: previous.version,
      });
      this.hooks.diagnose('parent-switched', next.peer, q);
    }
    track.haveDirty = true;
  }

  peerLost(peer: PeerId): void {
    for (const track of this.tracks.values()) {
      track.down.delete(peer);
      track.have.delete(peer);
      if (track.upstream?.peer === peer) track.upstream.heardAt = -Infinity;
      if (track.joining?.peer === peer) track.joining = null;
      this.planUpstream(track);
    }
  }

  peerReady(peer: PeerId): void {
    for (const track of this.tracks.values()) {
      for (const sub of track.down.get(peer) ?? []) this.readySubscriber(track, peer, sub);
    }
  }

  private planUpstream(track: Track): void {
    if (!this.tree || this.holder === this.self) return;
    const q = track.init.quality;
    const edge = this.assignment(q);
    if (!edge) {
      track.joining = null;
      if (track.upstream && !this.assignment(q, this.self, this.treeFor(track.upstream.version))) track.upstream = null;
      return;
    }
    const now = this.timers.now();
    const upstream = track.upstream;
    const lost = upstream && (!this.hooks.mediaReady(upstream.peer) || now - upstream.heardAt >= timing.parentSilenceMs);
    if (lost && !track.failed.has(upstream.peer)) {
      track.failed.set(upstream.peer, now);
      if (edge.parent === upstream.peer) this.hooks.parentFailed(upstream.peer, q);
    }
    if (!lost && upstream?.version === this.tree.version) return;
    for (const [id, seen] of track.failed) if (now - seen >= FAILED_PARENT_RETRY_MS) track.failed.delete(id);
    const usable = (peer: PeerId | null): peer is PeerId => peer !== null && this.hooks.mediaReady(peer) && !track.failed.has(peer);
    const peer = usable(edge.parent) ? edge.parent : usable(edge.backup) ? edge.backup : null;
    if (!peer) return;
    const emergency = !!lost || !upstream;
    let joining = track.joining;
    if (joining?.peer !== peer || joining.version !== this.tree.version || (emergency && !joining.emergency)) {
      const unresolved = [...track.window.values()].filter(fragment => this.usable(fragment) &&
        fragment.received < fragment.count).sort((a, b) => a.seq - b.seq)[0]?.seq;
      joining = {
        peer, version: this.tree.version, fromSeq: emergency ? unresolved ?? Math.max(0, track.tip) : track.tip + 1,
        heardAt: now, requestedAt: -Infinity, firstSeen: null, confirmed: false, emergency,
      };
      track.joining = joining;
    }
    if (!joining.confirmed && now - joining.requestedAt >= timing.parentTickMs) {
      joining.requestedAt = now;
      this.transport.sendControl(peer, {
        t: 'subscribe', epoch: this.epoch, streamId: track.init.streamId, quality: q,
        fromSeq: joining.fromSeq, treeVersion: joining.version,
      });
    }
  }

  private repairPeers(quality: Quality, peer = this.self): Set<PeerId> {
    const peers = new Set<PeerId>();
    for (const tree of [this.tree, ...Array.from(this.recentTrees.values(), entry => entry.tree)]) {
      const edge = this.assignment(quality, peer, tree);
      if (!edge) continue;
      peers.add(edge.parent);
      if (edge.backup) peers.add(edge.backup);
      for (const partner of edge.partners) peers.add(partner);
    }
    return peers;
  }

  private shareHave(track: Track): void {
    const q = track.init.quality;
    const baseSeq = Math.max(0, track.tip - OVERLAY.haveWindow + 1);
    let completeMask = 0;
    let partial: Fragment | null = null;
    for (const fragment of track.window.values()) {
      if (fragment.received === fragment.count) completeMask |= 1 << (fragment.seq - baseSeq);
      else if (fragment.received > 0 && (!partial || fragment.seq > partial.seq)) partial = fragment;
    }
    const partialChunks: number[] = [];
    partial?.chunks.forEach((chunk, index) => { if (chunk) partialChunks.push(index); });
    const have: Have = {
      t: 'have', epoch: this.epoch, streamId: track.init.streamId, quality: q, baseSeq,
      completeMask, partialSeq: partial?.seq ?? null, partialChunks,
    };
    const peers = new Set<PeerId>();
    for (const tree of [this.tree, ...Array.from(this.recentTrees.values(), entry => entry.tree)]) for (const edge of tree?.trees[q] ?? []) {
      if (edge.parent === this.self || edge.backup === this.self || edge.partners.includes(this.self)) peers.add(edge.peer);
    }
    for (const peer of peers) this.transport.sendControl(peer, have);
    track.haveDirty = false;
  }

  private receiveHave(from: PeerId, track: Track, have: Have): void {
    if (!this.repairPeers(track.init.quality).has(from) || !uint(have.baseSeq) ||
      !uint(have.completeMask, 0, (1 << OVERLAY.haveWindow) - 1) ||
      (have.partialSeq !== null && !uint(have.partialSeq, have.baseSeq, have.baseSeq + OVERLAY.haveWindow - 1)) ||
      !this.validIndices(have.partialChunks, MAX_CHUNKS_PER_FRAGMENT, true) ||
      have.baseSeq < (track.have.get(from)?.baseSeq ?? 0)) return;
    track.have.set(from, have);
  }

  private validIndices(chunks: readonly number[], count: number, allowEmpty = false): boolean {
    return Array.isArray(chunks) && (allowEmpty || chunks.length > 0) && chunks.length <= count &&
      chunks.every(index => uint(index, 0, count - 1)) && new Set(chunks).size === chunks.length;
  }

  private answerRepair(from: PeerId, track: Track, request: Repair): void {
    if (!uint(request.seq) || !this.repairPeers(track.init.quality, from).has(this.self) ||
      !this.hooks.acceptsMedia()) return;
    const entry = track.window.get(request.seq);
    if (!this.validIndices(request.chunks, entry?.count ?? MAX_CHUNKS_PER_FRAGMENT)) return;
    const missing: number[] = [];
    const eligible = entry && this.canSend(entry);
    for (const index of request.chunks) {
      const chunk = eligible ? entry.chunks[index] : undefined;
      if (chunk && entry) {
        const response = chunk.slice();
        const flag = MEDIA_HEADER_LAYOUT.flags.offset;
        response[flag] = (response[flag] ?? 0) | MEDIA_FLAG_REPAIR;
        if (!this.send(from, response, entry)) missing.push(index);
      } else missing.push(index);
    }
    if (missing.length) this.transport.sendControl(from, { ...request, t: 'repair-nack', chunks: missing });
  }

  private repair(track: Track, entry: Fragment, parentLate: boolean): void {
    const now = this.timers.now();
    const remaining = this.remaining(entry);
    const depth = this.assignment(track.init.quality)?.depth;
    if (entry.announcedAt === null || depth === undefined || !this.usable(entry)) return;
    // Give push its expected lead. In a broken branch, pull can start immediately.
    if (!parentLate && remaining > 2 * timing.repairRequestTimeoutMs &&
      now - entry.announcedAt < depth * timing.parentTickMs) return;
    const providers = [...this.repairPeers(track.init.quality)].filter(id =>
      this.hooks.mediaReady(id) && !track.failed.has(id));
    const requests = new Map<PeerId, number[]>();
    for (let i = 0; i < entry.count; i++) {
      const current = entry.requests.get(i);
      if (entry.chunks[i] || (current && now < current.until)) continue;
      const available = providers.filter(id => !current?.tried.has(id) &&
        (this.advertises(track.have.get(id), entry.seq, i) || parentLate || remaining <= 2 * timing.repairRequestTimeoutMs));
      available.sort((a, b) => Number(this.advertises(track.have.get(b), entry.seq, i)) -
        Number(this.advertises(track.have.get(a), entry.seq, i)) || this.hooks.upload(b) - this.hooks.upload(a));
      const peer = available[0];
      if (!peer) continue;
      const tried = current?.tried ?? new Set();
      tried.add(peer);
      entry.requests.set(i, { peer, until: now + timing.repairRequestTimeoutMs, tried });
      const list = requests.get(peer) ?? [];
      list.push(i);
      requests.set(peer, list);
    }
    for (const [peer, chunks] of requests) this.transport.sendControl(peer, {
      t: 'repair', epoch: this.epoch, streamId: track.init.streamId, quality: track.init.quality, seq: entry.seq, chunks,
    });
  }

  private advertises(have: Have | undefined, seq: Seq, index: number): boolean {
    if (!have) return false;
    const offset = seq - have.baseSeq;
    return (offset >= 0 && offset < OVERLAY.haveWindow && !!(have.completeMask & (1 << offset))) ||
      (have.partialSeq === seq && have.partialChunks.includes(index));
  }

  tick(): void {
    const now = this.timers.now();
    for (const [version, entry] of this.recentTrees) if (now >= entry.expires) this.recentTrees.delete(version);
    const holder = this.holder;
    if (!holder) return;
    if (holder === this.self && this.pendingInits.size && this.hooks.canOriginate()) {
      const latest = Math.max(...Array.from(this.pendingInits.values(), init => init.streamId));
      for (const init of this.pendingInits.values()) if (init.streamId === latest) this.publishInit(init);
      this.pendingInits.clear();
    }
    if (this.holder !== this.self && this.assignment(this.preferred()) && !this.tracks.has(this.preferred())) {
      this.askInit(this.preferred());
    }
    if (!this.hooks.acceptsMedia()) return;
    for (const track of this.tracks.values()) {
      this.planUpstream(track);
      for (const [child, subscriptions] of track.down) {
        const alive = subscriptions.filter(sub => this.treeFor(sub.version) &&
          (sub.end === Infinity || track.tip <= sub.end + OVERLAY.haveWindow));
        if (!alive.length) track.down.delete(child);
        else if (alive.length !== subscriptions.length) track.down.set(child, alive);
        for (const sub of alive) this.readySubscriber(track, child, sub);
      }
      if (track.haveDirty) this.shareHave(track);
      const edge = this.assignment(track.init.quality);
      if (holder !== this.self && !edge) continue;
      const parentLate = !track.upstream || this.timers.now() - track.upstream.heardAt >= timing.parentSilenceMs ||
        track.upstream.peer === edge?.backup;
      const entries = [...track.window.values()].sort((a, b) => a.captureTs - b.captureTs);
      for (const fragment of entries) {
        if (fragment.received === fragment.count) this.deliver(track, fragment);
        else if (this.usable(fragment)) this.repair(track, fragment, parentLate);
        else if (!fragment.missed) {
          fragment.missed = true;
          this.missed++;
        }
      }
    }
  }
}
