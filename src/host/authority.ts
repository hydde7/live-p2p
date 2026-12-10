import {
  PROTOCOL_VERSION, ROOM_LIMITS, SESSION_TIMING as timing, asCommonMs, quorumOf,
  type AuthorityView, type ClockPort, type CommonMs, type ControlMessageOf, type DiagnosticCode,
  type HandoffResult, type LocalMs, type MembershipConfig, type PeerCapabilities, type PeerId, type PlaybackSettings,
  type ResignReason, type RoomSettings, type Seq, type SessionMessage, type SessionState, type TimerPort,
  type TopologyEvents, type TopologyStartParams, type TransportPort,
} from '../contracts';
import {
  UINT_MAX, advancesConfig, comparePeers, isCapabilities, isConfig, isSettings, numberIn,
  peerId, peerList, record, sameConfig, uint,
} from './validation';

type Certificate = ControlMessageOf<'authority'>;
type Claim = ControlMessageOf<'claim'>;
type Transfer = ControlMessageOf<'handoff'>;
type Offer = ControlMessageOf<'handoff-offer'>;
type TransferReply = ControlMessageOf<'handoff-accept' | 'handoff-decline'>;
type PendingConfig = { config: MembershipConfig; acks: Set<PeerId>; departed: PeerId | null; sentAt: number };

interface AuthorityHooks {
  emit<K extends keyof TopologyEvents>(event: K, data: TopologyEvents[K]): void;
  diagnose(code: DiagnosticCode, peer?: PeerId): void;
  reachable(peer: PeerId): boolean;
  connected(): readonly PeerId[];
  departed(peer: PeerId): void;
  snapshot(): Pick<SessionState, 'tree' | 'streams'>;
  restore(from: PeerId, state: SessionState): void;
  syncMedia(peer: PeerId): void;
  nextCut(earliest: CommonMs): CommonMs;
  captureChanged(): void;
}

const EMPTY_CONFIG: MembershipConfig = { version: 0, members: [] };

function hasQuorum(config: MembershipConfig, members: ReadonlySet<PeerId>): boolean {
  return config.members.filter(id => members.has(id)).length >= quorumOf(config);
}

function validCertificate(message: Certificate): boolean {
  if (message.t !== 'authority' || !uint(message.epoch, 1) || !peerId(message.holder) || !isConfig(message.config) ||
    !message.config.members.includes(message.holder) || !isSettings(message.settings) || typeof message.forced !== 'boolean' ||
    !peerList(message.grantors) || (message.skipped !== undefined && !peerList(message.skipped)) ||
    (message.captureDeadline != null && !numberIn(message.captureDeadline, 1)) ||
    (message.streaming !== undefined && typeof message.streaming !== 'boolean')) return false;
  if ((message.handoffFrom === null) !== (message.cutTs === null) ||
    (message.handoffFrom !== null && (!peerId(message.handoffFrom) || message.handoffFrom === message.holder ||
      !numberIn(message.cutTs, 1)))) return false;
  const next = message.nextConfig;
  if (next && (!isConfig(next) || !advancesConfig(message.config, next) || !next.members.includes(message.holder))) return false;
  const grantors = new Set(message.grantors);
  if (!grantors.has(message.holder)) return false;
  if (message.forced) return !next && grantors.size === 1 && message.cutTs === null;
  return message.grantors.every(id => message.config.members.includes(id) || next?.members.includes(id)) &&
    hasQuorum(message.config, grantors) && (!next || hasQuorum(next, grantors));
}

export class Authority {
  private readonly self: PeerId;
  private config = EMPTY_CONFIG;
  private pendingConfig: PendingConfig | null = null;
  private certificate: Certificate | null = null;
  private roomSettings: RoomSettings | null = null;
  private playbackVersion = 0;
  private succession: readonly PeerId[] = [];
  private readonly profiles = new Map<PeerId, { caps: PeerCapabilities; nick: string }>();
  private readonly seen = new Map<PeerId, number>();
  private readonly presence = new Map<PeerId, number>();
  private readonly departedPeers = new Set<PeerId>();
  private readonly syncRequestedAt = new Map<PeerId, number>();
  private voter: { peer: PeerId; epoch: number; until: number } | null = null;
  private votedEpoch = 0;
  private votedFor: PeerId | null = null;
  private highestVoteSeen = 0;
  private readonly claims = new Map<PeerId, { claim: Claim; received: number }>();
  private attempt: { claim: Claim; started: number; votes: Set<PeerId>; config: MembershipConfig } | null = null;
  private retryAt = 0;
  private deferredUntil = 0;
  private suspicionAt: number | null = null;
  private lostAt: number | null = null;
  private retired = false;
  private lastHeartbeat = 0;
  private lastHeartbeatSeq = 0;
  private heartbeatSeq: Seq = 0;
  private nextHeartbeat = 0;
  private nextHello = 0;
  private readonly heartbeatRounds = new Map<Seq, { time: number; version: number; votes: Set<PeerId> }>();
  private leaseUntil = 0;
  private suspended = false;
  private captureReady = false;
  private remoteStreaming: boolean | undefined;
  private transfer: Transfer | null = null;
  private transferTs = 0;
  private outgoing: { offer: Offer; expires: number; finish: (result: HandoffResult) => void } | null = null;
  private incoming: { offer: Offer; expires: number } | null = null;
  private lastOffer = 0;
  private volunteeredUntil = 0;
  private takeoverGuardUntil = 0;
  private view: AuthorityView | null = null;
  private noCapableNotified = false;
  private manualNotified = false;

  constructor(
    private readonly transport: TransportPort,
    private readonly clock: ClockPort,
    private readonly timers: Pick<TimerPort, 'now'>,
    private readonly params: TopologyStartParams,
    private readonly hooks: AuthorityHooks,
  ) {
    this.self = transport.selfId;
    this.profiles.set(this.self, { caps: params.capabilities, nick: params.nickname ?? '' });
  }

  get epoch(): number { return this.certificate?.epoch ?? 0; }
  get holder(): PeerId | null { return this.certificate?.holder ?? null; }
  get settings(): RoomSettings | null { return this.roomSettings; }
  get members(): readonly PeerId[] { return this.config.members; }
  profile(id: PeerId): { readonly caps: PeerCapabilities; readonly nick: string } | undefined { return this.profiles.get(id); }
  canHost(id: PeerId): boolean { return this.profiles.get(id)?.caps.canHost === true; }
  hasLocalCapture(): boolean { return this.captureReady; }

  start(): void {
    if (this.params.founder && this.params.settings) {
      this.establish(1, { version: 1, members: [this.self] }, new Set([this.self]), this.now(), null, false);
    } else {
      this.emitView();
    }
  }

  stop(): void {
    this.leaseUntil = 0;
    this.retired = true;
    this.outgoing?.finish('failed');
    this.outgoing = null;
  }

  isLeader(): boolean {
    return this.holder === this.self && !this.retired && this.now() < this.leaseUntil;
  }

  canOriginate(captureTs?: CommonMs): boolean {
    if (!this.isLeader() || !this.captureReady) return false;
    return !this.transfer || (this.commonNow() < this.transfer.cutTs &&
      (captureTs === undefined || captureTs < this.transfer.cutTs));
  }

  acceptsMedia(): boolean {
    return !!this.holder && !this.retired && (this.holder === this.self ? this.isLeader() : this.suspicionAt === null);
  }

  revalidateLease(): void {
    if (this.holder !== this.self || this.retired) return;
    this.leaseUntil = 0;
    this.heartbeatRounds.clear();
    this.checkSuspended();
    this.sendHeartbeat();
  }

  setSuccession(succession: readonly PeerId[]): void {
    this.succession = succession;
    this.emitView();
  }

  setPlaybackSettings(playback: PlaybackSettings): void {
    if (this.isLeader() && this.applyPlaybackSettings(playback, this.playbackVersion + 1)) this.sendHeartbeat();
  }

  private applyPlaybackSettings(playback: unknown, version: unknown): boolean {
    const current = this.settings;
    if (!current || !record(playback) || !uint(version, this.playbackVersion + 1)) return false;
    const allowTakeover = typeof playback['allowTakeover'] === 'boolean' ? playback['allowTakeover'] : current.allowTakeover === true;
    const next = { ...current, playoutDelayMs: playback['playoutDelayMs'], qualities: playback['qualities'], allowTakeover };
    if (!isSettings(next)) return false;
    this.playbackVersion = version;
    if (current.playoutDelayMs === next.playoutDelayMs && (current.allowTakeover === true) === allowTakeover &&
      current.qualities.length === next.qualities.length &&
      current.qualities.every((quality, index) => quality === next.qualities[index])) return false;
    this.roomSettings = next;
    this.hooks.emit('settings', next);
    return true;
  }

  peerConnected(peer: PeerId): void {
    if (peer === this.self || this.departedPeers.has(peer)) return;
    this.sendHello(peer, true);
    if (this.holder === this.self && !this.retired) this.sendState(peer);
    else this.requestState(peer);
  }

  readmitPeer(peer: PeerId): void {
    this.departedPeers.delete(peer);
    this.profiles.delete(peer);
    this.syncRequestedAt.delete(peer);
  }

  peerDisconnected(peer: PeerId): void {
    if (peer === this.holder && this.holder !== this.self && !this.retired) this.suspect(this.now());
    if (!this.config.members.includes(peer)) {
      this.profiles.delete(peer);
      this.syncRequestedAt.delete(peer);
    }
    this.emitView();
  }

  notePresence(peer: PeerId): void {
    if (this.config.members.includes(peer)) this.presence.set(peer, this.now());
  }

  setCaptureReady(ready: boolean): void {
    if (ready && !this.canHost(this.self)) return;
    if (this.captureReady === ready) return;
    this.captureReady = ready;
    if (this.holder === this.self && !this.retired) {
      this.emitView();
      if (this.isLeader()) {
        this.sendHeartbeat();
        if (!this.transfer) this.emitBecomeHolder(null);
      }
    }
    this.hooks.captureChanged();
  }

  requestHandoff(to: PeerId): Promise<HandoffResult> {
    if (!this.isLeader()) return Promise.resolve('not-holder');
    if (this.outgoing || this.transfer || !this.eligibleTarget(to)) return Promise.resolve('failed');
    const deadline = this.clock.toCommon((this.now() + timing.handoffAcceptTimeoutMs) as LocalMs);
    const offer: Offer = { t: 'handoff-offer', epoch: this.epoch, from: this.self, to, deadline };
    return new Promise(resolve => {
      this.outgoing = { offer, expires: this.now() + timing.handoffAcceptTimeoutMs, finish: resolve };
      this.emitView();
      if (!this.transport.sendControl(to, offer)) this.finishHandoff('failed');
    });
  }

  answerHandoff(accept: boolean): void {
    const incoming = this.incoming;
    if (!incoming) return;
    this.incoming = null;
    const { offer, expires } = incoming;
    const timedOut = this.now() >= expires;
    const reply = { epoch: offer.epoch, from: offer.from, to: this.self, deadline: offer.deadline };
    this.transport.sendControl(offer.from, accept && !timedOut
      ? { t: 'handoff-accept', ...reply }
      : { t: 'handoff-decline', ...reply, reason: timedOut ? 'timeout' : 'declined' });
  }

  resign(reason: ResignReason, leaving: boolean): void {
    if (this.holder !== this.self) {
      if (leaving && !this.departedPeers.has(this.self)) {
        this.departedPeers.add(this.self);
        this.transport.sendControl('all', { t: 'bye', leaving: true });
      }
      return;
    }
    if (this.retired && (!leaving || this.departedPeers.has(this.self))) return;
    if (!leaving && reason === 'capture-ended') {
      this.setCaptureReady(false);
      return;
    }
    const epoch = this.epoch;
    const config = this.config;
    this.retire(leaving, 'resigned');
    this.transport.sendControl('all', { t: 'resign', holder: this.self, epoch, reason, leaving, config });
  }

  volunteer(): boolean {
    if (!this.canHost(this.self) || !this.holder || this.holder === this.self || this.retired ||
      this.suspicionAt !== null || this.settings?.allowTakeover !== true || !this.config.members.includes(this.self)) return false;
    if (!this.transport.sendControl(this.holder, { t: 'volunteer', epoch: this.epoch })) return false;
    this.volunteeredUntil = this.now() + timing.takeoverTimeoutMs;
    return true;
  }

  private receiveVolunteer(from: PeerId, epoch: number): void {
    if (epoch !== this.epoch || !this.isLeader() || this.settings?.allowTakeover !== true || this.outgoing ||
      this.transfer || this.now() < this.takeoverGuardUntil || !this.eligibleTarget(from)) return;
    this.hooks.emit('takeover-request', { epoch: this.epoch, from });
  }

  forceTakeover(): void {
    if (this.lostAt === null || this.now() - this.lostAt < timing.manualRecoveryAfterMs ||
      !this.canHost(this.self) || !this.config.members.includes(this.self) || !this.settings || this.epoch >= UINT_MAX) return;
    // This confirmed manual action changes the electorate. It has no safety guarantee against an unseen partition.
    const config = { version: this.config.version + 1, members: [...this.reachableVoters()] };
    this.establish(this.epoch + 1, config, new Set([this.self]), this.now(), null, true);
  }

  authority(): AuthorityView { return this.makeView(); }

  tick(): void {
    if (this.departedPeers.has(this.self)) return;
    const now = this.now();
    if (now >= this.nextHello) {
      this.nextHello = now + timing.heartbeatMs;
      for (const peer of this.hooks.connected()) {
        if (!this.profiles.has(peer)) this.sendHello(peer, true);
      }
    }
    if (this.holder === this.self && !this.retired) {
      this.checkSuspended();
      if (now >= this.nextHeartbeat) this.sendHeartbeat();
      if (this.isLeader() && !this.transfer) this.updateMembership();
    } else if (this.holder && !this.retired && now >= this.lastHeartbeat + timing.promiseMs) {
      this.suspect(this.lastHeartbeat + timing.promiseMs);
    }
    if (this.outgoing && !this.transfer && now >= this.outgoing.expires) this.finishHandoff('timeout');
    if (this.incoming && now >= this.incoming.expires) this.answerHandoff(false);
    this.advanceTransfer();
    this.elect();
    this.emitView();
  }

  handle(from: PeerId, message: SessionMessage): void {
    if (this.departedPeers.has(this.self) || this.departedPeers.has(from)) return;
    if ('epoch' in message && !uint(message.epoch, 1)) return;
    if ('epoch' in message && message.epoch < this.epoch && message.t !== 'stale' && message.t !== 'reject') {
      this.transport.sendControl(from, { t: 'stale', epoch: this.epoch, holder: this.holder });
      return;
    }
    switch (message.t) {
      case 'hello':
        if (message.proto !== PROTOCOL_VERSION || !isCapabilities(message.caps) ||
          message.caps.protocol !== PROTOCOL_VERSION || typeof message.nick !== 'string' ||
          message.nick.length > ROOM_LIMITS.nicknameMax) return;
        const newProfile = !this.profiles.has(from);
        this.profiles.set(from, { caps: message.caps, nick: message.nick });
        if (newProfile || message.wantReply === true) this.sendHello(from);
        this.notePresence(from);
        if (this.holder === this.self && !this.retired && !this.config.members.includes(from)) this.sendState(from);
        break;
      case 'bye':
        if (message.leaving !== true || from === this.holder || !this.profiles.has(from)) return;
        this.hooks.departed(from);
        this.departedPeers.add(from);
        this.profiles.delete(from);
        this.presence.delete(from);
        if (this.isLeader() && !this.transfer) this.updateMembership();
        break;
      case 'state-request':
        this.sendState(from);
        break;
      case 'state':
        this.receiveState(from, message.state);
        break;
      case 'hb':
        this.receiveHeartbeat(from, message);
        break;
      case 'hb-ack':
        this.ackHeartbeat(from, message.epoch, message.seq);
        break;
      case 'stale':
        if (message.epoch >= this.epoch && peerId(message.holder) && message.holder !== this.self) {
          this.requestState(message.holder);
        }
        break;
      case 'authority':
        if (from === message.holder) this.adopt(message);
        break;
      case 'config':
        this.receiveConfig(from, message);
        break;
      case 'config-ack':
        this.ackConfig(from, message.epoch, message.version);
        break;
      case 'claim':
        this.receiveClaim(from, message);
        break;
      case 'grant':
        if (message.candidate === this.self) this.receiveGrant(from, message.epoch);
        break;
      case 'reject':
        if (this.attempt?.claim.epoch === message.epoch && message.candidate === this.self &&
          this.config.members.includes(from) && uint(message.grantedEpoch)) {
          this.highestVoteSeen = Math.max(this.highestVoteSeen, message.grantedEpoch);
          if (uint(message.knownEpoch, 1) && message.knownEpoch > this.epoch && peerId(message.knownHolder)) {
            this.requestState(message.knownHolder);
          }
          if (message.reason === 'not-member' && message.knownEpoch === this.epoch && this.holder &&
            !this.pendingConfig && isConfig(message.nextConfig) && advancesConfig(this.config, message.nextConfig) &&
            message.nextConfig.members.includes(this.holder) && message.nextConfig.members.includes(this.self)) {
            // A candidate can miss the last prepare. A hint lets it seek both quorums, but does not commit members.
            this.pendingConfig = { config: message.nextConfig, acks: new Set(), departed: null, sentAt: this.now() };
            this.claims.delete(this.self);
            this.attempt = null;
            this.retryAt = this.now() + timing.tickMs;
          }
        }
        break;
      case 'defer':
        if (this.attempt?.claim.epoch === message.epoch && message.candidate === this.self &&
          this.config.members.includes(from) && message.supporting === this.holder &&
          message.supportingEpoch === this.epoch) {
          this.deferredUntil = Math.max(this.deferredUntil, this.now() + timing.heartbeatMs);
        }
        break;
      case 'resign':
        if (from === this.holder && from === message.holder && this.epoch === message.epoch &&
          typeof message.leaving === 'boolean' && (!this.retired || message.leaving)) {
          if (message.leaving && isConfig(message.config) && message.config.members.includes(from) &&
            message.config.version > this.config.version) this.config = message.config;
          this.retire(message.leaving, 'resigned');
        }
        break;
      case 'handoff-offer':
        this.receiveOffer(from, message);
        break;
      case 'handoff-accept':
      case 'handoff-decline':
        this.receiveHandoffReply(from, message);
        break;
      case 'handoff':
        this.receiveTransfer(from, message);
        break;
      case 'handoff-abort':
        if (from === this.holder && message.from === from && message.epoch === this.epoch &&
          !this.retired && this.transfer?.to === message.to && message.cutTs === this.transfer.cutTs) {
          this.transfer = null;
          this.emitView();
        }
        break;
      case 'volunteer':
        this.receiveVolunteer(from, message.epoch);
        break;
      case 'metrics':
        break;
    }
  }

  private now(): LocalMs { return this.timers.now(); }
  private commonNow(): CommonMs { return this.clock.toCommon(this.now()); }

  private makeView(): AuthorityView {
    const reachableMembers = this.reachableVoters().size;
    let state: AuthorityView['state'] = 'no-holder';
    if (this.holder === this.self && !this.retired) {
      state = !this.isLeader() ? 'holder-suspended' : this.transfer ? 'holder-handing-off'
        : this.captureReady ? 'holder' : 'holder-awaiting-capture';
    } else if (this.attempt) state = 'candidate';
    else if (this.lostAt !== null) state = 'quorum-lost';
    else if (this.holder && this.suspicionAt === null && !this.retired) state = 'follower';
    const streaming = this.holder === this.self ? this.captureReady : this.remoteStreaming;
    return {
      state, epoch: this.epoch, holder: this.holder, config: this.config, succession: this.succession,
      reachableMembers, quorum: quorumOf(this.config), captureDeadline: null,
      ...(streaming === undefined ? {} : { streaming }),
      handoff: this.transfer ? { to: this.transfer.to, cutTs: this.transfer.cutTs }
        : this.outgoing ? { to: this.outgoing.offer.to, cutTs: null } : null,
    };
  }

  private reachableVoters(): Set<PeerId> {
    const cutoff = this.now() - 2 * timing.metricsIntervalMs - timing.heartbeatMs;
    return new Set(this.config.members.filter(id => this.hooks.reachable(id) && !this.departedPeers.has(id) &&
      !(id === this.holder && this.suspicionAt !== null && !this.retired) &&
      (id === this.self || (this.presence.get(id) ?? -Infinity) >= cutoff)));
  }

  private sendHello(peer: PeerId, wantReply = false): void {
    this.transport.sendControl(peer, {
      t: 'hello', proto: PROTOCOL_VERSION, nick: this.params.nickname ?? '', caps: this.params.capabilities,
      ...(wantReply ? { wantReply: true } : {}),
    });
  }

  private emitView(): void {
    const view = this.makeView();
    const old = this.view;
    if (old && view.state === old.state && view.epoch === old.epoch && view.holder === old.holder &&
      view.config === old.config && view.reachableMembers === old.reachableMembers &&
      view.streaming === old.streaming && view.succession === old.succession &&
      view.handoff?.to === old.handoff?.to && view.handoff?.cutTs === old.handoff?.cutTs) return;
    this.view = view;
    this.hooks.emit('authority', view);
  }

  private requestState(from: PeerId): void {
    const now = this.now();
    if (!this.hooks.reachable(from) || now - (this.syncRequestedAt.get(from) ?? -Infinity) < timing.heartbeatMs) return;
    this.syncRequestedAt.set(from, now);
    this.transport.sendControl(from, { t: 'state-request' });
  }

  private sendState(to: PeerId): void {
    if (!this.certificate || !this.settings || this.holder !== this.self || this.retired) return;
    const nicknames = Object.fromEntries([...this.profiles].filter(([id]) => this.config.members.includes(id))
      .map(([id, profile]) => [id, profile.nick]));
    this.transport.sendControl(to, {
      t: 'state', state: {
        v: 1, epoch: this.epoch, holder: this.self, config: this.config, settings: this.settings, playbackVersion: this.playbackVersion,
        authority: this.certificate, streaming: this.captureReady, nicknames, ...this.hooks.snapshot(),
        ...(this.pendingConfig ? { nextConfig: this.pendingConfig.config } : {}),
      },
    });
    this.hooks.syncMedia(to);
  }

  private receiveState(from: PeerId, state: SessionState): void {
    if (!record(state) || state.v !== 1 || state.holder !== from || !isConfig(state.config) ||
      !state.config.members.includes(from) || (state.streaming !== undefined && typeof state.streaming !== 'boolean') ||
      !state.authority || state.authority.holder !== from || state.authority.epoch !== state.epoch ||
      !this.adopt(state.authority, false, state.config) || this.retired) return;
    this.applyPlaybackSettings(state.settings, state.playbackVersion);
    if (this.lastHeartbeatSeq === 0 && state.streaming !== undefined) this.remoteStreaming = state.streaming;
    if (state.nextConfig) this.receiveConfig(from, {
      t: 'config', epoch: this.epoch, config: state.nextConfig, phase: 'prepare',
    });
    this.hooks.restore(from, state);
    this.emitView();
  }

  private sendHeartbeat(): void {
    if (this.holder !== this.self || this.retired) return;
    const now = this.now();
    const seq = ++this.heartbeatSeq;
    const votes = new Set([this.self]);
    this.heartbeatRounds.set(seq, { time: now, version: this.config.version, votes });
    for (const [key, round] of this.heartbeatRounds) {
      if (round.time + timing.leaseMs <= now) this.heartbeatRounds.delete(key);
    }
    this.nextHeartbeat = now + timing.heartbeatMs;
    const settings = this.settings;
    this.transport.sendControl('all', {
      t: 'hb', epoch: this.epoch, holder: this.self, seq, configVersion: this.config.version,
      treeVersion: this.hooks.snapshot().tree?.version ?? 0, streaming: this.captureReady,
      ...(settings && this.playbackVersion ? { playback: {
        version: this.playbackVersion, playoutDelayMs: settings.playoutDelayMs, qualities: settings.qualities,
        allowTakeover: settings.allowTakeover === true,
      } } : {}),
    });
    if (hasQuorum(this.config, votes)) this.renewLease(now);
  }

  private receiveHeartbeat(from: PeerId, hb: ControlMessageOf<'hb'>): void {
    if (hb.holder !== from || !uint(hb.seq, 1) || !uint(hb.configVersion, 1) || !uint(hb.treeVersion) ||
      (hb.streaming !== undefined && typeof hb.streaming !== 'boolean')) return;
    if (this.epoch !== hb.epoch || this.holder !== from || hb.configVersion > this.config.version) {
      this.requestState(from);
      return;
    }
    if (this.retired || hb.configVersion !== this.config.version || hb.seq <= this.lastHeartbeatSeq) return;
    this.lastHeartbeatSeq = hb.seq;
    this.lastHeartbeat = this.now();
    this.notePresence(from);
    this.suspicionAt = this.lostAt = null;
    this.manualNotified = this.noCapableNotified = false;
    this.remoteStreaming = hb.streaming;
    if (record(hb.playback)) this.applyPlaybackSettings(hb.playback, hb.playback['version']);
    if (this.config.members.includes(this.self) && this.canPromise(from)) {
      this.promise(from, this.epoch);
      this.transport.sendControl(from, { t: 'hb-ack', epoch: this.epoch, seq: hb.seq });
    }
    if (hb.treeVersion > (this.hooks.snapshot().tree?.version ?? 0)) this.requestState(from);
    this.emitView();
  }

  private ackHeartbeat(from: PeerId, epoch: number, seq: number): void {
    if (this.holder !== this.self || this.retired || epoch !== this.epoch || !uint(seq, 1) ||
      !this.config.members.includes(from)) return;
    const round = this.heartbeatRounds.get(seq);
    if (!round || round.version !== this.config.version || round.time + timing.leaseMs <= this.now() ||
      round.votes.has(from)) return;
    this.seen.set(from, this.now());
    this.notePresence(from);
    round.votes.add(from);
    if (hasQuorum(this.config, round.votes)) this.renewLease(round.time);
  }

  private renewLease(sentAt: number): void {
    this.leaseUntil = Math.max(this.leaseUntil, sentAt + timing.leaseMs);
    if (this.suspended) {
      this.suspended = false;
      this.hooks.emit('resume-transmission', { epoch: this.epoch });
      this.emitView();
    }
  }

  private checkSuspended(): void {
    if (this.isLeader() || this.suspended) return;
    this.suspended = true;
    this.hooks.emit('suspend-transmission', { epoch: this.epoch });
    this.hooks.diagnose('authority-suspended', this.self);
    this.emitView();
  }

  private updateMembership(): void {
    if (this.pendingConfig) {
      if (this.now() >= this.pendingConfig.sentAt + timing.heartbeatMs) this.sendConfig();
      return;
    }
    const now = this.now();
    const removed = this.config.members.find(id => id !== this.self && (this.departedPeers.has(id) ||
      now - (this.seen.get(id) ?? now) >= timing.memberEvictMs));
    let members: readonly PeerId[];
    if (removed) members = this.config.members.filter(id => id !== removed);
    else {
      const joining = this.hooks.connected().find(id => this.profiles.has(id) && !this.config.members.includes(id) &&
        !this.departedPeers.has(id));
      if (!joining || this.config.members.length >= ROOM_LIMITS.maxPeers) return;
      members = [...this.config.members, joining].sort(comparePeers);
    }
    this.pendingConfig = {
      config: { version: this.config.version + 1, members }, acks: new Set([this.self]),
      departed: removed && this.departedPeers.has(removed) ? removed : null, sentAt: now,
    };
    this.sendConfig();
    this.commitConfigIfReady();
  }

  private sendConfig(): void {
    const pending = this.pendingConfig;
    if (!pending) return;
    pending.sentAt = this.now();
    this.transport.sendControl('all', { t: 'config', epoch: this.epoch, config: pending.config, phase: 'prepare' });
  }

  private receiveConfig(from: PeerId, message: ControlMessageOf<'config'>): void {
    const next = message.config;
    if (from !== this.holder || this.retired || message.epoch !== this.epoch || !isConfig(next) ||
      !advancesConfig(this.config, next) || !next.members.includes(from)) return;
    if (this.pendingConfig && !sameConfig(this.pendingConfig.config, next)) return;
    if (message.phase === 'commit') {
      this.installConfig(next);
      this.emitView();
    } else if (message.phase === 'prepare' && this.canPromise(from)) {
      this.pendingConfig ??= { config: next, acks: new Set(), departed: null, sentAt: this.now() };
      if (this.config.members.includes(this.self) || next.members.includes(this.self)) {
        this.transport.sendControl(from, { t: 'config-ack', epoch: this.epoch, version: next.version });
      }
    }
  }

  private ackConfig(from: PeerId, epoch: number, version: number): void {
    const pending = this.pendingConfig;
    if (!pending || !this.isLeader() || epoch !== this.epoch || version !== pending.config.version ||
      (!this.config.members.includes(from) && !pending.config.members.includes(from))) return;
    pending.acks.add(from);
    this.commitConfigIfReady();
  }

  private commitConfigIfReady(): void {
    const pending = this.pendingConfig;
    if (!pending || !this.isLeader() || !hasQuorum(pending.config, pending.acks) ||
      (!pending.departed && !hasQuorum(this.config, pending.acks))) return;
    const previous = this.config;
    this.installConfig(pending.config);
    const removed = previous.members.find(id => !this.config.members.includes(id));
    if (removed && !pending.departed) {
      this.profiles.delete(removed);
      this.hooks.diagnose('member-evicted', removed);
    }
    this.transport.sendControl('all', { t: 'config', epoch: this.epoch, config: this.config, phase: 'commit' });
    this.sendHeartbeat();
    this.emitView();
  }

  private installConfig(config: MembershipConfig): void {
    for (const id of config.members) {
      if (!this.config.members.includes(id)) {
        this.seen.set(id, this.now());
        this.presence.set(id, this.now());
      }
    }
    for (const id of this.config.members) if (!config.members.includes(id)) {
      this.seen.delete(id);
      this.presence.delete(id);
    }
    this.config = config;
    this.pendingConfig = null;
  }

  private suspect(at: number): void {
    if (this.suspicionAt !== null) return;
    this.suspicionAt = at;
    this.hooks.diagnose('holder-lost', this.holder ?? undefined);
  }

  private canPromise(peer: PeerId): boolean {
    return !this.voter || this.voter.until <= this.now() || this.voter.peer === peer;
  }

  private promise(peer: PeerId, epoch: number): void {
    this.voter = { peer, epoch, until: this.now() + timing.promiseMs };
  }

  private elect(): void {
    const now = this.now();
    if (this.holder === this.self && !this.retired) return;
    if (this.attempt && now >= this.attempt.started + timing.claimTimeoutMs) {
      this.retryAt = now + timing.tickMs + this.attempt.claim.rank * timing.tickMs;
      this.attempt = null;
    }
    for (const [id, item] of this.claims) {
      if (item.received + timing.claimTimeoutMs <= now || item.claim.epoch <= this.epoch) this.claims.delete(id);
    }
    if (this.suspicionAt !== null && this.config.members.includes(this.self)) {
      const reach = this.reachableVoters();
      const timedOut = now >= this.suspicionAt + timing.tickMs;
      if (!hasQuorum(this.config, reach)) {
        if (timedOut && this.lostAt === null) {
          this.lostAt = now;
          this.hooks.diagnose('quorum-lost');
        }
        this.attempt = null;
        this.claims.delete(this.self);
        if (this.lostAt !== null && !this.manualNotified && this.canHost(this.self) &&
          now - this.lostAt >= timing.manualRecoveryAfterMs) {
          this.manualNotified = true;
          this.hooks.diagnose('manual-recovery-available');
        }
      } else {
        this.lostAt = null;
        this.manualNotified = false;
        this.maybeClaim();
      }
      const noCapable = this.candidateRanks().every(id => !reach.has(id));
      if (noCapable && !this.noCapableNotified) this.hooks.diagnose('no-capable-host');
      this.noCapableNotified = noCapable;
    }
    this.arbitrate();
  }

  private maybeClaim(): void {
    if (this.attempt || this.lostAt !== null || !this.canHost(this.self) || this.suspicionAt === null ||
      this.self === this.holder || !this.canPromise(this.self)) return;
    const now = this.now();
    const transfer = this.transfer?.released ? this.transfer : null;
    const rank = transfer?.to === this.self ? 0 : this.candidateRanks().indexOf(this.self);
    const wait = transfer && transfer.to !== this.self ? timing.claimTimeoutMs : 0;
    if (rank < 0 || now < Math.max(this.retryAt, this.deferredUntil,
      this.suspicionAt + wait + rank * timing.candidateStaggerMs)) return;
    const epoch = Math.max(this.epoch, this.votedEpoch, this.highestVoteSeen) + 1;
    if (!uint(epoch, 1)) return;
    const next = this.pendingConfig?.config;
    if (next && !next.members.includes(this.self)) return;
    const claim: Claim = {
      t: 'claim', epoch, candidate: this.self, rank, configVersion: this.config.version,
      reason: transfer?.to === this.self ? (transfer.skipped ? 'capture-timeout' : 'handoff') : 'failover',
      ...(next ? { nextConfig: next } : {}),
    };
    this.attempt = { claim, started: now, config: this.config, votes: new Set() };
    this.claims.set(this.self, { claim, received: now });
    this.transport.sendControl('all', claim);
  }

  private candidateRanks(): readonly PeerId[] {
    const eligible = this.config.members.filter(id => id !== this.holder && !this.departedPeers.has(id) && this.canHost(id));
    const known = this.succession.filter(id => eligible.includes(id));
    return [...known, ...eligible.filter(id => !known.includes(id)).sort(comparePeers)];
  }

  private votingConfig(claim: Claim): MembershipConfig | null {
    const next = claim.nextConfig;
    if (next && (!isConfig(next) || !next.members.includes(claim.candidate))) return null;
    const pending = this.pendingConfig?.config;
    if (claim.configVersion === this.config.version) {
      if (pending && (!next || !sameConfig(next, pending))) return null;
      if (next && (!advancesConfig(this.config, next) || !this.holder || !next.members.includes(this.holder))) return null;
      return this.config;
    }
    if (!next && pending?.version === claim.configVersion) return pending;
    if (next && claim.configVersion + 1 === this.config.version && sameConfig(next, this.config) && !pending) return next;
    return null;
  }

  private receiveClaim(from: PeerId, claim: Claim): void {
    if (claim.candidate !== from || from === this.holder || !uint(claim.rank, 0, ROOM_LIMITS.maxPeers) ||
      !uint(claim.configVersion, 1) || !this.canHost(from) ||
      (claim.reason !== 'failover' && claim.reason !== 'handoff' && claim.reason !== 'capture-timeout')) return;
    const electorate = this.votingConfig(claim);
    if (!electorate?.members.includes(from) ||
      !(electorate.members.includes(this.self) || claim.nextConfig?.members.includes(this.self))) {
      this.rejectClaim(from, claim, 'not-member');
      return;
    }
    if (claim.epoch <= this.epoch || claim.epoch < this.votedEpoch ||
      (claim.epoch === this.votedEpoch && this.votedFor !== from)) {
      this.rejectClaim(from, claim, claim.epoch <= this.epoch ? 'stale' : 'granted');
      return;
    }
    if (claim.reason !== 'failover' && (!this.transfer?.released || this.transfer.to !== from)) {
      this.rejectClaim(from, claim, 'not-eligible');
      return;
    }
    const now = this.now();
    const previous = this.claims.get(from);
    if (!previous || previous.claim.epoch < claim.epoch) this.claims.set(from, { claim, received: now });
    if (!this.canPromise(from) || (this.holder === this.self && !this.retired)) {
      const supporting = this.voter ?? (this.holder ? { peer: this.holder, epoch: this.epoch } : null);
      if (supporting) this.transport.sendControl(from, {
        t: 'defer', epoch: claim.epoch, candidate: from, supporting: supporting.peer, supportingEpoch: supporting.epoch,
      });
    }
  }

  private rejectClaim(to: PeerId, claim: Claim, reason: ControlMessageOf<'reject'>['reason']): void {
    const next = reason === 'not-member' ? this.pendingConfig?.config ?? this.config : null;
    this.transport.sendControl(to, {
      t: 'reject', epoch: claim.epoch, candidate: to, reason, knownEpoch: this.epoch,
      knownHolder: this.holder, grantedEpoch: this.votedEpoch,
      ...(next?.version === claim.configVersion + 1 ? { nextConfig: next } : {}),
    });
  }

  private arbitrate(): void {
    if (!this.claims.size || (this.holder === this.self && !this.retired)) return;
    const now = this.now();
    const transfer = this.transfer?.released ? this.transfer : null;
    const claims = [...this.claims.values()].filter(({ claim }) =>
      claim.epoch > this.votedEpoch &&
      this.canPromise(claim.candidate) && this.votingConfig(claim) &&
      (!transfer || transfer.to === claim.candidate || now >= (this.suspicionAt ?? now) + timing.claimTimeoutMs));
    if (!claims.some(({ received }) => received + timing.tickMs <= now)) return;
    claims.sort((a, b) => a.claim.rank - b.claim.rank || comparePeers(a.claim.candidate, b.claim.candidate));
    const claim = claims[0]?.claim;
    if (!claim) return;
    this.claims.delete(claim.candidate);
    this.votedEpoch = claim.epoch;
    this.votedFor = claim.candidate;
    this.promise(claim.candidate, claim.epoch);
    if (claim.candidate === this.self) this.receiveGrant(this.self, claim.epoch);
    else {
      this.transport.sendControl(claim.candidate, { t: 'grant', epoch: claim.epoch, candidate: claim.candidate });
      if (this.attempt) this.attempt = null;
    }
  }

  private receiveGrant(from: PeerId, epoch: number): void {
    const attempt = this.attempt;
    if (!attempt || attempt.claim.epoch !== epoch || epoch <= this.epoch ||
      this.now() >= attempt.started + timing.claimTimeoutMs) return;
    const next = attempt.claim.nextConfig;
    if (!attempt.config.members.includes(from) && !next?.members.includes(from)) return;
    attempt.votes.add(from);
    if (!attempt.votes.has(this.self) || !hasQuorum(attempt.config, attempt.votes) ||
      (next && !hasQuorum(next, attempt.votes))) return;
    const transfer = this.transfer?.released && this.transfer.to === this.self ? this.transfer : null;
    this.establish(epoch, attempt.config, attempt.votes, attempt.started, transfer, false, next);
  }

  private establish(epoch: number, config: MembershipConfig, votes: ReadonlySet<PeerId>, sentAt: number,
    transfer: Transfer | null, forced: boolean, nextConfig?: MembershipConfig): void {
    const settings = this.settings ?? this.params.settings;
    if (!settings) return;
    const cut = transfer && !transfer.skipped ? transfer.cutTs : null;
    const certificate: Certificate = {
      t: 'authority', epoch, holder: this.self, config, settings, grantors: [...votes].sort(comparePeers),
      forced, handoffFrom: cut === null ? null : transfer?.from ?? null, cutTs: cut, streaming: this.captureReady,
      ...(nextConfig ? { nextConfig } : {}), ...(transfer?.skipped ? { skipped: transfer.skipped } : {}),
    };
    this.leaseUntil = sentAt + timing.leaseMs;
    if (!this.adopt(certificate, true)) {
      this.leaseUntil = 0;
      return;
    }
    if (epoch > 1) this.takeoverGuardUntil = this.now() + timing.takeoverCooldownMs;
    this.transport.sendControl('all', certificate);
    this.emitBecomeHolder(cut);
    this.sendHeartbeat();
  }

  private adopt(certificate: Certificate, local = false, confirmedConfig?: MembershipConfig): boolean {
    if (!record(certificate) || !validCertificate(certificate) || certificate.epoch < this.epoch ||
      this.departedPeers.has(certificate.holder)) return false;
    const certified = certificate.nextConfig ?? certificate.config;
    const config = confirmedConfig ?? certified;
    if (config.version < certified.version || (config.version === certified.version && !sameConfig(config, certified)) ||
      (config.version === certified.version + 1 && !advancesConfig(certified, config))) return false;
    const old = this.certificate;
    if (old && certificate.settings.timelineAnchor !== old.settings.timelineAnchor) return false;
    // A new session may reuse the page's ID after leaving. The current configuration must first
    // show that this peer no longer votes under the certificate it did not retain.
    const returningOutsideConfig = !old && this.votedEpoch === 0 && confirmedConfig !== undefined &&
      config.version > certified.version && !config.members.includes(this.self);
    if (!returningOutsideConfig && !certificate.forced && !local && certificate.grantors.includes(this.self) &&
      (this.votedEpoch < certificate.epoch || (this.votedEpoch === certificate.epoch && this.votedFor !== certificate.holder))) {
      return false;
    }
    if (old && certificate.epoch === old.epoch) {
      if (certificate.holder === old.holder) {
        if (!confirmedConfig) return true;
        if (this.retired || config.version < this.config.version) return false;
        if (config.version === this.config.version) return sameConfig(config, this.config);
        this.installConfig(config);
        return true;
      }
      if ((!certificate.forced && !old.forced) || comparePeers(certificate.holder, old.holder) >= 0) return false;
    }
    if (!certificate.forced && !old?.forced && (config.version < this.config.version ||
      (config.version === this.config.version && !sameConfig(config, this.config)) ||
      (this.config.version > 0 && config.version === this.config.version + 1 && !advancesConfig(this.config, config)))) return false;
    if (local && certificate.holder !== this.self) return false;
    if (old?.holder === this.self && !this.retired && !local) {
      this.leaseUntil = 0;
      this.hooks.emit('step-down', { epoch: old.epoch, reason: 'higher-epoch' });
    }
    if (this.outgoing) this.finishHandoff(certificate.holder === this.outgoing.offer.to &&
      this.transfer?.released ? 'done' : 'failed');
    this.certificate = certificate;
    this.installConfig(config);
    this.succession = this.succession.filter(id => id !== certificate.holder && config.members.includes(id));
    this.remoteStreaming = certificate.streaming;
    this.transfer = null;
    this.transferTs = this.lastOffer = 0;
    this.volunteeredUntil = 0;
    this.incoming = null;
    this.attempt = null;
    this.claims.clear();
    this.retryAt = this.deferredUntil = 0;
    this.suspicionAt = this.lostAt = null;
    this.retired = this.suspended = this.manualNotified = this.noCapableNotified = false;
    this.heartbeatSeq = this.lastHeartbeatSeq = 0;
    this.heartbeatRounds.clear();
    this.lastHeartbeat = this.now();
    this.seen.clear();
    for (const id of config.members) {
      this.seen.set(id, this.lastHeartbeat);
      if (!this.presence.has(id)) this.presence.set(id, this.lastHeartbeat);
    }
    this.roomSettings = certificate.settings;
    this.playbackVersion = 0;
    this.hooks.emit('settings', certificate.settings);
    this.emitView();
    if (certificate.handoffFrom && certificate.cutTs !== null) this.hooks.emit('handoff-cut', {
      epoch: certificate.epoch, from: certificate.handoffFrom, to: certificate.holder, cutTs: certificate.cutTs,
    });
    return true;
  }

  private retire(leaving: boolean, reason: 'resigned' | 'handoff-done'): void {
    const holder = this.holder;
    if (!holder) return;
    const wasRetired = this.retired;
    this.retired = true;
    this.leaseUntil = 0;
    this.pendingConfig = leaving ? null : this.pendingConfig;
    if (this.voter?.peer === holder) this.voter = null;
    if (leaving) {
      this.departedPeers.add(holder);
      this.hooks.departed(holder);
      const members = this.config.members.filter(id => id !== holder);
      this.installConfig({ version: this.config.version + 1, members });
      this.attempt = null;
      this.claims.clear();
      this.retryAt = 0;
    }
    if (holder === this.self && !wasRetired) this.hooks.emit('step-down', { epoch: this.epoch, reason });
    this.suspect(this.now());
    this.emitView();
  }

  private eligibleTarget(to: PeerId): boolean {
    return to !== this.self && this.config.members.includes(to) && this.canHost(to) &&
      !this.departedPeers.has(to) && this.hooks.reachable(to);
  }

  private hasRecentAck(peer: PeerId): boolean {
    const now = this.now();
    return [...this.heartbeatRounds.values()].some(round =>
      round.time + 2 * timing.heartbeatMs >= now && round.votes.has(peer));
  }

  private receiveOffer(from: PeerId, offer: Offer): void {
    if (from !== this.holder || this.retired || offer.epoch !== this.epoch || offer.from !== from ||
      offer.to !== this.self || !this.canHost(this.self) || !this.config.members.includes(this.self) ||
      !numberIn(offer.deadline, 1) || offer.deadline <= this.lastOffer) return;
    const remaining = this.clock.ready ? offer.deadline - this.commonNow() : timing.handoffAcceptTimeoutMs;
    if (remaining <= 0) return;
    this.lastOffer = offer.deadline;
    this.incoming = { offer, expires: this.now() + Math.min(timing.handoffAcceptTimeoutMs, remaining) };
    const volunteered = this.now() < this.volunteeredUntil;
    this.volunteeredUntil = 0;
    if (this.captureReady || volunteered) this.answerHandoff(true);
    else this.hooks.emit('handoff-offer', { epoch: this.epoch, from, deadline: offer.deadline });
  }

  private receiveHandoffReply(from: PeerId, reply: TransferReply): void {
    const outgoing = this.outgoing;
    if (!outgoing || this.transfer || reply.epoch !== this.epoch || reply.to !== from || reply.from !== this.self ||
      outgoing.offer.to !== from || reply.deadline !== outgoing.offer.deadline) return;
    if (this.now() >= outgoing.expires || (reply.t === 'handoff-decline' && reply.reason === 'timeout')) {
      this.finishHandoff('timeout');
    } else if (reply.t === 'handoff-decline') this.finishHandoff('declined');
    else if (!this.isLeader()) this.finishHandoff('failed');
    else {
      const earliest = asCommonMs(this.commonNow() + timing.handoffLeadMs);
      this.startTransfer(from, this.hooks.nextCut(earliest));
    }
  }

  private startTransfer(to: PeerId, cutTs: CommonMs): void {
    this.transfer = { t: 'handoff', epoch: this.epoch, from: this.self, to, cutTs };
    this.transport.sendControl('all', this.transfer);
    this.emitView();
  }

  private receiveTransfer(from: PeerId, transfer: Transfer): void {
    if (from !== this.holder || from !== transfer.from || this.retired || transfer.epoch !== this.epoch ||
      !this.config.members.includes(transfer.to) || from === transfer.to || !numberIn(transfer.cutTs, 1) ||
      transfer.cutTs < this.transferTs || (transfer.released !== undefined && transfer.released !== true) ||
      (transfer.skipped !== undefined && !peerList(transfer.skipped)) ||
      (transfer.cutTs === this.transferTs && (!this.transfer || !transfer.released || this.transfer.to !== transfer.to))) return;
    this.transferTs = transfer.cutTs;
    this.transfer = transfer;
    if (transfer.released) this.retire(false, 'handoff-done');
    this.emitView();
  }

  private advanceTransfer(): void {
    const transfer = this.transfer;
    if (!transfer) return;
    if (transfer.released) {
      if (this.outgoing && this.suspicionAt !== null && this.now() >= this.suspicionAt + timing.promiseMs) {
        this.finishHandoff('failed');
      }
      return;
    }
    if (transfer.from !== this.self || this.commonNow() < transfer.cutTs) return;
    if (!this.isLeader() || !this.eligibleTarget(transfer.to) || !this.hasRecentAck(transfer.to)) {
      this.transfer = null;
      this.transport.sendControl('all', {
        t: 'handoff-abort', epoch: this.epoch, from: this.self, to: transfer.to, cutTs: transfer.cutTs,
      });
      this.finishHandoff('failed');
      return;
    }
    this.transfer = { ...transfer, released: true };
    this.retire(false, 'handoff-done');
    this.transport.sendControl('all', this.transfer);
  }

  private finishHandoff(result: HandoffResult): void {
    const outgoing = this.outgoing;
    this.outgoing = null;
    outgoing?.finish(result);
    if (outgoing && result === 'failed') this.hooks.diagnose('handoff-failed');
    this.emitView();
  }

  private emitBecomeHolder(startAt: CommonMs | null): void {
    this.hooks.emit('become-holder', {
      epoch: this.epoch, needsCapture: !this.captureReady, captureDeadline: null, startAt,
    });
  }
}
