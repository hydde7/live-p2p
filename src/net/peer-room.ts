// Only transport signaling can pass before both peers verify the selected ICE pair.
import { CAPACITY_PROBE_BYTES, CONTROL_ACTIONS, CONTROL_CATEGORY, PROTOCOL_VERSION, ROOM_LIMITS, SESSION_TIMING, TRYSTERO, APP_ID, asPeerId } from '../contracts';
import type {
  CandidateFilterReport,
  ControlMessage,
  ControlMessageOf,
  DiagnosticCode,
  DiagnosticEntry,
  DurationMs,
  Emitter,
  PeerId,
  RouteVerdict,
  TimerPort,
} from '../contracts';
import { createEmitter } from './emitter';
import { createRouteGuard, PENDING_VERDICT } from './route-guard';
import type { RouteGuard } from './route-guard';
import { bundledIceDescription, createFilteredPeerConnection, localDtlsRole, vpnCandidateLines, VPN_KINDS } from './vpn';
import type { AddressKind, FilterDirection, FilterOutcome } from './vpn';

export type ControlCategory = keyof typeof CONTROL_ACTIONS;

export const MAX_ATTACHMENT_BYTES = 256 * 1024;
const MAX_CONTROL_BYTES = 2 * (ROOM_LIMITS.controlMessageMax + MAX_ATTACHMENT_BYTES);
const MAX_PENDING_SENDS = 32;
const SIGNALING_SEND_RESERVE = 4;
const CONTROL_DEADLINE_MS = SESSION_TIMING.routeVerifyTimeoutMs;
// Trystero 0.27.0 action-wire.mjs and data-limits.mjs. Larger transfers split at 16 or 64 KiB.
const ACTION_INLINE_HEADER_BYTES = 36;
const ACTION_OFFER_HEADER_BYTES = 48;
const ACTION_CHUNK_HEADER_BYTES = 14;
const ACTION_FRAME_BYTES = 16 * 1024;
const ACTION_BULK_FRAME_BYTES = 64 * 1024;
const RELAY_OUTAGE_MS: DurationMs = 8000;
const RELAY_CHECK_MS: DurationMs = 2000;
const RADMIN_HIGH_RTT_MS = 150;
const PROOF_LEASE_MS = SESSION_TIMING.routeVerifyTimeoutMs;
const DIAGNOSTIC_REPEAT_MS: DurationMs = 5000;
const MAX_LATE_CANDIDATE_MESSAGES = 8;
const MAX_LATE_CANDIDATE_LINES = 32;
const INITIAL_ICE_RETRY_MS = 250;

export interface ActionContextLike {
  readonly peerId: string;
  readonly metadata?: unknown;
}
export interface ActionLike {
  send(data: unknown, options?: { readonly target?: string; readonly metadata?: unknown; readonly signal?: AbortSignal }): Promise<void>;
  onMessage(handler: (data: unknown, context: ActionContextLike) => void): () => void;
  onReceive(handler: (context: { readonly peerId: string; readonly byteLength: number }) => boolean): () => void;
}
export interface RoomLike {
  readonly ready: Promise<void>;
  makeAction(namespace: string): ActionLike;
  getSelf(): Promise<{ readonly peerId: string }>;
  getPeers(): Readonly<Record<string, { readonly connection: RTCPeerConnection | null }>>;
  onPeerJoin(handler: (context: { readonly peerId: string }) => void): () => void;
  onPeerLeave(handler: (context: { readonly peerId: string }) => void): () => void;
  onError(handler: (error: { readonly code: string; readonly peerId?: string; readonly message?: string }) => void): () => void;
  leave(): Promise<void>;
}

export interface PeerRoomConfig {
  readonly appId: string;
  readonly identity: 'none';
  readonly password: string;
  readonly passive: boolean;
  readonly maxUsers: number;
  readonly maxReceiveBytes: number;
  readonly rtcConfig: RTCConfiguration;
  readonly rtcPolyfill: typeof RTCPeerConnection;
  readonly relayConfig: { readonly urls: string[]; readonly warnOnRelayFailure: boolean };
}

export interface PeerRoomEnvironment {
  readonly joinRoom: (config: PeerRoomConfig, roomId: string) => RoomLike;
  readonly relaySockets: () => Readonly<Record<string, { readonly readyState: number }>>;
  readonly PeerConnection: typeof RTCPeerConnection;
  readonly relayUrls?: readonly string[] | null;
  readonly localKinds?: () => readonly AddressKind[];
  readonly remoteKinds?: () => readonly AddressKind[];
  readonly guardPollMs?: DurationMs;
}

export interface LinkPeer {
  readonly id: PeerId;
  readonly pc: RTCPeerConnection;
  readonly guard: RouteGuard;
  readonly verdict: RouteVerdict;
  readonly everVerified: boolean;
  allowed(): boolean;
  readonly keptLocal: number;
  readonly keptRemote: number;
  readonly rejectedMessages: number;
}

export interface PeerRoomEvents {
  'peer-join': LinkPeer;
  'peer-leave': { readonly id: PeerId; readonly peer: LinkPeer };
  route: { readonly peer: LinkPeer; readonly verdict: RouteVerdict; readonly previous: RouteVerdict; readonly trigger: string };
  authorization: { readonly peer: LinkPeer; readonly allowed: boolean };
  unverified: { readonly peer: LinkPeer };
  control: { readonly from: PeerId; readonly category: ControlCategory; readonly message: ControlMessage; readonly attachment: ArrayBuffer | null };
  'media-ready': { readonly from: PeerId };
  'ice-restart': { readonly from: PeerId };
  filter: CandidateFilterReport;
  diagnostic: DiagnosticEntry;
  'signaling-restored': undefined;
}

export interface PeerRoom extends Emitter<PeerRoomEvents> {
  readonly ready: Promise<void>;
  readonly selfId: PeerId;
  peers(): readonly LinkPeer[];
  peer(id: PeerId): LinkPeer | undefined;
  send(category: ControlCategory, to: PeerId | readonly PeerId[] | 'all', message: ControlMessage, attachment?: ArrayBuffer | null): number;
  sendMediaReady(to: PeerId): boolean;
  requestIceRestart(to: PeerId): boolean;
  relays(): { readonly open: number; readonly total: number };
  filterReport(): CandidateFilterReport;
  diagnose(code: DiagnosticCode, peer: PeerId | null, detail: string | null): void;
  leave(): Promise<void>;
}

export interface PeerRoomOptions {
  readonly timers: TimerPort;
  readonly env: PeerRoomEnvironment;
  readonly roomId: string;
  readonly password: string;
  readonly passive: boolean;
  readonly maxUsers: number;
  readonly categories: readonly ControlCategory[];
  readonly reserveAudio?: boolean;
}

interface PeerRecord {
  id: PeerId;
  pc: RTCPeerConnection;
  guard: RouteGuard | null;
  verdict: RouteVerdict;
  everVerified: boolean;
  rejectedMessages: number;
  authorized: boolean;
  proofGeneration: number;
  remoteProof: ControlMessageOf<'route-proof'> | null;
  challenge: { readonly id: string; readonly issuedAt: number } | null;
  proofExpiresAt: number;
  proofLeaseTimer: number | null;
  highRtt: boolean;
  lastProof: string;
  readyPending: boolean;
  sends: Map<AbortController, { readonly timer: number; readonly bytes: number; readonly signaling: boolean }>;
  sendBytes: number;
  verifyTimer: number | null;
  initialIceRetry: number | null;
  triedInitialIce: boolean;
  lateSent: string;
  lateSentAt: number;
  lateUfrag: string;
  lateReceived: number;
  cleanup: (() => void)[];
}

interface ConnectionFilter {
  readonly local: Set<string>;
  readonly remote: Set<string>;
  readonly droppedLocal: Set<string>;
}

const encoder = new TextEncoder();
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value);

function validAttachment(type: string, attachment: ArrayBuffer | null): boolean {
  if (type === 'stream-init') return attachment !== null && attachment.byteLength > 0 && attachment.byteLength <= MAX_ATTACHMENT_BYTES;
  if (type === 'capacity-probe') return attachment?.byteLength === CAPACITY_PROBE_BYTES;
  return attachment === null;
}

export function parseControlEnvelope(
  category: ControlCategory,
  data: unknown,
  metadata: unknown,
): { readonly message: ControlMessage; readonly attachment: ArrayBuffer | null } | null {
  let message: unknown = data;
  let attachment: ArrayBuffer | null = null;
  if (data instanceof ArrayBuffer) {
    if (data.byteLength > MAX_ATTACHMENT_BYTES) return null;
    attachment = data;
    message = metadata;
  } else if (ArrayBuffer.isView(data)) {
    if (data.byteLength > MAX_ATTACHMENT_BYTES) return null;
    attachment = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer;
    message = metadata;
  }
  if (!isPlainObject(message)) return null;
  const type = message['t'];
  if (typeof type !== 'string' || !Object.hasOwn(CONTROL_CATEGORY, type)) return null;
  if (CONTROL_CATEGORY[type as ControlMessage['t']] !== category) return null;
  if (!validAttachment(type, attachment)) return null;
  const control = message as unknown as ControlMessage;
  if (serializedBytes(control) > ROOM_LIMITS.controlMessageMax) return null;
  return { message: control, attachment };
}

const serializedBytes = (message: ControlMessage): number => {
  const json = JSON.stringify(message);
  return encoder.encode(json).byteLength;
};

function largestActionFrameBytes(payloadBytes: number, metadataBytes: number, sctpMax: number | undefined): number {
  const inlineBytes = ACTION_INLINE_HEADER_BYTES + metadataBytes + payloadBytes;
  if (inlineBytes <= ACTION_FRAME_BYTES) return inlineBytes;
  const bulkLimit = sctpMax !== undefined && Number.isFinite(sctpMax) && sctpMax >= ACTION_BULK_FRAME_BYTES
    ? ACTION_BULK_FRAME_BYTES : ACTION_FRAME_BYTES;
  return Math.max(ACTION_OFFER_HEADER_BYTES + metadataBytes, Math.min(bulkLimit, ACTION_CHUNK_HEADER_BYTES + payloadBytes));
}

const validLateCandidates = (message: Record<string, unknown>): { mid: string; ufrag: string; lines: string[] } | null => {
  const { mid, ufrag, lines } = message as { mid?: unknown; ufrag?: unknown; lines?: unknown };
  if (typeof mid !== 'string' || mid.length > 32 || typeof ufrag !== 'string' || ufrag.length > 256) return null;
  if (!Array.isArray(lines) || lines.length > MAX_LATE_CANDIDATE_LINES) return null;
  const valid = lines.filter((line): line is string => typeof line === 'string' && line.length <= 512);
  return { mid, ufrag, lines: valid };
};

/** Wire the handlers before awaiting `ready` so no event is missed. */
export function createPeerRoom(options: PeerRoomOptions): PeerRoom {
  const { timers, env } = options;
  if (!options.password) throw new TypeError('A room password is required (never empty).');
  if (!options.roomId) throw new TypeError('A roomId is required.');
  const events = createEmitter<PeerRoomEvents>();
  const localKinds = env.localKinds ?? ((): readonly AddressKind[] => VPN_KINDS);
  const remoteKinds = env.remoteKinds ?? ((): readonly AddressKind[] => VPN_KINDS);
  const filters = new WeakMap<RTCPeerConnection, ConnectionFilter>();
  const keptLocalAll = new Set<string>();
  const droppedLocalAll = new Set<string>();
  const peers = new Map<PeerId, PeerRecord>();
  const lastDiagnostic = new Map<string, number>();
  let left = false;
  let leaving: Promise<void> | null = null;
  let filterTimer: number | null = null;
  let relayDownSince: number | null = null;
  let relayReported = false;
  const disposers: (() => void)[] = [];

  const diagnose = (code: DiagnosticCode, peer: PeerId | null, detail: string | null): void => {
    if (left) return;
    const key = `${code}|${peer ?? ''}`;
      const now = timers.now();
    const last = lastDiagnostic.get(key);
    const routeTransition = code === 'route-changed' || code === 'voice-route-blocked';
    if (!routeTransition && last !== undefined && now - last < DIAGNOSTIC_REPEAT_MS) return;
    if (lastDiagnostic.size >= 512) {
      const oldest = lastDiagnostic.keys().next().value;
      if (oldest !== undefined) lastDiagnostic.delete(oldest);
    }
    lastDiagnostic.set(key, now);
    events.emit('diagnostic', { code, at: timers.now(), peer, detail });
  };

  const filterOf = (pc: RTCPeerConnection): ConnectionFilter => {
    let filter = filters.get(pc);
    if (!filter) filters.set(pc, (filter = { local: new Set(), remote: new Set(), droppedLocal: new Set() }));
    return filter;
  };

  const report = (): CandidateFilterReport => ({ keptLocal: keptLocalAll.size, droppedLocal: droppedLocalAll.size });
  const onFiltered = (pc: RTCPeerConnection, direction: FilterDirection, outcome: FilterOutcome): void => {
    if (left) return;
    const filter = filterOf(pc);
    const local = direction === 'local' || direction === 'local-trickle';
    const before = keptLocalAll.size + droppedLocalAll.size;
    for (const key of outcome.kept) {
      (local ? filter.local : filter.remote).add(key);
      if (local) keptLocalAll.add(key);
    }
    if (local) for (const key of outcome.droppedKeys) {
      filter.droppedLocal.add(key);
      droppedLocalAll.add(key);
    }
    if (keptLocalAll.size + droppedLocalAll.size !== before && filterTimer === null) {
      filterTimer = timers.setTimeout(() => {
        filterTimer = null;
        events.emit('filter', report());
      }, 0);
    }
  };

  const Filtered = createFilteredPeerConnection(env.PeerConnection, { localKinds, remoteKinds, onFiltered, reserveAudio: options.reserveAudio ?? false });
  const relayUrls = [...(env.relayUrls ?? TRYSTERO.relayUrls)];
  const config: PeerRoomConfig = {
    appId: APP_ID,
    identity: TRYSTERO.identity,
    password: options.password,
    passive: options.passive,
    maxUsers: options.maxUsers,
    maxReceiveBytes: MAX_CONTROL_BYTES,
    rtcConfig: { iceServers: [], bundlePolicy: 'max-bundle' },
    rtcPolyfill: Filtered,
    relayConfig: { urls: relayUrls, warnOnRelayFailure: false },
  };
  const room = env.joinRoom(config, options.roomId);

  const view = (record: PeerRecord): LinkPeer => {
    const filter = filterOf(record.pc);
    const guard = record.guard;
    if (!guard) throw new Error('peer without guard');
    return {
      id: record.id,
      pc: record.pc,
      guard,
      verdict: record.verdict,
      everVerified: record.everVerified,
      allowed: () => isAuthorized(record),
      keptLocal: filter.local.size,
      keptRemote: filter.remote.size,
      rejectedMessages: record.rejectedMessages,
    };
  };

  const actions = new Map<ControlCategory, ActionLike>();
  const categories = new Set<ControlCategory>([...options.categories, 'transport']);
  const isAuthorized = (record: PeerRecord): boolean => {
    if (!record.authorized || record.guard?.allowed !== true) return false;
    if (timers.now() >= record.proofExpiresAt) updateAuthorization(record);
    return record.authorized;
  };
  const sendRaw = (category: ControlCategory, targets: readonly PeerId[], message: ControlMessage, attachment: ArrayBuffer | null): number => {
    const action = actions.get(category);
    if (!action || targets.length === 0 || left) return 0;
    const controlBytes = serializedBytes(message);
    if (controlBytes > ROOM_LIMITS.controlMessageMax) return 0;
    if (!validAttachment(message.t, attachment)) return 0;
    const payloadBytes = attachment?.byteLength ?? controlBytes;
    const metadataBytes = attachment ? controlBytes : 0;
    const bytes = payloadBytes + metadataBytes;
    const signaling = message.t === 'vpn-candidates' || message.t === 'route-proof' || message.t === 'ice-restart';
    let accepted = 0;
    for (const target of new Set(targets)) {
      const record = peers.get(target);
      if (!record || record.sends.size >= MAX_PENDING_SENDS + (signaling ? SIGNALING_SEND_RESERVE : 0)) continue;
      if (!signaling && (record.sendBytes + bytes > MAX_CONTROL_BYTES || !isAuthorized(record))) continue;
      const maxMessageSize = record.pc.sctp?.maxMessageSize;
      if (metadataBytes > ACTION_FRAME_BYTES - ACTION_OFFER_HEADER_BYTES) {
        diagnose('control-message-too-large', target, 'Trystero action metadata exceeds the offer frame');
        continue;
      }
      const frameBytes = largestActionFrameBytes(payloadBytes, metadataBytes, maxMessageSize);
      if (maxMessageSize && frameBytes > maxMessageSize) {
        diagnose('control-message-too-large', target, `${frameBytes} > ${maxMessageSize}`);
        continue;
      }
      const controller = new AbortController();
      const timer = timers.setTimeout(() => controller.abort(), CONTROL_DEADLINE_MS);
      record.sends.set(controller, { timer, bytes, signaling });
      record.sendBytes += bytes;
      const options = { target, signal: controller.signal };
      const sending = attachment ? action.send(attachment, { ...options, metadata: message }) : action.send(message, options);
      void sending.catch(() => undefined).finally(() => {
        if (!record.sends.delete(controller)) return;
        timers.clearTimeout(timer);
        record.sendBytes -= bytes;
      });
      accepted += 1;
    }
    return accepted;
  };

  const clearPendingSends = (record: PeerRecord, keepSignaling = false): void => {
    for (const [controller, { timer, bytes, signaling }] of record.sends) {
      if (keepSignaling && signaling) continue;
      controller.abort();
      timers.clearTimeout(timer);
      record.sends.delete(controller);
      record.sendBytes -= bytes;
    }
  };

  const sendProof = (record: PeerRecord, renew = false): void => {
    const verified = record.guard?.allowed === true;
    if (peers.get(record.id) !== record) return;
    const generation = record.proofGeneration;
    const seen = record.remoteProof?.generation ?? 0;
    const ack = record.remoteProof?.challenge ?? null;
    if (renew || !record.challenge) record.challenge = { id: crypto.randomUUID(), issuedAt: timers.now() };
    const challenge = record.challenge.id;
    const key = `${generation}|${seen}|${verified}|${challenge}|${ack}`;
    if (key === record.lastProof) return;
    if (sendRaw('transport', [record.id], { t: 'route-proof', generation, seen, verified, challenge, ack }, null)) record.lastProof = key;
  };

  const updateAuthorization = (record: PeerRecord): void => {
    const allowed = record.guard?.allowed === true && record.remoteProof?.verified === true &&
      record.remoteProof.seen === record.proofGeneration && timers.now() < record.proofExpiresAt;
    if (peers.get(record.id) !== record) return;
    if (record.authorized === allowed) return;
    record.authorized = allowed;
    if (allowed) {
      record.everVerified = true;
      if (record.verifyTimer !== null) timers.clearTimeout(record.verifyTimer);
      record.verifyTimer = null;
    } else {
      clearPendingSends(record, true);
      startVerifyTimer(record);
    }
    sendProof(record);
    if (record.authorized !== allowed) return;
    events.emit('authorization', { peer: view(record), allowed });
    if (record.readyPending && isAuthorized(record)) {
      record.readyPending = false;
      events.emit('media-ready', { from: record.id });
    }
  };

  const clearProofLease = (record: PeerRecord): void => {
    if (record.proofLeaseTimer !== null) timers.clearTimeout(record.proofLeaseTimer);
    record.proofLeaseTimer = null;
    record.proofExpiresAt = 0;
  };

  const applyProof = (record: PeerRecord, proof: ControlMessageOf<'route-proof'>): void => {
    const { generation, seen, verified, challenge, ack } = proof;
    if (!Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(seen) || seen < 0 || seen > record.proofGeneration || typeof verified !== 'boolean') return;
    if (typeof challenge !== 'string' || challenge.length !== 36 || (ack !== null && (typeof ack !== 'string' || ack.length !== 36))) return;
    const previous = record.remoteProof;
    if (previous && (generation < previous.generation || seen < previous.seen || (generation === previous.generation && verified !== previous.verified))) return;
    if (generation !== previous?.generation) clearProofLease(record);
    record.remoteProof = proof;
    const outstanding = record.challenge;
    if (verified && seen === record.proofGeneration && outstanding?.id === ack) {
      // The deadline starts when this side issues the challenge. An old echo cannot extend it.
      const expiresAt = outstanding.issuedAt + PROOF_LEASE_MS;
      const remaining = expiresAt - timers.now();
      if (remaining > 0 && expiresAt > record.proofExpiresAt) {
        clearProofLease(record);
        record.proofExpiresAt = expiresAt;
        record.proofLeaseTimer = timers.setTimeout(() => {
          record.proofLeaseTimer = null;
          updateAuthorization(record);
        }, Math.ceil(remaining));
      }
    }
    updateAuthorization(record);
    sendProof(record);
  };

  const sendLateCandidates = (record: PeerRecord): void => {
    if (record.pc.signalingState !== 'stable') return;
    const local = record.pc.currentLocalDescription; // filtered getter: VPN host candidates only
    const late = vpnCandidateLines(local?.sdp, localKinds());
    if (!late?.lines.length) return;
    const signature = `${late.mid}|${late.ufrag}|${late.lines.join('\n')}`;
    const now = timers.now();
    // Candidates can finish gathering before the remote description stabilizes on the other side.
    if (signature === record.lateSent && (record.authorized || now - record.lateSentAt < RELAY_CHECK_MS)) return;
    const lines = late.lines.slice(0, MAX_LATE_CANDIDATE_LINES);
    if (sendRaw('transport', [record.id], { t: 'vpn-candidates', mid: late.mid, ufrag: late.ufrag, lines }, null)) {
      record.lateSent = signature;
      record.lateSentAt = now;
    }
  };

  const applyLateCandidates = (record: PeerRecord, message: Record<string, unknown>): void => {
    const late = validLateCandidates(message);
    if (!late) {
      record.rejectedMessages += 1;
      return;
    }
    const current = bundledIceDescription(record.pc.currentRemoteDescription?.sdp);
    if (!current || current.mid !== late.mid || current.ufrag !== late.ufrag || record.pc.signalingState !== 'stable') return;
    if (record.lateUfrag !== current.ufrag) {
      record.lateUfrag = current.ufrag;
      record.lateReceived = 0;
    }
    if (record.lateReceived >= MAX_LATE_CANDIDATE_MESSAGES) return;
    record.lateReceived += 1;
    void Promise.allSettled(late.lines.map((candidate) => record.pc.addIceCandidate({ candidate, sdpMid: late.mid, usernameFragment: late.ufrag })))
      .then(() => record.guard?.check('vpn-candidates'));
  };

  const startVerifyTimer = (record: PeerRecord): void => {
    if (record.verifyTimer !== null) timers.clearTimeout(record.verifyTimer);
    record.verifyTimer = timers.setTimeout(() => {
      record.verifyTimer = null;
      if (left || peers.get(record.id) !== record || isAuthorized(record)) return;
      const filter = filterOf(record.pc);
      const reason = record.verdict.status === 'verified' ? 'remote-route-not-verified' : record.verdict.reason;
      if (filter.local.size === 0) diagnose('no-vpn-candidates', record.id, `local candidates kept: 0 (dropped ${filter.droppedLocal.size})`);
      else if (record.verdict.status === 'blocked') diagnose('route-blocked', record.id, reason);
      else diagnose('route-unverifiable', record.id, filter.remote.size === 0 ? `${reason}; remote candidates kept: 0` : reason);
      events.emit('unverified', { peer: view(record) });
    }, SESSION_TIMING.routeVerifyTimeoutMs);
  };

  const retryInitialIce = (record: PeerRecord, requested = false): void => {
    if (!options.reserveAudio || record.everVerified || record.triedInitialIce) return;
    const role = localDtlsRole(record.pc);
    if (!role || (requested ? role !== 'passive' : record.verdict.reason !== 'remote-address-hidden')) return;
    const filter = filterOf(record.pc);
    if (!filter.local.size || !filter.remote.size) return;
    // Chromium can keep an obscured pair after installing its signaled host candidate. Try one
    // new ICE generation on the signaling channel. Application data stays gated throughout.
    const restart = (): void => {
      record.initialIceRetry = null;
      if (record.everVerified || record.pc.signalingState !== 'stable' ||
        (!requested && record.verdict.reason !== 'remote-address-hidden')) return;
      record.triedInitialIce = true;
      if (role === 'active') {
        sendRaw('transport', [record.id], { t: 'ice-restart' }, null);
        return;
      }
      try {
        record.pc.restartIce();
      } catch {
        diagnose('peer-connection-error', record.id, 'initial-ice-restart-failed');
      }
    };
    if (requested) {
      if (record.initialIceRetry !== null) timers.clearTimeout(record.initialIceRetry);
      restart();
    } else if (record.initialIceRetry === null) {
      record.initialIceRetry = timers.setTimeout(restart, INITIAL_ICE_RETRY_MS);
    }
  };

  const addPeer = (id: PeerId): void => {
    if (left) return;
    const pc = room.getPeers()[id]?.connection ?? null;
    if (!pc) return; // relayed (virtual) peers are never used: no direct route to verify
    const existing = peers.get(id);
    if (existing && existing.pc === pc) return;
    if (existing) removePeer(id);
    const record: PeerRecord = {
      id,
      pc,
      guard: null,
      verdict: PENDING_VERDICT,
      everVerified: false,
      rejectedMessages: 0,
      authorized: false,
      proofGeneration: 1,
      remoteProof: null,
      challenge: null,
      proofExpiresAt: 0,
      proofLeaseTimer: null,
      highRtt: false,
      lastProof: '',
      readyPending: false,
      sends: new Map(),
      sendBytes: 0,
      verifyTimer: null,
      initialIceRetry: null,
      triedInitialIce: false,
      lateSent: '',
      lateSentAt: 0,
      lateUfrag: '',
      lateReceived: 0,
      cleanup: [],
    };
    peers.set(id, record);
    record.guard = createRouteGuard(pc, {
      timers,
      allowLan: localKinds().includes('private') && remoteKinds().includes('private'),
      pollMs: env.guardPollMs ?? 1000,
      onChange: (change) => {
        if (left || peers.get(id) !== record) return;
        const previous = record.verdict;
        record.verdict = change.verdict;
        record.proofGeneration += 1;
        record.challenge = null;
        clearProofLease(record);
        const abort = record.everVerified && change.unsafe;
        if (abort) {
          // A channel close can flush its buffer. Close the whole PC to abort SCTP and stop RTP.
          pc.close();
          const wasAuthorized = record.authorized;
          record.authorized = false;
          clearPendingSends(record);
          if (wasAuthorized) events.emit('authorization', { peer: view(record), allowed: false });
        } else {
          updateAuthorization(record);
          sendProof(record);
          retryInitialIce(record);
        }
        if (!change.allowed && previous.status === 'verified') {
          diagnose('route-changed', id, change.verdict.reason);
        }
        if (change.verdict.status === 'blocked') diagnose('route-blocked', id, change.verdict.reason);
        if (change.verdict.status === 'unverifiable' || (abort && change.verdict.status === 'pending')) {
          diagnose('route-unverifiable', id, change.verdict.reason);
        }
        events.emit('route', { peer: view(record), verdict: change.verdict, previous, trigger: change.trigger });
        if (abort) {
          removePeer(id);
          // A local close does not dispatch this event. Trystero 0.27 uses it to retire the peer.
          pc.dispatchEvent(new Event('connectionstatechange'));
        }
      },
    });
    const onGathering = (): void => {
      if (pc.iceGatheringState === 'complete') sendLateCandidates(record);
    };
    pc.addEventListener('icegatheringstatechange', onGathering);
    pc.addEventListener('signalingstatechange', onGathering);
    record.cleanup.push(() => pc.removeEventListener('icegatheringstatechange', onGathering));
    record.cleanup.push(() => pc.removeEventListener('signalingstatechange', onGathering));
    startVerifyTimer(record);
    events.emit('peer-join', view(record));
    sendLateCandidates(record);
    sendProof(record);
  };

  const removePeer = (id: PeerId): void => {
    const record = peers.get(id);
    if (!record) return;
    peers.delete(id);
    record.guard?.stop();
    if (record.verifyTimer !== null) timers.clearTimeout(record.verifyTimer);
    if (record.initialIceRetry !== null) timers.clearTimeout(record.initialIceRetry);
    clearProofLease(record);
    clearPendingSends(record);
    for (const fn of record.cleanup) fn();
    if (!left) events.emit('peer-leave', { id, peer: view(record) });
  };

  const handleIncoming = (category: ControlCategory) => (data: unknown, context: ActionContextLike): void => {
    const record = peers.get(asPeerId(context.peerId));
    if (!record || left) return;
    const parsed = parseControlEnvelope(category, data, context.metadata);
    if (!parsed) {
      record.rejectedMessages += 1;
      return;
    }
    const { message, attachment } = parsed;
    if (category === 'transport') {
      if (message.t === 'vpn-candidates') applyLateCandidates(record, message as unknown as Record<string, unknown>);
      else if (message.t === 'route-proof') applyProof(record, message);
      else if (message.t === 'ice-restart') {
        if (record.everVerified) events.emit('ice-restart', { from: record.id });
        else retryInitialIce(record, true);
      }
      else if (message.t === 'media-ready' && isAuthorized(record)) events.emit('media-ready', { from: record.id });
      else if (message.t === 'media-ready') record.readyPending = true;
      return;
    }
    if (isAuthorized(record)) {
      if (message.t === 'hello' && message.proto !== PROTOCOL_VERSION) {
        diagnose('protocol-mismatch', record.id, null);
        return;
      }
      events.emit('control', { from: record.id, category, message, attachment });
      return;
    }
    record.rejectedMessages += 1;
  };

  for (const category of categories) {
    const action = room.makeAction(CONTROL_ACTIONS[category]);
    actions.set(category, action);
    disposers.push(action.onMessage(handleIncoming(category)));
    disposers.push(
      action.onReceive(({ peerId, byteLength }) => {
        if (byteLength > (category === 'media' ? MAX_ATTACHMENT_BYTES : ROOM_LIMITS.controlMessageMax)) return false;
        const record = peers.get(asPeerId(peerId));
        return !!record && (category === 'transport' || isAuthorized(record));
      }),
    );
  }

  const relays = (): { open: number; total: number } => {
    const sockets = env.relaySockets();
    return { open: relayUrls.filter(url => sockets[url]?.readyState === 1).length, total: relayUrls.length };
  };
  const checkRelays = (nativeFailure = false): void => {
    if (left) return;
    const { open, total } = relays();
    const now = timers.now();
    const detail = `Conexões Nostr abertas: ${open}/${total}`;
    if (open > 0) {
      relayDownSince = null;
      if (relayReported) {
        relayReported = false;
        events.emit('signaling-restored', undefined);
      }
      if (nativeFailure) diagnose('signaling-failed', null, detail);
      return;
    }
    relayDownSince ??= now;
    if (!relayReported && (nativeFailure || now - relayDownSince >= RELAY_OUTAGE_MS)) {
      relayReported = true;
      diagnose('signaling-unreachable', null, detail);
    }
  };
  disposers.push(room.onPeerJoin(({ peerId }) => addPeer(asPeerId(peerId))));
  disposers.push(room.onPeerLeave(({ peerId }) => removePeer(asPeerId(peerId))));
  disposers.push(
    room.onError((error) => {
      const peer = error.peerId ? asPeerId(error.peerId) : null;
      if (error.code === 'room-full') diagnose('room-full', peer, null);
      else if (error.code === 'relay-failed') checkRelays(true);
      else if (error.code === 'peer-error' || error.code === 'peer-connect-failed') {
        diagnose('peer-connection-error', peer, error.code);
      } else if (error.code === 'decrypt-failed' || error.code === 'handshake-failed') {
        diagnose('peer-authentication-failed', peer, error.code);
      }
    }),
  );
  checkRelays();
  disposers.push(timers.every(RELAY_CHECK_MS, () => {
    checkRelays();
    for (const record of peers.values()) {
      updateAuthorization(record);
      const rtt = record.guard?.rttMs ?? null;
      const highRtt = record.authorized && record.verdict.route === 'radmin' && rtt !== null && rtt > RADMIN_HIGH_RTT_MS;
      if (highRtt && !record.highRtt) diagnose('vpn-rtt-high', record.id, `${Math.round(rtt)} ms`);
      record.highRtt = highRtt;
      if (record.verdict.status !== 'verified' && record.verifyTimer === null) continue;
      sendProof(record, true);
      if (!record.authorized) sendLateCandidates(record);
    }
  }));

  let selfId = '' as PeerId;
  const leave = (): Promise<void> => {
    if (leaving) return leaving;
    left = true;
    for (const id of [...peers.keys()]) removePeer(id);
    if (filterTimer !== null) timers.clearTimeout(filterTimer);
    for (const dispose of disposers) dispose();
    events.clear();
    leaving = room.leave().catch(() => undefined);
    return leaving;
  };
  const ready = (async (): Promise<void> => {
    try {
      await room.ready;
      const self = await room.getSelf();
      selfId = asPeerId(self.peerId);
    } catch (error) {
      await leave();
      throw error;
    }
    checkRelays();
  })();
  ready.catch(() => undefined);

  return {
    on: events.on,
    ready,
    get selfId() {
      return selfId;
    },
    peers: () => [...peers.values()].filter((record) => record.guard).map(view),
    peer: (id) => {
      const record = peers.get(id);
      return record?.guard ? view(record) : undefined;
    },
    send(category, to, message, attachment = null) {
      if (category === 'transport') return 0;
      const ids = to === 'all' ? [...peers.keys()] : typeof to === 'string' ? [to as PeerId] : [...to];
      return sendRaw(category, ids, message, attachment);
    },
    sendMediaReady(to) {
      const record = peers.get(to);
      if (!record || !isAuthorized(record)) return false;
      return sendRaw('transport', [to], { t: 'media-ready' }, null) === 1;
    },
    requestIceRestart(to) {
      return peers.get(to)?.everVerified === true && sendRaw('transport', [to], { t: 'ice-restart' }, null) === 1;
    },
    relays,
    filterReport: report,
    diagnose,
    leave,
  };
}
