declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type PeerId = Brand<string, 'PeerId'>;
export type RoomCode = Brand<string, 'RoomCode'>;
export type LocalMs = Brand<number, 'LocalMs'>;
export type CommonMs = Brand<number, 'CommonMs'>;
export type DurationMs = number;

export type Epoch = number;
export type StreamId = number;
export type Seq = number;

export const asPeerId = (value: string): PeerId => value as PeerId;
export const asLocalMs = (value: number): LocalMs => value as LocalMs;
export const asCommonMs = (value: number): CommonMs => value as CommonMs;

export function localNow(): LocalMs {
  return (performance.timeOrigin + performance.now()) as LocalMs;
}

export type Unsubscribe = () => void;

export interface Emitter<Events extends object> {
  on<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void): Unsubscribe;
}

export const APP_ID = 'live-p2p';
export const PROTOCOL_VERSION = 4;

export const TRYSTERO = {
  package: '@trystero-p2p/nostr',
  version: '0.27.0',
  relayUrls: [
    'wss://relay.primal.net', 'wss://relay.snort.social', 'wss://relay.wavlake.com',
    'wss://yabu.me', 'wss://nostr.data.haus', 'wss://relay.mostro.network',
  ],
  maxRelayUrls: 6,
  identity: 'none',
  iceServers: [] as readonly never[],
} as const;

export type Quality = '1080p' | '720p' | '480p';
export const QUALITIES: readonly Quality[] = ['1080p', '720p', '480p'];

export interface QualityProfile {
  readonly width: number;
  readonly height: number;
  readonly videoBitrate: number;
  readonly maxFps: number;
}

export const QUALITY_PROFILES: Readonly<Record<Quality, QualityProfile>> = {
  '1080p': { width: 1920, height: 1080, videoBitrate: 6_000_000, maxFps: 30 },
  '720p': { width: 1280, height: 720, videoBitrate: 3_000_000, maxFps: 30 },
  '480p': { width: 854, height: 480, videoBitrate: 1_200_000, maxFps: 30 },
};

export const MEDIA = {
  /** Requested codec; the published MIME always comes from Mediabunny's `output.getMimeType()`. */
  defaultMime: 'video/mp4; codecs="avc1.64001f, mp4a.40.2"',
  audioBitrate: 128_000,
  audioSampleRate: 48_000,
  audioChannels: 2,
  fragmentDurationMs: 1000,
  expectedEmitDelayMs: 1050,
  liveLatencyMs: 1500,
  playoutDelayMs: 0,
  minPlayoutDelayMs: 0,
  maxPlayoutDelayMs: 8000,
  appendMarginMs: 150,
  /** A fragment that misses its start still plays its tail when it arrives within this long. */
  lateFragmentMs: 750,
  minPlaybackRate: 0.97,
  maxPlaybackRate: 1.03,
  rateGainPerSecond: 0.5,
  rateDeadZoneMs: 20,
  seekThresholdMs: 500,
  pruneBehindMs: 30_000,
  pruneIntervalMs: 5_000,
  captureMinFps: 5,
} as const;

export const CLOCK = {
  burstPings: 8,
  burstSpacingMs: 60,
  pingIntervalMs: 2000,
  window: 8,
  spikeHoldMs: 4000,
  maxDriftPpm: 500,
} as const;

export const CHANNELS = {
  /** Media goes on this negotiated channel, created on both sides, only after `media-ready`. */
  mediaId: 64,
  reservedId: 65,
  media: { negotiated: true, id: 64, ordered: false, maxPacketLifeTime: 2500 } as const satisfies RTCDataChannelInit,
} as const;

export const BACKPRESSURE = {
  minHighWater: 64 * 1024,
  maxHighWater: 1024 * 1024,
  highWaterSeconds: 0.25,
  lowWaterDivisor: 4,
  maxQueuedFragments: 2,
} as const;

export const SESSION_TIMING = {
  /** Session ticks come from a dedicated Worker timer (hidden tabs align main-thread timers to ~1 s). */
  tickMs: 100,
  heartbeatMs: 500,
  promiseMs: 2000,
  /** Must stay < promiseMs. */
  leaseMs: 1500,
  candidateStaggerMs: 1000,
  claimTimeoutMs: 1000,
  handoffLeadMs: 2000,
  handoffAcceptTimeoutMs: 15_000,
  /** A new holder ignores takeover requests for this long, so two people cannot bounce the host back and forth. */
  takeoverCooldownMs: 20_000,
  /** How long a member waits for the holder to answer a takeover request. */
  takeoverTimeoutMs: 8000,
  memberEvictMs: 10_000,
  manualRecoveryAfterMs: 10_000,
  metricsIntervalMs: 2000,
  treeRebalanceMs: 10_000,
  parentTickMs: 250,
  parentSilenceMs: 600,
  repairRequestTimeoutMs: 250,
  joinTimeoutMs: 8000,
  routeVerifyTimeoutMs: 6000,
} as const;

// A message is at most MEDIA_MESSAGE_BYTES (65536) including the header, which respects
// min(65536, pc.sctp.maxMessageSize) on every pair observed (262144 in Chromium, 1 GiB Firefox-Firefox).

export const MEDIA_HEADER_MAGIC = 0x54;
export const MEDIA_HEADER_VERSION = 1;
export const MEDIA_HEADER_BYTES = 36;
export const MEDIA_MESSAGE_BYTES = 65_536;
export const CHUNK_PAYLOAD_BYTES = MEDIA_MESSAGE_BYTES - MEDIA_HEADER_BYTES; // 65500
export const MAX_CHUNKS_PER_FRAGMENT = 64;
export const MAX_FRAGMENT_BYTES = MAX_CHUNKS_PER_FRAGMENT * CHUNK_PAYLOAD_BYTES; // 4,192,000
export const MEDIA_FLAG_REPAIR = 0b0000_0001;

export type HeaderFieldType = 'u8' | 'u16' | 'u32' | 'f64';

export interface HeaderField {
  readonly offset: number;
  readonly type: HeaderFieldType;
}

export const MEDIA_HEADER_LAYOUT = {
  magic: { offset: 0, type: 'u8' },
  version: { offset: 1, type: 'u8' },
  quality: { offset: 2, type: 'u8' },
  flags: { offset: 3, type: 'u8' },
  epoch: { offset: 4, type: 'u32' },
  streamId: { offset: 8, type: 'u32' },
  seq: { offset: 12, type: 'u32' },
  captureTs: { offset: 16, type: 'f64' },
  chunkIndex: { offset: 24, type: 'u16' },
  chunkCount: { offset: 26, type: 'u16' },
  fragmentBytes: { offset: 28, type: 'u32' },
  chunkOffset: { offset: 32, type: 'u32' },
} as const satisfies Record<string, HeaderField>;

export const FIELD_WIDTH: Readonly<Record<HeaderFieldType, number>> = { u8: 1, u16: 2, u32: 4, f64: 8 };

export const QUALITY_CODES: Readonly<Record<Quality, number>> = { '720p': 0, '480p': 1, '1080p': 2 };
const QUALITY_BY_CODE: readonly Quality[] = ['720p', '480p', '1080p'];

export interface MediaHeader {
  readonly epoch: Epoch;
  readonly streamId: StreamId;
  readonly quality: Quality;
  readonly seq: Seq;
  readonly captureTs: CommonMs;
  readonly chunkIndex: number;
  readonly chunkCount: number;
  readonly fragmentBytes: number;
  readonly chunkOffset: number;
  readonly flags: number;
}

export interface FragmentKey {
  readonly epoch: Epoch;
  readonly streamId: StreamId;
  readonly quality: Quality;
  readonly seq: Seq;
}

export type MediaHeaderError =
  | 'too-short'
  | 'too-long'
  | 'bad-magic'
  | 'bad-version'
  | 'bad-quality'
  | 'bad-epoch'
  | 'bad-stream'
  | 'bad-chunk'
  | 'bad-length'
  | 'bad-offset'
  | 'bad-timestamp';

export type MediaHeaderResult =
  | { readonly ok: true; readonly header: MediaHeader; readonly payloadBytes: number }
  | { readonly ok: false; readonly error: MediaHeaderError };

export const chunkCountFor = (fragmentBytes: number): number => Math.ceil(fragmentBytes / CHUNK_PAYLOAD_BYTES);

export const chunkPayloadBytes = (fragmentBytes: number, chunkIndex: number): number =>
  Math.min(CHUNK_PAYLOAD_BYTES, fragmentBytes - chunkIndex * CHUNK_PAYLOAD_BYTES);

export const wireBytesFor = (fragmentBytes: number): number =>
  (chunkCountFor(fragmentBytes) - 1) * MEDIA_MESSAGE_BYTES + MEDIA_HEADER_BYTES + chunkPayloadBytes(fragmentBytes, chunkCountFor(fragmentBytes) - 1);

export function writeMediaHeader(view: DataView, byteOffset: number, header: MediaHeader): void {
  const L = MEDIA_HEADER_LAYOUT;
  view.setUint8(byteOffset + L.magic.offset, MEDIA_HEADER_MAGIC);
  view.setUint8(byteOffset + L.version.offset, MEDIA_HEADER_VERSION);
  view.setUint8(byteOffset + L.quality.offset, QUALITY_CODES[header.quality]);
  view.setUint8(byteOffset + L.flags.offset, header.flags & 0xff);
  view.setUint32(byteOffset + L.epoch.offset, header.epoch);
  view.setUint32(byteOffset + L.streamId.offset, header.streamId);
  view.setUint32(byteOffset + L.seq.offset, header.seq);
  view.setFloat64(byteOffset + L.captureTs.offset, header.captureTs);
  view.setUint16(byteOffset + L.chunkIndex.offset, header.chunkIndex);
  view.setUint16(byteOffset + L.chunkCount.offset, header.chunkCount);
  view.setUint32(byteOffset + L.fragmentBytes.offset, header.fragmentBytes);
  view.setUint32(byteOffset + L.chunkOffset.offset, header.chunkOffset);
}

export function readMediaHeader(view: DataView, byteOffset = 0, messageBytes = view.byteLength - byteOffset): MediaHeaderResult {
  const L = MEDIA_HEADER_LAYOUT;
  if (!Number.isSafeInteger(byteOffset) || !Number.isSafeInteger(messageBytes) || byteOffset < 0 || byteOffset + messageBytes > view.byteLength) {
    return { ok: false, error: 'bad-length' };
  }
  if (messageBytes <= MEDIA_HEADER_BYTES) return { ok: false, error: 'too-short' };
  if (messageBytes > MEDIA_MESSAGE_BYTES) return { ok: false, error: 'too-long' };
  if (view.getUint8(byteOffset + L.magic.offset) !== MEDIA_HEADER_MAGIC) return { ok: false, error: 'bad-magic' };
  if (view.getUint8(byteOffset + L.version.offset) !== MEDIA_HEADER_VERSION) return { ok: false, error: 'bad-version' };
  const quality = QUALITY_BY_CODE[view.getUint8(byteOffset + L.quality.offset)];
  if (!quality) return { ok: false, error: 'bad-quality' };
  const epoch = view.getUint32(byteOffset + L.epoch.offset);
  if (epoch === 0) return { ok: false, error: 'bad-epoch' };
  const streamId = view.getUint32(byteOffset + L.streamId.offset);
  if (streamId === 0) return { ok: false, error: 'bad-stream' };
  const captureTs = view.getFloat64(byteOffset + L.captureTs.offset);
  if (!Number.isFinite(captureTs) || captureTs <= 0) return { ok: false, error: 'bad-timestamp' };
  const chunkIndex = view.getUint16(byteOffset + L.chunkIndex.offset);
  const chunkCount = view.getUint16(byteOffset + L.chunkCount.offset);
  if (chunkCount < 1 || chunkCount > MAX_CHUNKS_PER_FRAGMENT || chunkIndex >= chunkCount) return { ok: false, error: 'bad-chunk' };
  const fragmentBytes = view.getUint32(byteOffset + L.fragmentBytes.offset);
  if (fragmentBytes < 1 || fragmentBytes > MAX_FRAGMENT_BYTES || chunkCountFor(fragmentBytes) !== chunkCount) return { ok: false, error: 'bad-length' };
  const payloadBytes = messageBytes - MEDIA_HEADER_BYTES;
  if (payloadBytes !== chunkPayloadBytes(fragmentBytes, chunkIndex)) return { ok: false, error: 'bad-length' };
  const chunkOffset = view.getUint32(byteOffset + L.chunkOffset.offset);
  if (chunkOffset !== chunkIndex * CHUNK_PAYLOAD_BYTES) return { ok: false, error: 'bad-offset' };
  return {
    ok: true,
    payloadBytes,
    header: {
      epoch,
      streamId,
      quality,
      seq: view.getUint32(byteOffset + L.seq.offset),
      captureTs: captureTs as CommonMs,
      chunkIndex,
      chunkCount,
      fragmentBytes,
      chunkOffset,
      flags: view.getUint8(byteOffset + L.flags.offset),
    },
  };
}

export type ImmutableBytes = Readonly<Uint8Array<ArrayBuffer>>;
/** Bytes valid only until the call, or the promise it returns, completes; copy to keep. */
export type LentBytes = Uint8Array<ArrayBuffer>;
/** Ownership passes to the receiver; the sender must not touch it again (it may be transferred). */
export type OwnedBuffer = ArrayBuffer;

export interface StreamInit {
  readonly epoch: Epoch;
  readonly streamId: StreamId;
  readonly quality: Quality;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
  readonly init: ArrayBuffer;
  readonly mediaZeroCaptureTs: CommonMs;
  readonly fragmentDurationMs: number;
}

export interface EncodedFragment {
  readonly key: FragmentKey;
  readonly captureTs: CommonMs;
  readonly fragmentBytes: number;
  readonly chunkCount: number;
  readonly wire: OwnedBuffer;
}

export interface FragmentMeta {
  readonly key: FragmentKey;
  readonly captureTs: CommonMs;
  readonly fragmentBytes: number;
  readonly repaired: boolean;
}

const ROOM_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ROOM_CODE_BYTES = 32;
const ROOM_CODE_BODY_LENGTH = 52;
const ROOM_CODE_LENGTH = ROOM_CODE_BODY_LENGTH + 1;
const ROOM_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{53}$/;
export const INVITE_VERSION = '2';

export const ROOM_KDF = {
  prefix: 'room:',
  domain: 'live-p2p/room/v2',
} as const;

export const LOBBY_KDF = {
  prefix: 'lobby:',
  salt: 'live-p2p/lobby/v2',
  iterations: 600_000,
  bits: 256,
  hash: 'SHA-256',
  separator: '\u0000',
} as const;

export interface Invite {
  readonly code: RoomCode;
  readonly password: string | null;
}

export type InviteError = 'empty' | 'bad-link' | 'bad-version' | 'bad-length' | 'bad-symbol' | 'bad-checksum';
export type InviteResult = { readonly ok: true; readonly invite: Invite } | { readonly ok: false; readonly error: InviteError };

const symbolValue = (symbol: string): number => ROOM_CODE_ALPHABET.indexOf(symbol);

function roomCodeCheckSymbol(body: string): string {
  let factor = 2;
  let sum = 0;
  for (let i = body.length - 1; i >= 0; i--) {
    let addend = factor * symbolValue(body.charAt(i));
    factor = factor === 2 ? 1 : 2;
    addend = Math.floor(addend / 32) + (addend % 32);
    sum += addend;
  }
  return ROOM_CODE_ALPHABET.charAt((32 - (sum % 32)) % 32);
}

export function isValidRoomCode(code: string): code is RoomCode {
  // The last body symbol carries the one remaining bit of the 256-bit secret.
  const lastBit = code.charAt(ROOM_CODE_BODY_LENGTH - 1);
  return ROOM_CODE_PATTERN.test(code) && (lastBit === '0' || lastBit === '1') &&
    roomCodeCheckSymbol(code.slice(0, ROOM_CODE_BODY_LENGTH)) === code.charAt(ROOM_CODE_BODY_LENGTH);
}

export function createRoomCode(): RoomCode {
  let bits = 0n;
  for (const byte of crypto.getRandomValues(new Uint8Array(ROOM_CODE_BYTES))) bits = (bits << 8n) | BigInt(byte);
  let body = '';
  for (let i = 0; i < ROOM_CODE_BODY_LENGTH; i++) {
    body += ROOM_CODE_ALPHABET.charAt(Number(bits & 31n));
    bits >>= 5n;
  }
  return (body + roomCodeCheckSymbol(body)) as RoomCode;
}

export function formatInviteLink(origin: string, invite: Invite): string {
  const params = new URLSearchParams({ v: INVITE_VERSION, c: invite.code });
  if (invite.password) params.set('p', invite.password);
  return `${origin.replace(/\/+$/, '')}/#${params.toString()}`;
}

export function parseInvite(input: string, typedPassword: string | null = null): InviteResult {
  const text = input.trim();
  if (!text) return { ok: false, error: 'empty' };
  const hashIndex = text.indexOf('#');
  if (hashIndex >= 0 || /[=&]/.test(text)) {
    const params = new URLSearchParams(hashIndex >= 0 ? text.slice(hashIndex + 1) : text);
    if (params.get('v') !== INVITE_VERSION) return { ok: false, error: params.has('c') ? 'bad-version' : 'bad-link' };
    const code = params.get('c');
    if (!code) return { ok: false, error: 'bad-link' };
    const checked = checkCode(code);
    if (!checked.ok) return checked;
    const password = params.get('p') ?? typedPassword;
    return { ok: true, invite: { code: checked.invite.code, password: password ? password : null } };
  }
  const checked = checkCode(text);
  if (!checked.ok) return checked;
  return { ok: true, invite: { code: checked.invite.code, password: typedPassword ? typedPassword : null } };
}

function checkCode(raw: string): InviteResult {
  const cleaned = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (cleaned.length !== ROOM_CODE_LENGTH) return { ok: false, error: 'bad-length' };
  if (!ROOM_CODE_PATTERN.test(cleaned)) return { ok: false, error: 'bad-symbol' };
  if (!isValidRoomCode(cleaned)) return { ok: false, error: 'bad-checksum' };
  return { ok: true, invite: { code: cleaned, password: null } };
}

export const ROOM_LIMITS = {
  maxPeers: 32,
  roomNameMax: 40,
  nicknameMax: 24,
  passwordMax: 64,
  chatTextMax: 500,
  /** Trystero actions above 16 KiB need an extra offer/accept round trip. */
  controlMessageMax: 16 * 1024,
  maxPartners: 3,
} as const;

export const STORAGE_KEYS = {
  nickname: 'live-p2p.nickname',
  quality: 'live-p2p.quality',
  volume: 'live-p2p.volume',
  relayUrls: 'live-p2p.relay-urls',
} as const;

export type QualityPreference = 'auto' | Quality;

export interface RoomOptions {
  readonly roomName: string;
  readonly password: string | null;
  readonly listed: boolean;
  readonly networks: readonly LobbyNetwork[];
  readonly maxQuality: Quality;
  readonly nickname: string;
  readonly lowerQualityOnFailure: boolean;
}

export interface RoomSettings {
  readonly roomName: string;
  readonly hasPassword: boolean;
  readonly listed: boolean;
  readonly qualities: readonly Quality[];
  readonly playoutDelayMs: number;
  readonly timelineAnchor: CommonMs;
  /** The holder lets any member that can host take the host over (an automatically accepted handoff). */
  readonly allowTakeover?: boolean;
}

export type PlaybackSettings = Pick<RoomSettings, 'qualities' | 'playoutDelayMs' | 'allowTakeover'>;

export interface LobbyNetwork {
  readonly name: string;
  readonly password: string;
}

export type VpnKind = 'radmin' | 'hamachi';
export type RouteKind = VpnKind | 'lan';

/** The warning for a relayed VPN path opens above `highMs` and closes only below `clearMs`. */
export const VPN_RTT = { highMs: 150, clearMs: 120 } as const;

export const LOBBY_LIMITS = {
  maxListedHosts: 32,
  maxBrowseConnections: 32,
  verifyTimeoutMs: 6000,
  pingIntervalMs: 5000,
  idleLeaveMs: 120_000,
  maxHostConnections: 64,
} as const;

/** Sent by the host to a seeker only after the route is verified. */
export interface LobbyAnnouncement {
  readonly proto: number;
  readonly code: RoomCode;
  readonly roomName: string;
  readonly hostNick: string;
  readonly viewers: number;
  readonly hasPassword: boolean;
  readonly qualities: readonly Quality[];
}

export interface DiscoveredRoom extends LobbyAnnouncement {
  readonly network: string;
  readonly route: RouteKind;
  readonly rttMs: number | null;
  readonly lastSeen: LocalMs;
}

export type BrowseStatus = 'deriving' | 'searching' | 'ready' | 'stopped' | 'error';

export interface BrowseState {
  readonly status: BrowseStatus;
  readonly unverifiedHosts: number;
  readonly diagnostics: readonly DiagnosticCode[];
}

export interface BrowseEvents {
  room: DiscoveredRoom;
  'room-lost': { readonly code: RoomCode; readonly network: string };
  state: BrowseState;
}

export interface BrowseSession extends Emitter<BrowseEvents> {
  readonly state: BrowseState;
  setVisible(visible: boolean): void;
  refresh(): void;
  stop(): Promise<void>;
}

export interface AnnounceSession {
  update(announcement: LobbyAnnouncement): void;
  stop(): Promise<void>;
}

export interface DiscoveryPort {
  /** A live microphone track can establish permission, including a muted track held by Firefox's UI. */
  browse(networks: readonly LobbyNetwork[], microphone?: MediaStreamTrack | null): BrowseSession;
  announce(networks: readonly LobbyNetwork[], announcement: LobbyAnnouncement, microphone?: MediaStreamTrack | null): AnnounceSession;
}

export type RouteStatus = 'pending' | 'verified' | 'blocked' | 'unverifiable';

export interface RouteVerdict {
  readonly status: RouteStatus;
  readonly reason: string;
  readonly route: RouteKind | null;
  readonly localAddress: string | null;
  readonly remoteAddress: string | null;
}

export interface TransportPeerInfo {
  readonly id: PeerId;
  readonly route: RouteVerdict;
  readonly ready?: boolean;
  readonly mediaReady: boolean;
  readonly rttMs: number | null;
}

export interface CandidateFilterReport {
  /** Local VPN host candidates kept by the filter; 0 means no microphone permission or VPN off. */
  readonly keptLocal: number;
  readonly droppedLocal: number;
}

export interface MediaQueueState {
  readonly bufferedAmount: number;
  readonly highWater: number;
  readonly queuedMessages: number;
  readonly droppedFragments: number;
}

export type MediaSendResult = 'sent' | 'queued' | 'dropped' | 'blocked' | 'closed';

export interface TransportJoinParams {
  readonly roomId: string;
  readonly password: string;
}

export interface TransportEvents {
  'peer-join': TransportPeerInfo;
  /** On a crash it arrives only after ICE `disconnected` + 5 s or `failed`: never use it for failure detection. */
  'peer-leave': { readonly id: PeerId };
  'peer-ready': TransportPeerInfo;
  'peer-blocked': TransportPeerInfo;
  route: { readonly id: PeerId; readonly verdict: RouteVerdict };
  'media-ready': { readonly id: PeerId };
  control: { readonly from: PeerId; readonly message: ControlMessage; readonly attachment: ArrayBuffer | null };
  media: { readonly from: PeerId; readonly message: ImmutableBytes };
  drain: { readonly id: PeerId };
  filter: CandidateFilterReport;
  diagnostic: DiagnosticEntry;
  'signaling-restored': undefined;
  recovery: TransportRecovery;
  /** Delivered only while the route to that peer is verified; `null` means stop playing it. */
  voice: { readonly from: PeerId; readonly stream: MediaStream | null };
}

export type TransportState = 'idle' | 'joining' | 'joined' | 'leaving' | 'closed';

export interface TransportRecovery {
  readonly peer: PeerId;
  readonly status: 'renegotiating' | 'signaling' | 'manual' | 'recovered';
  readonly reason: string;
}

export interface TransportPeerMetrics extends TransportPeerInfo {
  readonly bytesSent: number;
  readonly bytesReceived: number;
  readonly sendBps: number;
  readonly receiveBps: number;
  readonly queue: MediaQueueState;
  readonly rejectedMessages: number;
  readonly voice: 'off' | 'sending' | 'blocked';
}

export interface TransportMetrics {
  readonly at: LocalMs;
  readonly state: TransportState;
  readonly relays: { readonly open: number; readonly total: number };
  readonly filter: CandidateFilterReport;
  readonly uploadBps: number;
  readonly downloadBps: number;
  readonly peers: readonly TransportPeerMetrics[];
  readonly recovery: readonly TransportRecovery[];
}

export interface TransportPort extends Emitter<TransportEvents> {
  readonly invite?: Invite | null;
  readonly selfId: PeerId;
  /** The caller handles microphone permission first. */
  join(params?: TransportJoinParams): Promise<void>;
  leave(): Promise<void>;
  restartIce?(to: PeerId): boolean;
  peers(): readonly TransportPeerInfo[];
  /** Only reaches peers whose route is verified. */
  sendControl(to: PeerId | 'all', message: ControlMessage, attachment?: ArrayBuffer): number;
  sendMedia(to: PeerId, message: ImmutableBytes, deadline?: LocalMs): MediaSendResult;
  mediaQueue(to: PeerId): MediaQueueState;
  /** Mute with `track.enabled = false`: keeping the microphone alive keeps the VPN candidates in Firefox. */
  setVoiceTrack?(track: MediaStreamTrack | null): void;
  metrics?(): TransportMetrics;
}

export interface CaptureSupport {
  /** Without MediaStreamTrackProcessor (Firefox) the capture is video only: frames come from a <video> element. */
  readonly canHost: boolean;
  readonly reason: DiagnosticCode | null;
}

export interface CaptureSettings {
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly hasAudio: boolean;
  readonly audioChannels: number;
  /** The audio is the whole system's output (window capture in Chromium), not only the shared surface's. */
  readonly systemAudio?: boolean;
  /** The audio was requested from the shared window alone. The host already hears it on the PC. */
  readonly windowAudio?: boolean;
}

/** What a shared window sends as sound: its own audio, or everything the PC plays. */
export type WindowAudio = 'window' | 'system';

export interface ShareOptions {
  readonly windowAudio?: WindowAudio;
}

export type CaptureState = 'live' | 'ended';

export interface CaptureEvents {
  ended: { readonly at: LocalMs };
}

export interface CaptureHandle extends Emitter<CaptureEvents> {
  readonly id: string;
  readonly state: CaptureState;
  readonly settings: CaptureSettings;
  /**
   * Without MediaStreamTrackProcessor the video comes as a MessagePort that receives each VideoFrame transferred
   * (null ends it; any message back stops it): a transferred ReadableStream would clone every frame and leave the
   * original open in the window.
   */
  takeReadables(): { readonly video: ReadableStream<VideoFrame> | MessagePort; readonly audio: ReadableStream<AudioData> | null };
  stop(): void;
}

export type CaptureError = 'denied' | 'cancelled' | 'no-audio' | 'unsupported' | 'failed';

export interface CapturePort {
  readonly support: CaptureSupport;
  /** Must be called synchronously inside the click handler (transient activation). */
  requestCapture(options?: ShareOptions): Promise<CaptureHandle>;
}

export interface ClockModel {
  /** common = local + offsetMs + driftPpm x 1e-6 x (local - referenceLocalMs) */
  readonly offsetMs: number;
  readonly driftPpm: number;
  readonly referenceLocalMs: LocalMs;
}

export interface EncoderStartParams {
  readonly capture: CaptureHandle;
  readonly epoch: Epoch;
  readonly streamId: StreamId;
  readonly qualities: readonly Quality[];
  readonly clock: ClockModel;
  readonly startAt: CommonMs | null;
}

export type EncoderState = 'idle' | 'starting' | 'calibrating' | 'running' | 'stopping' | 'stopped' | 'failed';

export interface EncoderStats {
  readonly state: EncoderState;
  readonly hardware: boolean | null;
  readonly inputFps: number;
  readonly droppedFrames: number;
  readonly bitrate: Readonly<Partial<Record<Quality, number>>>;
}

export interface EncoderEvents {
  init: StreamInit;
  fragment: EncodedFragment;
  stats: EncoderStats;
  error: { readonly code: DiagnosticCode; readonly message: string };
  finished: { readonly epoch: Epoch; readonly streamId: StreamId; readonly lastSeq: Seq | null };
}

export interface EncoderPort extends Emitter<EncoderEvents> {
  readonly state: EncoderState;
  start(params: EncoderStartParams): Promise<void>;
  forceKeyframe(): void;
  stop(): Promise<void>;
}

export interface ClockEvents {
  ready: { readonly errorBoundMs: number };
  step: { readonly deltaMs: number };
}

export interface ClockPort extends Emitter<ClockEvents> {
  toCommon(local: LocalMs): CommonMs;
  toLocal(common: CommonMs): LocalMs;
  readonly errorBoundMs: number;
  readonly ready: boolean;
  follow(holder: PeerId): void;
  /** Called by the session on EVERY new epoch, including voluntary handoffs, before follow(newHolder). */
  reset(): void;
  becomeReference(): void;
  model(): ClockModel;
  handle(from: PeerId, message: ClockMessage): void;
}

export interface FrameSample {
  readonly commonDisplayTs: CommonMs;
  readonly mediaTime: number;
  readonly key: FragmentKey | null;
  readonly errorMs: number;
}

export type PlayerState = 'idle' | 'waiting-init' | 'buffering' | 'playing' | 'stalled' | 'switching' | 'error';

export interface PlaybackHealth {
  readonly state: PlayerState;
  readonly bufferAheadMs: number;
  readonly driftMs: number;
  readonly playbackRate: number;
  readonly currentKey: FragmentKey | null;
}

export interface PlayerEvents {
  frame: FrameSample;
  gap: { readonly fromCommon: CommonMs; readonly toCommon: CommonMs; readonly durationMs: number };
  seek: { readonly driftMs: number };
  quota: { readonly prunedToSeconds: number };
  stall: { readonly at: CommonMs };
  'quality-advice': { readonly suggested: Quality; readonly reason: 'buffer-low' | 'buffer-healthy' };
  error: { readonly code: DiagnosticCode; readonly message: string };
  health: PlaybackHealth;
}

export interface PlayerPort extends Emitter<PlayerEvents> {
  attach(video: HTMLVideoElement): void;
  setTimeline(anchor: CommonMs, playoutDelayMs: number): void;
  appendInit(init: StreamInit): Promise<void>;
  appendFragment(meta: FragmentMeta, bytes: LentBytes): Promise<void>;
  scheduleCut(cutTs: CommonMs, next: { readonly epoch: Epoch; readonly streamId: StreamId }): void;
  readonly health: PlaybackHealth;
  destroy(): void;
}

/** The holder changes one member at a time. */
export interface MembershipConfig {
  readonly version: number;
  readonly members: readonly PeerId[];
}

export const quorumOf = (config: MembershipConfig): number => Math.floor(config.members.length / 2) + 1;

export type AuthorityState =
  | 'follower' // supports the current holder
  | 'candidate' // claimed epoch E+1, waiting for grants
  | 'holder' // has the lease and a live capture: transmits
  | 'holder-awaiting-capture' // has the authority but is not sharing
  | 'holder-suspended' // lost the quorum: keeps the epoch, stops transmitting until acks return
  | 'holder-handing-off' // sent `handoff`: transmits only fragments with captureTs < cutTs
  | 'quorum-lost' // holder gone and no quorum reachable: waits; manual recovery after manualRecoveryAfterMs
  | 'no-holder'; // joining or holder lost, succession in progress

export type ResignReason = 'unload' | 'stop' | 'capture-ended' | 'capture-timeout' | 'freeze';

export interface AuthorityView {
  readonly state: AuthorityState;
  readonly epoch: Epoch;
  readonly holder: PeerId | null;
  /** Legacy deadline; idle hosts no longer have to start a capture. */
  readonly captureDeadline: CommonMs | null;
  readonly streaming?: boolean;
  readonly succession: readonly PeerId[];
  readonly config: MembershipConfig;
  readonly reachableMembers: number;
  readonly quorum: number;
  readonly handoff: { readonly to: PeerId; readonly cutTs: CommonMs | null } | null;
}

export type PeerRole = 'holder' | 'reserve' | 'relay' | 'leaf' | 'unplaced';

export interface PeerCapabilities {
  readonly protocol: number;
  readonly browser: 'chrome' | 'edge' | 'opera' | 'firefox' | 'other';
  readonly canHost: boolean;
  readonly hardwareEncoder: boolean | null;
}

export interface PeerMetrics {
  /** Estimate of sustained upload capacity, not the current offered load. */
  readonly uploadBps: number | null;
  readonly sentBps?: number;
  readonly downloadBps: number | null;
  readonly receivedBps?: number;
  readonly rttMs: Readonly<Record<string, number>>;
  readonly bufferAheadMs: number;
  readonly quality: Quality;
  /** Declared reserve, with or without a capture: ahead of ordinary members in the succession. */
  readonly reserveReady: boolean;
  /** Holds a live capture: takes over without a click, so it goes ahead of reserves that only declared themselves. */
  readonly captureReady?: boolean;
  readonly missedFragments: number;
  readonly repairedChunks: number;
  readonly queueDrops?: number;
  readonly joinedAt: CommonMs;
}

export interface TreeAssignment {
  readonly peer: PeerId;
  readonly parent: PeerId;
  readonly backup: PeerId | null;
  readonly partners: readonly PeerId[];
  readonly depth: number;
}

export interface TreeVersion {
  readonly epoch: Epoch;
  readonly version: number;
  readonly createdAt: CommonMs;
  readonly trees: Readonly<Partial<Record<Quality, readonly TreeAssignment[]>>>;
  readonly succession: readonly PeerId[];
}

export const OVERLAY = {
  uploadShare: 0.8,
  /** Fan-out cap: serializing one fragment to every child must stay well inside the D budget. */
  maxChildren: 4,
  repairPartners: 3,
  haveWindow: 8,
  rebuildMinDepthGain: 1,
} as const;

export type HandoffResult = 'done' | 'declined' | 'timeout' | 'failed' | 'not-holder';

export interface TopologyEvents {
  authority: AuthorityView;
  settings: RoomSettings;
  'become-holder': { readonly epoch: Epoch; readonly needsCapture: boolean; readonly captureDeadline: CommonMs | null; readonly startAt: CommonMs | null };
  'step-down': { readonly epoch: Epoch; readonly reason: 'higher-epoch' | 'handoff-done' | 'resigned' };
  'suspend-transmission': { readonly epoch: Epoch };
  'resume-transmission': { readonly epoch: Epoch };
  'handoff-offer': { readonly epoch: Epoch; readonly from: PeerId; readonly deadline: CommonMs };
  'handoff-cut': { readonly epoch: Epoch; readonly from: PeerId; readonly to: PeerId; readonly cutTs: CommonMs };
  /** Holder only: an eligible member asked for the host and the room allows it. Answer with requestHandoff(from). */
  'takeover-request': { readonly epoch: Epoch; readonly from: PeerId };
  'stream-init': StreamInit;
  /** Call holdUntil(player.appendFragment(meta, bytes)) synchronously to extend the loan. */
  fragment: { readonly meta: FragmentMeta; readonly bytes: LentBytes; readonly holdUntil: (done: Promise<unknown>) => void };
  tree: TreeVersion;
  diagnostic: DiagnosticEntry;
}

export interface TopologyStartParams {
  readonly self: PeerId;
  readonly nickname?: string;
  readonly capabilities: PeerCapabilities;
  readonly founder: boolean;
  readonly settings: RoomSettings | null;
}

export interface TopologyMemberInfo {
  readonly nick: string | null;
  readonly capabilities: PeerCapabilities | null;
  readonly metrics: PeerMetrics | null;
}

export interface TopologyPort extends Emitter<TopologyEvents> {
  start(params: TopologyStartParams): void;
  stop(): void;
  handleControl(from: PeerId, message: SessionMessage | TreeMessage | MediaControlMessage | TransportMessage, attachment: ArrayBuffer | null): void;
  handleMedia(from: PeerId, message: ImmutableBytes): void;
  handlePeerJoin(peer: TransportPeerInfo): void;
  handlePeerLeave(peer: PeerId): void;
  handleRoute(peer: PeerId, verdict: RouteVerdict): void;
  handleDrain(peer: PeerId): void;
  publishStreamInit(init: StreamInit): void;
  publishFragment(fragment: EncodedFragment): void;
  setLocalMetrics(metrics: PeerMetrics): void;
  setCaptureReady(ready: boolean): void;
  /** Declares this member a reserve (first in the succession) with or without a live capture. */
  setReserve(on: boolean): void;
  setPreferredQuality(quality: Quality): void;
  setPlaybackSettings(settings: PlaybackSettings): void;
  memberInfo(peer: PeerId): TopologyMemberInfo;
  revalidateLease(): void;
  requestHandoff(to: PeerId): Promise<HandoffResult>;
  answerHandoff(accept: boolean): void;
  resign(reason: ResignReason, leaving: boolean): void;
  /** Asks the holder for the host. False when the room does not allow it or the request could not be sent. */
  volunteer(): boolean;
  /** Unsafe if the missing members are alive elsewhere. */
  forceTakeover(): void;
  authority(): AuthorityView;
}

/** Default quick reactions. Any single emoji is a valid reaction (see isReactionKind). */
export const REACTIONS = ['❤️', '😂', '🤮', '🔥', '👏', '😮', '💀', '😭'] as const;
/** One emoji (a single grapheme cluster, at most REACTION_LIMITS.maxLength UTF-16 units). */
export type ReactionKind = string;
export const REACTION_LIMITS = {
  maxLength: 32,
  /** Sustained rate one author may send; the burst allowance is twice this. */
  perSecond: 12,
} as const;

export interface ChatItem {
  readonly id: string;
  readonly author: PeerId;
  readonly nick: string;
  readonly seq: number;
  readonly text: string;
  readonly commonTs: CommonMs;
}

export interface ReactionItem {
  readonly id: string;
  readonly author: PeerId;
  readonly seq: number;
  readonly kind: ReactionKind;
  readonly commonTs: CommonMs;
}

export interface SystemItem {
  readonly kind: 'holder-changed' | 'holder-waiting-capture' | 'member-joined' | 'member-left' | 'quorum-lost' | 'stream-restarted';
  readonly commonTs: CommonMs;
  readonly epoch?: Epoch;
  readonly handoff?: boolean;
  readonly subjects: readonly { readonly id: PeerId; readonly nick: string }[];
}

export interface VoiceState {
  readonly enabled: boolean;
  readonly muted: boolean;
  /** The local user silenced the incoming voice of everyone else. */
  readonly deafened: boolean;
  readonly speakers: readonly PeerId[];
  readonly permission: 'granted' | 'denied' | 'prompt';
}

export interface SocialEvents {
  chat: ChatItem;
  reaction: ReactionItem;
  system: SystemItem;
  voice: VoiceState;
}

export interface SocialPort extends Emitter<SocialEvents> {
  start(self: PeerId, nick: string, microphone?: MediaStreamTrack | null): void;
  stop(): void;
  handleControl(from: PeerId, message: SocialMessage): void;
  sendChat(text: string): void;
  sendReaction(kind: ReactionKind): void;
  postSystem(item: SystemItem): void;
  setPlayoutDelay(ms: DurationMs): void;
  resync(): void;
  setVoice(enabled: boolean): Promise<void>;
  setMuted(muted: boolean): void;
  setDeafened(deafened: boolean): void;
  history(): readonly ChatItem[];
  transcript(): readonly (ChatItem | SystemItem)[];
}

export const CONTROL_ACTIONS = {
  session: 'session',
  tree: 'tree',
  media: 'media',
  clock: 'clock',
  social: 'social',
  lobby: 'lobby',
  transport: 'transport',
} as const;

export type SessionMessage =
  | { readonly t: 'hello'; readonly proto: number; readonly nick: string; readonly caps: PeerCapabilities; readonly wantReply?: true }
  | { readonly t: 'bye'; readonly leaving: true }
  | { readonly t: 'hb'; readonly epoch: Epoch; readonly holder: PeerId; readonly seq: number; readonly configVersion: number; readonly treeVersion: number; readonly captureDeadline?: CommonMs | null; readonly streaming?: boolean; readonly playback?: PlaybackSettings & { readonly version: number } }
  | { readonly t: 'hb-ack'; readonly epoch: Epoch; readonly seq: number }
  | { readonly t: 'stale'; readonly epoch: Epoch; readonly holder: PeerId | null }
  | { readonly t: 'claim'; readonly epoch: Epoch; readonly candidate: PeerId; readonly rank: number; readonly reason: 'failover' | 'handoff' | 'capture-timeout'; readonly configVersion: number; readonly nextConfig?: MembershipConfig }
  | { readonly t: 'grant'; readonly epoch: Epoch; readonly candidate: PeerId }
  | { readonly t: 'defer'; readonly epoch: Epoch; readonly candidate: PeerId; readonly supporting: PeerId; readonly supportingEpoch: Epoch }
  | { readonly t: 'reject'; readonly epoch: Epoch; readonly candidate: PeerId; readonly reason: 'stale' | 'granted' | 'not-member' | 'not-eligible'; readonly knownEpoch: Epoch; readonly knownHolder: PeerId | null; readonly grantedEpoch: Epoch; readonly nextConfig?: MembershipConfig }
  | { readonly t: 'authority'; readonly epoch: Epoch; readonly holder: PeerId; readonly grantors: readonly PeerId[]; readonly config: MembershipConfig; readonly settings: RoomSettings; readonly forced: boolean; readonly handoffFrom: PeerId | null; readonly cutTs: CommonMs | null; readonly nextConfig?: MembershipConfig; readonly skipped?: readonly PeerId[]; readonly captureDeadline?: CommonMs | null; readonly streaming?: boolean }
  | { readonly t: 'resign'; readonly epoch: Epoch; readonly holder: PeerId; readonly reason: ResignReason; readonly leaving: boolean; readonly config?: MembershipConfig }
  | { readonly t: 'handoff-offer'; readonly epoch: Epoch; readonly from: PeerId; readonly to: PeerId; readonly deadline: CommonMs }
  | { readonly t: 'handoff-accept'; readonly epoch: Epoch; readonly from: PeerId; readonly to: PeerId; readonly deadline?: CommonMs }
  | { readonly t: 'handoff-decline'; readonly epoch: Epoch; readonly from: PeerId; readonly to: PeerId; readonly reason: 'declined' | 'timeout' | 'no-capture'; readonly deadline?: CommonMs }
  | { readonly t: 'handoff'; readonly epoch: Epoch; readonly from: PeerId; readonly to: PeerId; readonly cutTs: CommonMs; readonly released?: true; readonly skipped?: readonly PeerId[] }
  | { readonly t: 'handoff-abort'; readonly epoch: Epoch; readonly from: PeerId; readonly to: PeerId; readonly cutTs?: CommonMs }
  | { readonly t: 'config'; readonly epoch: Epoch; readonly config: MembershipConfig; readonly phase?: 'prepare' | 'commit' }
  | { readonly t: 'config-ack'; readonly epoch: Epoch; readonly version: number }
  | { readonly t: 'volunteer'; readonly epoch: Epoch }
  | { readonly t: 'state-request' }
  | { readonly t: 'state'; readonly state: SessionState }
  | { readonly t: 'metrics'; readonly epoch: Epoch; readonly seq?: number; readonly metrics: PeerMetrics; readonly parentFailure?: { readonly peer: PeerId; readonly quality: Quality } };

export type TreeMessage =
  | { readonly t: 'tree'; readonly tree: TreeVersion }
  | { readonly t: 'subscribe'; readonly epoch: Epoch; readonly streamId: StreamId; readonly quality: Quality; readonly fromSeq: Seq; readonly treeVersion?: number }
  | { readonly t: 'unsubscribe'; readonly epoch: Epoch; readonly quality: Quality; readonly afterSeq: Seq; readonly streamId?: StreamId; readonly treeVersion?: number }
  | { readonly t: 'frag'; readonly epoch: Epoch; readonly streamId: StreamId; readonly seq: Seq; readonly captureTs: CommonMs; readonly chunks: Readonly<Partial<Record<Quality, number>>> }
  | { readonly t: 'link-tick'; readonly epoch: Epoch; readonly streamId?: StreamId; readonly quality?: Quality; readonly fromSeq?: Seq; readonly treeVersion?: number }
  | { readonly t: 'have'; readonly epoch: Epoch; readonly streamId: StreamId; readonly quality: Quality; readonly baseSeq: Seq; readonly completeMask: number; readonly partialSeq: Seq | null; readonly partialChunks: readonly number[] }
  | { readonly t: 'repair'; readonly epoch: Epoch; readonly streamId: StreamId; readonly quality: Quality; readonly seq: Seq; readonly chunks: readonly number[] }
  | { readonly t: 'repair-nack'; readonly epoch: Epoch; readonly streamId: StreamId; readonly quality: Quality; readonly seq: Seq; readonly chunks: readonly number[] };

export const CAPACITY_PROBE_BYTES = 128 * 1024;
export type MediaControlMessage =
  | { readonly t: 'stream-init'; readonly epoch: Epoch; readonly streamId: StreamId; readonly quality: Quality; readonly mime: string; readonly width: number; readonly height: number; readonly mediaZeroCaptureTs: CommonMs; readonly fragmentDurationMs: number }
  | { readonly t: 'init-request'; readonly epoch: Epoch; readonly quality: Quality };

export type CapacityMessage =
  | { readonly t: 'capacity-probe'; readonly epoch: Epoch; readonly seq: number }
  | { readonly t: 'capacity-ack'; readonly epoch: Epoch; readonly seq: number };

export type ClockMessage =
  | { readonly t: 'ping'; readonly t1: number }
  | { readonly t: 'pong'; readonly t1: number; readonly t2: number; readonly t3: number };

export type SocialMessage =
  | { readonly t: 'chat'; readonly item: ChatItem }
  | { readonly t: 'reaction'; readonly item: ReactionItem }
  | { readonly t: 'social-sync-request'; readonly known?: readonly string[]; readonly latest?: Readonly<Record<string, number>> }
  | { readonly t: 'social-sync'; readonly chat: readonly ChatItem[]; readonly reactions?: readonly ReactionItem[]; readonly system?: readonly SystemItem[] }
  | { readonly t: 'voice-state'; readonly enabled: boolean; readonly muted: boolean };

export type LobbyMessage =
  | { readonly t: 'announce'; readonly room: LobbyAnnouncement }
  | { readonly t: 'lobby-ping'; readonly t1: number }
  | { readonly t: 'lobby-pong'; readonly t1: number };

export type TransportMessage =
  | { readonly t: 'media-ready' }
  | { readonly t: 'ice-restart' }
  | {
      readonly t: 'route-proof'; readonly generation: number; readonly seen: number; readonly verified: boolean;
      readonly challenge: string; readonly ack: string | null;
    }
  | { readonly t: 'vpn-candidates'; readonly mid: string; readonly ufrag: string; readonly lines: readonly string[] };

export type ControlMessage = SessionMessage | TreeMessage | MediaControlMessage | CapacityMessage | ClockMessage | SocialMessage | LobbyMessage | TransportMessage;
export type ControlType = ControlMessage['t'];
export type ControlMessageOf<T extends ControlType> = Extract<ControlMessage, { readonly t: T }>;

/** Receivers drop a type that arrives on the wrong action. */
export const CONTROL_CATEGORY: Readonly<Record<ControlType, keyof typeof CONTROL_ACTIONS>> = {
  hello: 'session', bye: 'session', hb: 'session', 'hb-ack': 'session', stale: 'session', claim: 'session',
  grant: 'session', defer: 'session', reject: 'session', authority: 'session', resign: 'session',
  'handoff-offer': 'session', 'handoff-accept': 'session', 'handoff-decline': 'session', handoff: 'session',
  'handoff-abort': 'session', config: 'session', 'config-ack': 'session', volunteer: 'session',
  'state-request': 'session', state: 'session', metrics: 'session',
  tree: 'tree', subscribe: 'tree', unsubscribe: 'tree', frag: 'tree', 'link-tick': 'tree', have: 'tree',
  repair: 'tree', 'repair-nack': 'tree',
  'stream-init': 'media', 'init-request': 'media', 'capacity-probe': 'media', 'capacity-ack': 'media',
  ping: 'clock', pong: 'clock',
  chat: 'social', reaction: 'social', 'social-sync-request': 'social', 'social-sync': 'social', 'voice-state': 'social',
  announce: 'lobby', 'lobby-ping': 'lobby', 'lobby-pong': 'lobby',
  'media-ready': 'transport', 'ice-restart': 'transport', 'route-proof': 'transport', 'vpn-candidates': 'transport',
};

export interface SessionState {
  readonly v: 1;
  readonly epoch: Epoch;
  readonly holder: PeerId | null;
  readonly config: MembershipConfig;
  readonly settings: RoomSettings;
  readonly playbackVersion?: number;
  readonly tree: TreeVersion | null;
  readonly streams: Readonly<Partial<Record<Quality, { readonly streamId: StreamId; readonly lastSeq: Seq }>>>;
  readonly nicknames: Readonly<Record<string, string>>;
  readonly authority?: ControlMessageOf<'authority'>;
  readonly nextConfig?: MembershipConfig;
  readonly captureDeadline?: CommonMs | null;
  readonly streaming?: boolean;
}

export type DiagnosticSeverity = 'info' | 'warning' | 'blocking';
export type DiagnosticArea = 'vpn' | 'signaling' | 'room' | 'capture' | 'encoder' | 'player' | 'clock' | 'authority' | 'tree';

export interface DiagnosticSpec {
  readonly severity: DiagnosticSeverity;
  readonly area: DiagnosticArea;
  readonly help: string;
}

export const DIAGNOSTICS = {
  'mic-permission-needed': { severity: 'blocking', area: 'vpn', help: 'microfone' },
  'mic-permission-denied': { severity: 'blocking', area: 'vpn', help: 'microfone' },
  'no-vpn-candidates': { severity: 'blocking', area: 'vpn', help: 'sem-vpn' },
  'route-pending': { severity: 'info', area: 'vpn', help: 'rota' },
  'route-blocked': { severity: 'warning', area: 'vpn', help: 'rota-fora-da-vpn' },
  'route-unverifiable': { severity: 'warning', area: 'vpn', help: 'rota-nao-verificavel' },
  'route-changed': { severity: 'warning', area: 'vpn', help: 'rota' },
  'voice-route-blocked': { severity: 'warning', area: 'vpn', help: 'rota' },
  'vpn-rtt-high': { severity: 'warning', area: 'vpn', help: 'radmin-relay' },
  'signaling-unreachable': { severity: 'warning', area: 'signaling', help: 'servidores-de-encontro' },
  'signaling-failed': { severity: 'warning', area: 'signaling', help: 'servidores-de-encontro' },
  'signaling-manual-recovery': { severity: 'warning', area: 'signaling', help: 'servidores-de-encontro' },
  'peer-connection-error': { severity: 'warning', area: 'vpn', help: 'rota' },
  'peer-authentication-failed': { severity: 'warning', area: 'room', help: 'sala-nao-encontrada' },
  'room-open-failed': { severity: 'blocking', area: 'room', help: 'sala-nao-encontrada' },
  'join-timeout': { severity: 'blocking', area: 'room', help: 'sala-nao-encontrada' },
  'room-full': { severity: 'blocking', area: 'room', help: 'sala-cheia' },
  'protocol-mismatch': { severity: 'blocking', area: 'room', help: 'atualizar-pagina' },
  'browser-cannot-host': { severity: 'info', area: 'capture', help: 'navegadores' },
  'capture-denied': { severity: 'warning', area: 'capture', help: 'compartilhar-aba' },
  'capture-cancelled': { severity: 'info', area: 'capture', help: 'compartilhar-aba' },
  'capture-no-audio': { severity: 'blocking', area: 'capture', help: 'audio-da-aba' },
  'capture-ended': { severity: 'warning', area: 'capture', help: 'compartilhar-aba' },
  'encoder-software-only': { severity: 'warning', area: 'encoder', help: 'aceleracao-de-hardware' },
  'encoder-error': { severity: 'blocking', area: 'encoder', help: 'codificador' },
  'encoder-quality-lowered': { severity: 'warning', area: 'encoder', help: 'codificador' },
  'codec-unsupported': { severity: 'blocking', area: 'player', help: 'codec' },
  'mse-unsupported': { severity: 'blocking', area: 'player', help: 'navegadores' },
  'player-gap': { severity: 'info', area: 'player', help: 'travadas' },
  'player-stall': { severity: 'warning', area: 'player', help: 'travadas' },
  'player-quota': { severity: 'info', area: 'player', help: 'travadas' },
  'media-backpressure-drop': { severity: 'info', area: 'tree', help: 'conexao-lenta' },
  'media-message-too-large': { severity: 'warning', area: 'tree', help: 'navegadores' },
  'control-message-too-large': { severity: 'warning', area: 'room', help: 'navegadores' },
  'clock-unsynced': { severity: 'warning', area: 'clock', help: 'sincronia' },
  'clock-worker-offset': { severity: 'info', area: 'clock', help: 'sincronia' },
  'holder-lost': { severity: 'info', area: 'authority', help: 'troca-de-host' },
  'authority-suspended': { severity: 'warning', area: 'authority', help: 'rede-dividida' },
  'quorum-lost': { severity: 'blocking', area: 'authority', help: 'rede-dividida' },
  'manual-recovery-available': { severity: 'blocking', area: 'authority', help: 'retomar-sala' },
  'no-capable-host': { severity: 'blocking', area: 'authority', help: 'navegadores' },
  'capture-deadline-expired': { severity: 'info', area: 'authority', help: 'troca-de-host' },
  'handoff-failed': { severity: 'warning', area: 'authority', help: 'troca-de-host' },
  'member-evicted': { severity: 'info', area: 'authority', help: 'troca-de-host' },
  'parent-switched': { severity: 'info', area: 'tree', help: 'travadas' },
} as const satisfies Record<string, DiagnosticSpec>;

export type DiagnosticCode = keyof typeof DIAGNOSTICS;

export interface DiagnosticEntry {
  readonly code: DiagnosticCode;
  readonly at: LocalMs;
  readonly peer: PeerId | null;
  readonly detail: string | null;
}

export type SessionPhase =
  | 'idle'
  | 'preparing' // microphone permission, key derivation
  | 'joining' // signaling and route verification (joinTimeoutMs)
  | 'in-room'
  | 'leaving'
  | 'closed'
  | 'failed';

export type StreamStatus = 'no-stream' | 'starting' | 'live' | 'switching' | 'suspended';
export type ReserveState = 'off' | 'requesting' | 'ready' | 'promoted';
export type TakeHostResult = 'done' | 'unavailable' | 'timeout';

export interface MemberView {
  readonly id: PeerId;
  readonly nick: string;
  readonly role: PeerRole;
  readonly isSelf: boolean;
  readonly isHolder: boolean;
  readonly reserveReady: boolean;
  readonly canHost: boolean;
  readonly successionRank: number | null;
  readonly quality: Quality | null;
  readonly depth: number | null;
  readonly route: RouteVerdict | null;
  readonly rttMs: number | null;
}

export interface PlaybackView {
  readonly status: StreamStatus;
  readonly health: PlaybackHealth;
  readonly quality: Quality | null;
  readonly qualities?: readonly Quality[];
  readonly preference: QualityPreference;
  readonly playoutDelayMs: number;
  readonly clockErrorBoundMs: number | null;
}

export interface RoomSnapshot {
  readonly phase: SessionPhase;
  readonly room: {
    readonly name: string;
    readonly code: RoomCode;
    readonly hasPassword: boolean;
    readonly listed: boolean;
    readonly inviteLink: string;
    readonly allowTakeover: boolean;
  } | null;
  readonly self: {
    readonly id: PeerId | null;
    readonly nick: string;
    readonly capabilities: PeerCapabilities;
    readonly reserve: ReserveState;
    /** A capture is live on this page (transmitting as holder, or kept ready as a reserve). */
    readonly captureLive: boolean;
    readonly captureHasAudio?: boolean;
    readonly captureSystemAudio?: boolean;
    readonly captureWindowAudio?: boolean;
  };
  readonly authority: AuthorityView | null;
  readonly members: readonly MemberView[];
  readonly playback: PlaybackView;
  readonly captureRequest?: RoomEvents['capture-request'] | null;
  /** Last voice state. A view that mounts after the room opened missed the events that led to it. */
  readonly voice?: VoiceState | null;
  readonly diagnostics: readonly DiagnosticEntry[];
}

export interface BannerEvent {
  readonly kind: 'holder-changed' | 'holder-waiting-capture' | 'stream-restarted' | 'quorum-lost';
  readonly previous: { readonly id: PeerId; readonly nick: string } | null;
  readonly next: { readonly id: PeerId; readonly nick: string } | null;
  readonly at: CommonMs;
  readonly handoff?: boolean;
}

export interface RoomEvents {
  snapshot: RoomSnapshot;
  banner: BannerEvent;
  chat: ChatItem;
  reaction: ReactionItem;
  system: SystemItem;
  voice: VoiceState;
  'capture-request': { readonly reason: 'elected' | 'handoff-offer' | 'capture-ended'; readonly deadline: CommonMs | null; readonly from: PeerId | null };
  diagnostic: DiagnosticEntry;
  closed: { readonly reason: 'left' | 'failed' | 'kicked'; readonly diagnostic: DiagnosticCode | null };
}

export interface RoomHandle extends Emitter<RoomEvents> {
  snapshot(): RoomSnapshot;
  attachVideo(video: HTMLVideoElement): void;
  /** Must be called inside a click. */
  shareTab(options?: ShareOptions): Promise<void>;
  /** Joins the front of the succession. No capture is needed. */
  becomeReserve(): Promise<void>;
  /** Optional: a reserve keeps a capture ready to take over without a click. Must be called inside a click. */
  armReserve(options?: ShareOptions): Promise<void>;
  stopReserve(): void;
  /** Asks the holder for the host when the room allows it. */
  takeHost(): Promise<TakeHostResult>;
  /** Holder only. */
  setAllowTakeover(allow: boolean): void;
  passHostTo(peer: PeerId): Promise<HandoffResult>;
  acceptHost?(): void;
  declineHost(): void;
  stopStreaming(): Promise<void>;
  setQualityPreference(preference: QualityPreference): void;
  setPlayoutDelay(ms: number): void;
  sendChat(text: string): void;
  sendReaction(kind: ReactionKind): void;
  setVoice(enabled: boolean): Promise<void>;
  setMuted(muted: boolean): void;
  setDeafened(deafened: boolean): void;
  transcript?(): ReturnType<SocialPort['transcript']>;
  forceTakeover(): Promise<void>;
  leave(): Promise<void>;
}

export interface SessionUiHooks {
  requestMicrophone(signal?: AbortSignal): Promise<MediaStreamTrack | null>;
}

/** Worker files type-check with the DOM lib, which has no DedicatedWorkerGlobalScope. */
export interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  close(): void;
}

export interface TimerPort {
  now(): LocalMs;
  setTimeout(fn: () => void, ms: DurationMs): number;
  clearTimeout(handle: number): void;
  every(ms: DurationMs, fn: () => void): Unsubscribe;
}

export interface DiscoveryModule {
  createDiscovery(deps?: { readonly timers: TimerPort }): DiscoveryPort;
}
export interface TransportModule {
  createTransport(options: RoomOptions): TransportPort;
  createTransport(deps: { readonly timers: TimerPort; readonly microphone: MediaStreamTrack | null }): TransportPort;
}
export interface HostMediaModule {
  createCapture(): CapturePort;
  createEncoder(deps: { readonly timers: TimerPort }): EncoderPort;
}
export interface ClockModule {
  createClock(deps: { readonly timers: TimerPort; readonly send: (to: PeerId, message: ClockMessage) => void }): ClockPort;
}
export interface PlayerModule {
  createPlayer(deps: { readonly timers: TimerPort; readonly clock: ClockPort }): PlayerPort;
}
export interface TopologyModule {
  createTopology(deps: { readonly timers: TimerPort; readonly transport: TransportPort; readonly clock: ClockPort }): TopologyPort;
  createTopology(transport: TransportPort, clock: ClockPort): TopologyPort;
}
export interface SocialModule {
  createSocial(transport: TransportPort, clock: ClockPort): SocialPort;
  createSocial(deps: { readonly timers: TimerPort; readonly transport: TransportPort; readonly clock: ClockPort }): SocialPort;
}
export interface SessionModule {
  openRoom(options: RoomOptions, ui?: SessionUiHooks, signal?: AbortSignal): Promise<RoomHandle>;
  hostRoom(options: RoomOptions, ui: SessionUiHooks): Promise<RoomHandle>;
  joinRoom(invite: Invite, nickname: string, ui: SessionUiHooks): Promise<RoomHandle>;
}

