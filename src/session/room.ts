import {
  MEDIA, PROTOCOL_VERSION, QUALITIES, SESSION_TIMING, VPN_RTT, formatInviteLink,
  type AnnounceSession, type AuthorityView, type BannerEvent, type CaptureHandle, type CapturePort,
  type CommonMs, type ControlMessage, type DiagnosticCode, type DiagnosticEntry, type EncoderPort,
  type HandoffResult, type Invite, type LobbyAnnouncement, type LobbyNetwork, type LocalMs, type MemberView,
  type PeerCapabilities, type PeerId, type Quality, type QualityPreference, type ReactionKind, type ResignReason,
  type TakeHostResult, type VoiceState,
  type RoomEvents, type RoomHandle, type RoomSettings, type RoomSnapshot, type SessionPhase, type ShareOptions, type SocialModule, type SocialPort, type StreamInit,
  type StreamStatus, type TopologyEvents, type TransportJoinParams, type TransportPeerInfo, type TransportPort, type TreeVersion, type Unsubscribe,
} from '../contracts';
import { createPlayer } from '../media/player';
import { createEmitter } from '../net/emitter';
import { browserTimers as timers } from '../net/timers';
import { createClock } from '../sync';
import { createTopology } from '../tree';
import { createCapacityMeter } from './capacity';
import { abortable, diagnosticCode, RoomOpenError } from './opening';

interface RoomInputs {
  readonly invite: Invite;
  readonly networks: readonly LobbyNetwork[];
  readonly nickname: string;
  readonly caps: PeerCapabilities;
  readonly settings: RoomSettings | null;
  readonly capturePort: CapturePort;
  readonly microphone: MediaStreamTrack | null;
  readonly lowerQualityOnFailure: boolean;
}

interface EncoderRun {
  readonly epoch: number;
  readonly capture: CaptureHandle;
  readonly startAt: CommonMs | null;
  readonly subscriptions: Unsubscribe[];
  encoder: EncoderPort | null;
  streamId: number | null;
  publishedInit: boolean;
  /** Inits produced while the lease was suspended. They are dropped with the run if it never returns. */
  readonly heldInits: StreamInit[];
}

type CaptureRequest = RoomEvents['capture-request'];
type Subject = NonNullable<BannerEvent['next']>;

const ready = (peer: TransportPeerInfo): boolean => peer.ready !== false && peer.route.status === 'verified';
const SUSPEND_GRACE_MS = 5000;

export class RoomSession implements RoomHandle {
  private readonly events = createEmitter<RoomEvents>();
  readonly on = this.events.on;
  private readonly lifetime = new AbortController();
  private readonly clock;
  private readonly topology;
  private readonly social;
  private readonly capacity;
  private player;
  private video: HTMLVideoElement | null = null;
  private phase: SessionPhase = 'preparing';
  private closePromise: Promise<void> | null = null;
  private wakeAdmission: (() => void) | null = null;
  private readonly subscriptions: Unsubscribe[] = [];
  private readonly playerOffs: Unsubscribe[] = [];
  private readonly diagnostics: DiagnosticEntry[] = [];
  private settings: RoomSettings | null = null;
  private authority: AuthorityView | null = null;
  private tree: TreeVersion | null = null;
  private joinedAt: LocalMs | null = null;
  private queuedSnapshot = false;
  private capture: CaptureHandle | null = null;
  private captureOff: Unsubscribe | null = null;
  private captureEnding = false;
  private captureInFlight = false;
  private captureAttempt = 0;
  private captureRequest: CaptureRequest | null = null;
  private reserveIntent = false;
  private takeover: { readonly finish: (result: TakeHostResult) => void } | null = null;
  private voiceState: VoiceState | null = null;
  private offerExpires = 0;
  private microphone: MediaStreamTrack | null;
  private encoderRun: EncoderRun | null = null;
  private encoderStopped = Promise.resolve();
  private suspendTimer: number | null = null;
  private streamId = 0;
  private stream: { epoch: number; id: number; receivedFragment: boolean } | null = null;
  private readonly inits = new Map<Quality, StreamInit>();
  /** The page went through a Page Lifecycle freeze: its media element may not resume by itself. */
  private frozen = false;
  private everReceived = false;
  private quality: Quality | null = null;
  private preference: QualityPreference = 'auto';
  private autoQuality: Quality | null = null;
  private announcer: AnnounceSession | null = null;
  private announcement: string | null = null;
  private announcing = false;
  private announcementStopped = Promise.resolve();
  private lastHandoff: TopologyEvents['handoff-cut'] | null = null;
  private holderSubject: Subject | null = null;

  constructor(private readonly transport: TransportPort, createSocial: SocialModule['createSocial'], private readonly inputs: RoomInputs) {
    this.microphone = inputs.microphone;
    this.clock = createClock({ timers, send: (to, message) => transport.sendControl(to, message) });
    this.topology = createTopology(transport, this.clock);
    this.social = createSocial({ transport, clock: this.clock, timers });
    this.capacity = createCapacityMeter(transport);
    this.player = createPlayer({ timers, clock: this.clock });
  }

  async connect(params: TransportJoinParams, signal: AbortSignal): Promise<void> {
    this.phase = 'joining';
    const abort = (): void => this.lifetime.abort(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    const lifetime = this.lifetime.signal;
    const timeout = timers.setTimeout(() => this.lifetime.abort(new RoomOpenError(this.joinDiagnostic())), SESSION_TIMING.joinTimeoutMs);
    try {
      lifetime.throwIfAborted();
      this.wire();
      await abortable(this.transport.join(params), lifetime);
      lifetime.throwIfAborted();
      const self = this.transport.selfId;
      if (!self) throw new RoomOpenError('room-open-failed');
      this.joinedAt = timers.now();
      this.social.start(self, this.inputs.nickname, this.microphone);
      this.joinVoiceMuted();
      this.topology.start({
        self, nickname: this.inputs.nickname, capabilities: this.inputs.caps,
        founder: this.inputs.settings !== null, settings: this.inputs.settings,
      });
      await abortable(new Promise<void>(resolve => {
        this.wakeAdmission = resolve;
        this.checkAdmission();
      }), lifetime);
      lifetime.throwIfAborted();
      this.phase = 'in-room';
      this.updateMetrics();
    } finally {
      signal.removeEventListener('abort', abort);
      this.wakeAdmission = null;
      timers.clearTimeout(timeout);
    }
  }

  private wire(): void {
    const transport = this.transport;
    const topology = this.topology;
    this.subscriptions.push(
      transport.on('peer-join', () => this.publish()),
      transport.on('peer-ready', peer => {
        topology.handlePeerJoin(peer);
        this.clearDiagnostics(['signaling-manual-recovery', 'peer-connection-error', 'peer-authentication-failed',
          'route-blocked', 'route-unverifiable', 'route-pending'], peer.id);
        this.clearDiagnostics(['signaling-failed']);
        this.checkAdmission();
        this.publish();
      }),
      transport.on('peer-blocked', peer => {
        topology.handlePeerJoin(peer);
        if (this.authority?.holder === peer.id) this.capacity.reset();
        this.publish();
      }),
      transport.on('peer-leave', ({ id }) => {
        topology.handlePeerLeave(id);
        this.clearDiagnostics(['vpn-rtt-high'], id);
        if (this.authority?.holder === id) this.capacity.reset();
        this.publish();
      }),
      transport.on('route', ({ id, verdict }) => {
        if (verdict.status !== 'verified') topology.handleRoute(id, verdict);
        this.publish();
      }),
      transport.on('media-ready', ({ id }) => {
        const peer = transport.peers().find(info => info.id === id);
        if (peer && ready(peer)) topology.handlePeerJoin(peer);
      }),
      transport.on('control', ({ from, message, attachment }) => this.handleControl(from, message, attachment)),
      transport.on('media', ({ from, message }) => topology.handleMedia(from, message)),
      transport.on('drain', ({ id }) => topology.handleDrain(id)),
      transport.on('diagnostic', entry => this.addDiagnostic(entry)),
      transport.on('signaling-restored', () => {
        this.clearDiagnostics(['signaling-unreachable']);
        this.publish();
      }),
      transport.on('recovery', recovery => {
        if (recovery.status === 'manual') this.diagnose('signaling-manual-recovery', recovery.peer, recovery.reason);
      }),
      topology.on('settings', settings => {
        this.settings = settings;
        this.applyTimeline();
        this.checkAdmission();
        this.publish();
      }),
      topology.on('authority', authority => this.updateAuthority(authority)),
      topology.on('become-holder', event => {
        if (event.needsCapture) {
          this.askForCapture({ reason: this.captureEnding ? 'capture-ended' : 'elected', from: null, deadline: event.captureDeadline });
        } else {
          this.captureRequest = null;
          this.startEncoder(event.epoch, event.startAt);
        }
      }),
      topology.on('step-down', () => this.stopEncoder()),
      topology.on('suspend-transmission', () => this.holdEncoder()),
      topology.on('resume-transmission', ({ epoch }) => {
        this.clearSuspendTimer();
        const run = this.encoderRun;
        if (run) for (const init of run.heldInits.splice(0)) this.publishInit(run, init);
        const cut = this.lastHandoff;
        this.startEncoder(epoch, this.streamId === 0 && cut?.epoch === epoch ? cut.cutTs : null);
      }),
      topology.on('handoff-offer', ({ from, deadline }) => {
        this.offerExpires = timers.now() + SESSION_TIMING.handoffAcceptTimeoutMs;
        this.askForCapture({ reason: 'handoff-offer', from, deadline });
      }),
      topology.on('takeover-request', ({ from }) => { void this.passHostTo(from).catch(() => undefined); }),
      topology.on('handoff-cut', cut => {
        this.lastHandoff = cut;
        this.player.scheduleCut(cut.cutTs, { epoch: cut.epoch, streamId: 1 });
      }),
      topology.on('tree', tree => {
        this.tree = tree;
        this.publish();
      }),
      topology.on('diagnostic', entry => this.addDiagnostic(entry)),
      topology.on('stream-init', init => {
        this.quality = init.quality;
        const current = this.stream;
        const known = this.inits.values().next().value;
        if (known && (known.epoch !== init.epoch || known.streamId !== init.streamId)) this.inits.clear();
        this.inits.set(init.quality, init);
        if (current?.epoch !== init.epoch || current.id !== init.streamId) {
          this.stream = { epoch: init.epoch, id: init.streamId, receivedFragment: false };
          // Same holder, new capture inside the epoch (the shared tab ended and was shared again).
          if (current?.epoch === init.epoch && init.streamId > current.id && this.holderSubject) {
            this.notify('stream-restarted', null, this.holderSubject);
          }
        }
        void this.player.appendInit(init).catch(() => this.diagnose('player-stall'));
        this.publish();
      }),
      topology.on('fragment', ({ meta, bytes, holdUntil }) => {
        if (this.authority?.streaming === false) return;
        if (this.stream && this.stream.epoch === meta.key.epoch && this.stream.id === meta.key.streamId && !this.stream.receivedFragment) {
          this.stream.receivedFragment = this.everReceived = true;
          this.publish();
        }
        holdUntil(this.player.appendFragment(meta, bytes));
      }),
      this.clock.on('ready', () => this.publish()),
      this.social.on('chat', item => this.events.emit('chat', item)),
      this.social.on('reaction', item => this.events.emit('reaction', item)),
      this.social.on('system', item => this.events.emit('system', item)),
      this.social.on('voice', item => {
        this.voiceState = item;
        this.events.emit('voice', item);
      }),
      timers.every(SESSION_TIMING.metricsIntervalMs, () => this.updateMetrics()),
    );
    this.wirePlayer();
    const revalidate = (): void => this.topology.revalidateLease();
    const onVisibility = (): void => { if (document.visibilityState === 'visible') revalidate(); };
    const beforeUnload = (): void => this.topology.resign('unload', true);
    const pageHide = (): void => { void this.close('left', null, 'unload'); };
    const onFreeze = (): void => { this.frozen = true; };
    const onResume = (): void => {
      revalidate();
      if (!this.frozen) return;
      // Chrome can leave the video element stuck seeking after a page freeze:
      // the timeline moved on while the page was frozen, so start over with a new MediaSource.
      this.frozen = false;
      this.rebuildPlayer();
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', revalidate);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('freeze', onFreeze);
    document.addEventListener('resume', onResume);
    this.subscriptions.push(
      () => window.removeEventListener('beforeunload', beforeUnload),
      () => window.removeEventListener('pagehide', pageHide),
      () => window.removeEventListener('pageshow', revalidate),
      () => document.removeEventListener('visibilitychange', onVisibility),
      () => document.removeEventListener('freeze', onFreeze),
      () => document.removeEventListener('resume', onResume),
    );
  }

  private wirePlayer(): void {
    this.playerOffs.push(
      this.player.on('health', () => this.publish()),
      this.player.on('quality-advice', ({ suggested }) => {
        if (this.preference === 'auto' && this.settings?.qualities.includes(suggested)) {
          this.autoQuality = suggested;
          this.applyQuality();
        }
      }),
      this.player.on('gap', () => this.diagnose('player-gap')),
      this.player.on('stall', () => this.diagnose('player-stall')),
      this.player.on('quota', () => this.diagnose('player-quota')),
      this.player.on('error', ({ code, message }) => {
        this.diagnose(code, null, message);
        if (code === 'codec-unsupported' || code === 'mse-unsupported') void this.close('failed', code);
      }),
    );
  }

  private handleControl(from: PeerId, message: ControlMessage, attachment: ArrayBuffer | null): void {
    switch (message.t) {
      case 'ping': case 'pong':
        this.clock.handle(from, message);
        break;
      case 'chat': case 'reaction': case 'social-sync-request': case 'social-sync': case 'voice-state':
        this.social.handleControl(from, message);
        break;
      case 'capacity-probe': case 'capacity-ack':
        if (this.capacity.handle(this.topology.authority(), from, message, attachment, timers.now())) this.updateMetrics();
        break;
      case 'announce': case 'lobby-ping': case 'lobby-pong':
        break;
      default:
        this.topology.handleControl(from, message, attachment);
        if (message.t === 'hello') {
          if (from === this.authority?.holder) this.holderSubject = this.subject(from);
          this.publish();
        }
    }
  }

  private joinVoiceMuted(): void {
    if (this.microphone?.readyState !== 'live') return;
    void this.social.setVoice(true).catch(() => undefined);
    this.social.setMuted(true);
  }

  private checkAdmission(): void {
    if (!this.wakeAdmission || !this.settings || !this.authority?.holder) return;
    const { holder } = this.authority;
    const self = this.transport.selfId;
    if (holder === self || (this.authority.config.members.includes(self) &&
        this.transport.peers().some(peer => peer.id === holder && ready(peer)))) {
      this.wakeAdmission();
    }
  }

  private joinDiagnostic(): DiagnosticCode {
    for (const code of ['room-full', 'protocol-mismatch'] as const) {
      if (this.diagnostics.some(entry => entry.code === code)) return code;
    }
    const links = this.transport.peers();
    if (links.some(ready)) return 'join-timeout';
    for (const code of ['mic-permission-denied', 'mic-permission-needed', 'no-vpn-candidates',
      'route-blocked', 'route-unverifiable', 'peer-connection-error', 'peer-authentication-failed'] as const) {
      if (this.diagnostics.some(entry => entry.code === code)) return code;
    }
    const relays = this.transport.metrics?.().relays;
    if (relays?.total && relays.open === 0) return 'signaling-unreachable';
    if (this.diagnostics.some(entry => entry.code === 'signaling-failed')) return 'signaling-failed';
    return 'join-timeout';
  }

  private subject(id: PeerId): Subject {
    return { id, nick: id === this.transport.selfId ? this.inputs.nickname || 'Host'
      : this.topology.memberInfo(id).nick || 'Host' };
  }

  private updateAuthority(next: AuthorityView): void {
    const previous = this.authority;
    const former = this.holderSubject;
    this.authority = next;
    if (next.holder === this.transport.selfId) {
      this.setReserveIntent(false);
      this.takeover?.finish('done');
    }
    const changed = next.epoch !== previous?.epoch || next.holder !== previous.holder;
    if (changed) {
      this.holderSubject = next.holder ? this.subject(next.holder) : null;
      this.capacity.reset();
      this.captureRequest = null;
      this.tree = null;
      this.stream = null;
      this.inits.clear();
      this.quality = this.autoQuality = null;
      this.streamId = 0;
      this.clock.reset();
      if (next.holder === this.transport.selfId) this.clock.becomeReference();
      else if (next.holder) this.clock.follow(next.holder);
      // A manual recovery can meet a different holder with the same epoch and stream IDs.
      if (previous?.holder && (previous.epoch === next.epoch || next.streaming === false)) this.rebuildPlayer();
      else this.applyTimeline();
      this.social.resync();
      if (former && next.holder && (former.id !== next.holder || next.epoch !== previous?.epoch)) {
        const holder = next.holder;
        queueMicrotask(() => {
          if (this.lifetime.signal.aborted || this.authority?.epoch !== next.epoch || this.authority.holder !== holder) return;
          // The same person confirmed again under a new epoch: the stream restarts, the host did not change.
          if (former.id === holder) {
            this.notify('stream-restarted', null, this.subject(holder));
            return;
          }
          const cut = this.lastHandoff;
          this.notify('holder-changed', former, this.subject(holder), cut?.epoch === next.epoch && cut.to === holder);
        });
      }
    } else if (next.streaming === false && previous.streaming !== false) {
      if (this.stream) this.stream.receivedFragment = false;
      this.inits.clear();
      this.quality = this.autoQuality = null;
      this.rebuildPlayer();
    }
    if (this.captureRequest?.reason !== 'handoff-offer' && next.state !== 'holder-awaiting-capture') {
      this.captureRequest = null;
    }
    if (next.state !== 'quorum-lost' && next.state !== 'holder-suspended') {
      this.clearDiagnostics(['quorum-lost', 'manual-recovery-available', 'authority-suspended']);
    }
    if (next.state === 'holder' || next.state === 'follower') this.clearDiagnostics(['no-capable-host', 'holder-lost']);
    if (next.state === 'quorum-lost' && previous?.state !== 'quorum-lost') this.notify('quorum-lost', former, null);
    this.checkAdmission();
    this.publish();
  }

  private notify(kind: BannerEvent['kind'], previous: Subject | null, next: Subject | null, handoff = false): void {
    const at = this.clock.toCommon(timers.now());
    this.events.emit('banner', { kind, previous, next, at, ...(kind === 'holder-changed' ? { handoff } : {}) });
    if (this.authority?.holder !== this.transport.selfId || kind === 'quorum-lost') return;
    const subjects = [previous, next].filter(subject => subject !== null);
    this.social.postSystem({ kind, commonTs: at, epoch: this.authority.epoch, subjects,
      ...(kind === 'holder-changed' ? { handoff } : {}) });
  }

  private rebuildPlayer(): void {
    if (this.lifetime.signal.aborted) return;
    for (const off of this.playerOffs.splice(0)) off();
    this.player.destroy();
    this.player = createPlayer({ timers, clock: this.clock });
    this.wirePlayer();
    if (this.video) this.player.attach(this.video);
    this.applyTimeline();
    for (const init of this.inits.values()) void this.player.appendInit(init).catch(() => this.diagnose('player-stall'));
    const cut = this.lastHandoff;
    if (cut && this.authority && cut.epoch >= this.authority.epoch) this.player.scheduleCut(cut.cutTs, { epoch: cut.epoch, streamId: 1 });
  }

  private applyTimeline(): void {
    if (!this.settings) return;
    const { timelineAnchor, playoutDelayMs } = this.settings;
    this.player.setTimeline(timelineAnchor, MEDIA.liveLatencyMs + playoutDelayMs);
    this.social.setPlayoutDelay(playoutDelayMs);
    this.applyQuality();
  }

  private selectedQuality(): Quality {
    const requested = this.preference === 'auto' ? this.autoQuality : this.preference;
    const qualities = this.settings?.qualities ?? QUALITIES;
    const requestedRank = requested === null ? 0 : QUALITIES.indexOf(requested);
    return QUALITIES.find((quality, rank) => rank >= requestedRank && qualities.includes(quality))
      ?? qualities[0] ?? '480p';
  }

  private applyQuality(): void {
    if (this.preference !== 'auto' && this.settings && !this.settings.qualities.includes(this.preference)) {
      this.preference = 'auto';
    }
    this.topology.setPreferredQuality(this.selectedQuality());
  }

  private updateMetrics(): void {
    if (this.lifetime.signal.aborted || this.joinedAt === null || !this.authority) return;
    const now = timers.now();
    const network = this.transport.metrics?.();
    const peers = network?.peers ?? this.transport.peers();
    const rttMs = Object.fromEntries(peers.flatMap(peer => ready(peer) && peer.rttMs !== null ? [[peer.id, peer.rttMs]] : []));
    this.watchRtt(peers);
    this.topology.setLocalMetrics({
      uploadBps: this.capacity.tick(this.authority, now), downloadBps: null,
      ...(network ? { sentBps: network.uploadBps, receivedBps: network.downloadBps } : {}),
      rttMs, bufferAheadMs: this.player.health.bufferAheadMs, quality: this.selectedQuality(),
      reserveReady: this.reserveIntent || this.capture?.state === 'live', missedFragments: 0, repairedChunks: 0,
      joinedAt: this.clock.toCommon(this.joinedAt),
    });
    if (this.captureRequest?.reason === 'handoff-offer' && !this.currentOffer()) {
      this.captureRequest = null;
    }
    this.publish();
  }

  private watchRtt(peers: readonly TransportPeerInfo[]): void {
    const stale = new Set(this.diagnostics.flatMap(entry => entry.code === 'vpn-rtt-high' && entry.peer ? [entry.peer] : []));
    for (const peer of peers) {
      if (!ready(peer) || peer.route.route !== 'radmin') continue;
      const rtt = peer.rttMs;
      if (rtt === null || (rtt >= VPN_RTT.clearMs && rtt <= VPN_RTT.highMs)) stale.delete(peer.id);
      else if (rtt > VPN_RTT.highMs && !stale.delete(peer.id)) this.diagnose('vpn-rtt-high', peer.id, `${Math.round(rtt)} ms`);
    }
    for (const peer of stale) this.clearDiagnostics(['vpn-rtt-high'], peer);
  }

  private announcementForHolder(): LobbyAnnouncement | null {
    if (this.phase !== 'in-room' || !this.settings?.listed || !this.isHoldingLease()) return null;
    return {
      proto: PROTOCOL_VERSION, code: this.inputs.invite.code, roomName: this.settings.roomName, hostNick: this.inputs.nickname,
      viewers: Math.max(0, (this.authority?.config.members.length ?? 1) - 1),
      hasPassword: this.settings.hasPassword, qualities: this.settings.qualities,
    };
  }

  private updateAnnouncement(): void {
    const announcement = this.announcementForHolder();
    if (!announcement) {
      this.stopAnnouncing();
      return;
    }
    if (this.announcer) {
      const next = JSON.stringify(announcement);
      if (next !== this.announcement) this.announcer.update(announcement);
      this.announcement = next;
      return;
    }
    if (this.announcing) return;
    this.announcing = true;
    void import('../discovery').then(async ({ createDiscovery }) => {
      await this.announcementStopped;
      const current = this.announcementForHolder();
      if (!current) return;
      this.announcer = createDiscovery({ timers }).announce(this.inputs.networks, current, this.microphone);
      this.announcement = JSON.stringify(current);
    }).catch(() => this.diagnose('signaling-failed')).finally(() => { this.announcing = false; });
  }

  private stopAnnouncing(): void {
    if (this.announcer) this.announcementStopped = this.announcer.stop().catch(() => undefined);
    this.announcer = null;
    this.announcement = null;
  }

  private askForCapture(request: CaptureRequest): void {
    this.captureRequest = request;
    this.events.emit('capture-request', request);
    this.publish();
  }

  private currentOffer(): CaptureRequest | null {
    const request = this.captureRequest;
    return request?.reason === 'handoff-offer' && request.from === this.authority?.holder &&
      this.authority.state === 'follower' && timers.now() < this.offerExpires &&
      (!this.clock.ready || request.deadline === null || this.clock.toCommon(timers.now()) < request.deadline)
      ? request : null;
  }

  private watchCapture(): void {
    this.captureOff?.();
    this.captureOff = this.capture?.on('ended', () => {
      const holder = this.authority?.holder === this.transport.selfId;
      // Keep the holder in place and let the room offer another capture.
      this.captureEnding = holder;
      try {
        this.releaseCapture();
      } finally {
        this.captureEnding = false;
      }
      if (holder) this.diagnose('capture-ended', this.transport.selfId);
    }) ?? null;
  }

  private releaseCapture(): void {
    this.captureOff?.();
    this.captureOff = null;
    this.capture?.stop();
    this.capture = null;
    this.stopEncoder();
    this.topology.setCaptureReady(false);
    this.publish();
  }

  private requestCapture(reserve: boolean, options?: ShareOptions): Promise<void> {
    if (!this.inputs.caps.canHost) return Promise.reject('unsupported');
    const request = this.currentOffer();
    const before = this.topology.authority();
    const self = this.transport.selfId;
    const elected = before.holder === self && before.state === 'holder-awaiting-capture';
    if (this.phase !== 'in-room' || this.captureInFlight || this.capture || (!reserve && !request && !elected) ||
        (reserve && before.holder === self)) return Promise.reject('cancelled');
    // No await or module download between this method and the picker.
    const pending = this.inputs.capturePort.requestCapture(options);
    const attempt = ++this.captureAttempt;
    this.captureInFlight = true;
    this.publish();
    return pending.then(capture => {
      const after = this.topology.authority();
      const stillElected = after.epoch === before.epoch && after.holder === self && after.state === 'holder-awaiting-capture' &&
        (!before.captureDeadline || (after.captureDeadline === before.captureDeadline && this.clock.toCommon(timers.now()) < before.captureDeadline));
      const offer = this.currentOffer();
      if (capture.state !== 'live' || this.phase !== 'in-room' || attempt !== this.captureAttempt ||
          (!reserve && !(elected && stillElected) && !(request && offer === request))) {
        capture.stop();
        throw 'cancelled';
      }
      this.capture = capture;
      this.watchCapture();
      this.clearDiagnostics(['capture-ended', 'encoder-error']);
      this.topology.setCaptureReady(true);
      if (offer) {
        this.topology.answerHandoff(true);
        this.captureRequest = null;
      }
    }).finally(() => {
      this.captureInFlight = false;
      this.publish();
    });
  }

  private isHoldingLease(epoch?: number, orSuspended = false): boolean {
    const view = this.topology.authority();
    return view.holder === this.transport.selfId && (epoch === undefined || epoch === view.epoch) &&
      (view.state === 'holder' || view.state === 'holder-handing-off' || view.state === 'holder-awaiting-capture' ||
        (orSuspended && view.state === 'holder-suspended'));
  }

  private startEncoder(epoch: number, startAt: CommonMs | null): void {
    const capture = this.capture;
    if (capture?.state !== 'live' || this.encoderRun || this.lifetime.signal.aborted || !this.isHoldingLease(epoch)) return;
    const run: EncoderRun = { epoch, capture, startAt, encoder: null, streamId: null, subscriptions: [], publishedInit: false, heldInits: [] };
    this.encoderRun = run;
    void this.runEncoder(run);
  }

  private async runEncoder(run: EncoderRun): Promise<void> {
    // A suspended holder keeps encoding: the topology publishes nothing until the lease returns.
    const active = (): boolean => this.encoderRun === run && !this.lifetime.signal.aborted && this.isHoldingLease(run.epoch, true);
    try {
      await this.encoderStopped;
      const { createEncoder } = await import('../media/host');
      if (!active() || !this.settings || run.capture.state !== 'live') return;
      const encoder = run.encoder = createEncoder({ timers });
      const streamId = this.streamId += 1;
      run.streamId = streamId;
      run.subscriptions.push(
        encoder.on('init', init => {
          if (!active()) return;
          if (this.isHoldingLease(run.epoch)) this.publishInit(run, init);
          else run.heldInits.push(init);
        }),
        encoder.on('fragment', fragment => { if (active()) this.topology.publishFragment(fragment); }),
        encoder.on('error', ({ code, message }) => {
          if (active() && encoder.state === 'failed') this.encoderFailed(run, code, message);
        }),
      );
      await encoder.start({ epoch: run.epoch, streamId, qualities: this.settings.qualities,
        capture: run.capture, clock: this.clock.model(), startAt: run.startAt });
    } catch (error) {
      if (active()) this.encoderFailed(run, diagnosticCode(error, 'encoder-error'), error instanceof Error ? error.message : String(error));
    }
  }

  private encoderFailed(run: EncoderRun, code: DiagnosticCode, detail: string | null = null): void {
    if (this.encoderRun !== run) return;
    const settings = this.settings;
    const lower: readonly Quality[] | null = !settings || settings.qualities.length < 2 ? null
      : code === 'encoder-software-only' ? ['480p']
      : code === 'encoder-error' && this.inputs.lowerQualityOnFailure ? settings.qualities.slice(1)
      : null;
    this.diagnose(lower && code === 'encoder-error' ? 'encoder-quality-lowered' : code, null, detail);
    this.stopEncoder();
    if (settings && lower) {
      this.topology.setPlaybackSettings({ ...settings, qualities: lower });
      this.startEncoder(run.epoch, run.startAt);
    } else {
      this.releaseCapture();
    }
  }

  private publishInit(run: EncoderRun, init: StreamInit): void {
    run.publishedInit = true;
    this.topology.publishStreamInit(init);
  }

  private clearSuspendTimer(): void {
    if (this.suspendTimer !== null) timers.clearTimeout(this.suspendTimer);
    this.suspendTimer = null;
  }

  /** A lease that lapses for a moment must not restart the stream. */
  private holdEncoder(): void {
    if (!this.encoderRun || this.suspendTimer !== null) return;
    this.suspendTimer = timers.setTimeout(() => {
      this.suspendTimer = null;
      this.stopEncoder();
    }, SUSPEND_GRACE_MS);
  }

  private stopEncoder(): void {
    this.clearSuspendTimer();
    const run = this.encoderRun;
    this.encoderRun = null;
    if (!run) return;
    if (!run.publishedInit && run.streamId === this.streamId) this.streamId--;
    for (const off of run.subscriptions) off();
    if (run.encoder) this.encoderStopped = run.encoder.stop().catch(() => undefined);
  }

  private streamStatus(): StreamStatus {
    const state = this.authority?.state;
    if (state === 'holder-suspended' || state === 'quorum-lost' || state === 'candidate' ||
        (state === 'no-holder' && this.everReceived)) return 'suspended';
    if (this.authority?.streaming === false || this.authority?.captureDeadline != null || state === 'holder-awaiting-capture') return 'no-stream';
    if (this.stream?.receivedFragment) return 'live';
    if (this.stream || this.encoderRun || state === 'follower') return this.everReceived ? 'switching' : 'starting';
    return 'no-stream';
  }

  private members(): MemberView[] {
    const authority = this.authority;
    const self = this.transport.selfId;
    const peers = new Map(this.transport.peers().map(peer => [peer.id, peer]));
    const ids = new Set([...(authority?.config.members ?? []), ...peers.keys()]);
    if (self) ids.add(self);
    const edges = QUALITIES.flatMap(quality => (this.tree?.trees[quality] ?? []).map(edge => ({ ...edge, quality })));
    const relays = new Set(edges.map(edge => edge.parent));
    return [...ids].map(id => {
      const local = id === self;
      const isHolder = id === authority?.holder;
      const info = this.topology.memberInfo(id);
      const edge = edges.find(candidate => candidate.peer === id && candidate.quality === (local ? this.quality : info.metrics?.quality))
        ?? edges.find(candidate => candidate.peer === id);
      const peer = peers.get(id);
      const reserveReady = !isHolder && (local ? this.reserveIntent || this.capture?.state === 'live' : info.metrics?.reserveReady === true);
      const rank = authority?.succession.indexOf(id) ?? -1;
      return {
        id, nick: (local ? this.inputs.nickname : info.nick) || 'Participante', isSelf: local, isHolder, reserveReady,
        role: isHolder ? 'holder' : reserveReady ? 'reserve' : relays.has(id) ? 'relay' : edge ? 'leaf' : 'unplaced',
        canHost: local ? this.inputs.caps.canHost : info.capabilities?.canHost === true,
        successionRank: rank < 0 ? null : rank, quality: local ? this.quality : edge?.quality ?? null,
        depth: isHolder ? 0 : edge?.depth ?? null, route: peer?.route ?? null, rttMs: peer?.rttMs ?? null,
      };
    });
  }

  snapshot(): RoomSnapshot {
    const settings = this.settings;
    const invite = this.inputs.invite;
    const self = this.transport.selfId || null;
    const capture = this.capture?.state === 'live' ? this.capture : null;
    const holding = self !== null && self === this.authority?.holder;
    const captureSettings = capture?.settings;
    return {
      phase: this.phase,
      room: settings ? {
        name: settings.roomName, code: invite.code, hasPassword: settings.hasPassword, listed: settings.listed,
        inviteLink: formatInviteLink(location.origin, invite), allowTakeover: settings.allowTakeover === true,
      } : null,
      self: { id: self, nick: this.inputs.nickname, capabilities: this.inputs.caps,
        reserve: capture ? holding ? 'promoted' : 'ready' : this.captureInFlight ? 'requesting'
          : this.reserveIntent && !holding ? 'ready' : 'off',
        captureLive: capture !== null,
        ...(captureSettings ? { captureHasAudio: captureSettings.hasAudio,
          captureSystemAudio: captureSettings.hasAudio && captureSettings.systemAudio === true,
          captureWindowAudio: captureSettings.hasAudio && captureSettings.windowAudio === true } : {}) },
      authority: this.authority, members: this.members(),
      playback: { status: this.streamStatus(), health: this.player.health, quality: this.quality, preference: this.preference,
        qualities: settings?.qualities ?? QUALITIES,
        playoutDelayMs: settings?.playoutDelayMs ?? MEDIA.playoutDelayMs,
        clockErrorBoundMs: this.clock.ready ? this.clock.errorBoundMs : null },
      captureRequest: this.captureRequest?.reason === 'handoff-offer' ? this.currentOffer() : this.captureRequest,
      voice: this.voiceState,
      diagnostics: [...this.diagnostics],
    };
  }

  private publish(): void {
    if (this.queuedSnapshot || this.lifetime.signal.aborted) return;
    this.queuedSnapshot = true;
    queueMicrotask(() => {
      this.queuedSnapshot = false;
      if (this.lifetime.signal.aborted) return;
      this.updateAnnouncement();
      this.events.emit('snapshot', this.snapshot());
    });
  }

  diagnose(code: DiagnosticCode, peer: PeerId | null = null, detail: string | null = null): void {
    this.addDiagnostic({ code, peer, detail, at: timers.now() });
  }

  private addDiagnostic(entry: DiagnosticEntry): void {
    const index = this.diagnostics.findIndex(item => item.code === entry.code && item.peer === entry.peer);
    const previous = this.diagnostics[index];
    if (previous && previous.detail === entry.detail && entry.at - previous.at < SESSION_TIMING.metricsIntervalMs) return;
    if (index >= 0) this.diagnostics.splice(index, 1);
    this.diagnostics.push(entry);
    if (this.diagnostics.length > 32) this.diagnostics.shift();
    this.events.emit('diagnostic', entry);
    this.publish();
  }

  private clearDiagnostics(codes: readonly DiagnosticCode[], peer?: PeerId): void {
    for (let i = this.diagnostics.length - 1; i >= 0; i--) {
      const entry = this.diagnostics[i];
      if (entry && codes.includes(entry.code) && (peer === undefined || entry.peer === peer)) this.diagnostics.splice(i, 1);
    }
  }

  attachVideo(video: HTMLVideoElement): void {
    if (this.lifetime.signal.aborted) return;
    this.video = video;
    this.player.attach(video);
  }

  shareTab(options?: ShareOptions): Promise<void> { return this.requestCapture(false, options); }
  private setReserveIntent(on: boolean): void {
    if (this.reserveIntent === on) return;
    this.reserveIntent = on;
    this.topology.setReserve(on);
    this.publish();
  }
  becomeReserve(): Promise<void> {
    if (!this.inputs.caps.canHost) return Promise.reject('unsupported');
    if (this.phase !== 'in-room' || this.authority?.holder === this.transport.selfId) return Promise.reject('cancelled');
    this.setReserveIntent(true);
    return Promise.resolve();
  }
  armReserve(options?: ShareOptions): Promise<void> {
    return this.requestCapture(true, options).then(() => {
      if (this.authority?.holder !== this.transport.selfId) this.setReserveIntent(true);
    });
  }
  stopReserve(): void {
    if (this.authority?.holder === this.transport.selfId) return;
    this.setReserveIntent(false);
    this.captureAttempt++;
    this.releaseCapture();
  }
  takeHost(): Promise<TakeHostResult> {
    const holder = this.authority?.holder;
    if (this.phase !== 'in-room' || this.takeover || !this.inputs.caps.canHost || !this.settings?.allowTakeover ||
        !holder || holder === this.transport.selfId || !this.topology.volunteer()) return Promise.resolve('unavailable');
    return new Promise(resolve => {
      const timeout = timers.setTimeout(() => pending.finish('timeout'), SESSION_TIMING.takeoverTimeoutMs);
      const pending = { finish: (result: TakeHostResult): void => {
        if (this.takeover !== pending) return;
        this.takeover = null;
        timers.clearTimeout(timeout);
        resolve(result);
      } };
      this.takeover = pending;
    });
  }
  setAllowTakeover(allow: boolean): void {
    if (!this.settings || this.authority?.holder !== this.transport.selfId) return;
    this.topology.setPlaybackSettings({ qualities: this.settings.qualities, playoutDelayMs: this.settings.playoutDelayMs,
      allowTakeover: allow });
  }
  async passHostTo(peer: PeerId): Promise<HandoffResult> {
    const capture = this.capture;
    const result = await this.topology.requestHandoff(peer);
    if (result === 'done' && capture && this.capture === capture && this.authority?.holder !== this.transport.selfId) {
      this.releaseCapture();
    }
    return result;
  }
  acceptHost(): void {
    if (!this.currentOffer()) return;
    this.captureAttempt++;
    this.captureRequest = null;
    this.topology.answerHandoff(true);
    this.publish();
  }
  declineHost(): void {
    if (!this.currentOffer()) return;
    this.captureAttempt++;
    this.captureRequest = null;
    this.topology.answerHandoff(false);
    this.publish();
  }
  async stopStreaming(): Promise<void> {
    if (this.authority?.holder !== this.transport.selfId) return;
    this.captureAttempt++;
    this.releaseCapture();
  }
  setQualityPreference(preference: QualityPreference): void {
    this.preference = preference;
    this.applyQuality();
    this.publish();
  }
  setPlayoutDelay(ms: number): void {
    if (!this.settings || !Number.isFinite(ms)) return;
    this.topology.setPlaybackSettings({ qualities: this.settings.qualities, allowTakeover: this.settings.allowTakeover === true,
      playoutDelayMs: Math.max(MEDIA.minPlayoutDelayMs, Math.min(MEDIA.maxPlayoutDelayMs, ms)) });
  }
  sendChat(text: string): void { this.social.sendChat(text); }
  sendReaction(kind: ReactionKind): void { this.social.sendReaction(kind); }
  setVoice(enabled: boolean): Promise<void> { return this.social.setVoice(enabled); }
  setMuted(muted: boolean): void { this.social.setMuted(muted); }
  setDeafened(deafened: boolean): void { this.social.setDeafened(deafened); }
  transcript(): ReturnType<SocialPort['transcript']> { return this.social.transcript(); }
  async forceTakeover(): Promise<void> { this.topology.forceTakeover(); }
  leave(): Promise<void> { return this.close('left', null); }

  close(reason: RoomEvents['closed']['reason'], diagnostic: DiagnosticCode | null, resign: ResignReason = 'stop'): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.phase = reason === 'failed' ? 'failed' : 'leaving';
    this.lifetime.abort(diagnostic ? new RoomOpenError(diagnostic) : undefined);
    this.takeover?.finish('unavailable');
    this.topology.resign(resign, true);
    for (const off of this.subscriptions.splice(0)) off();
    for (const off of this.playerOffs.splice(0)) off();
    this.topology.stop();
    this.releaseCapture();
    this.social.stop();
    if (this.microphone?.readyState === 'live') this.microphone.stop();
    this.microphone = null;
    this.player.destroy();
    this.video = null;
    this.clock.reset();
    this.stopAnnouncing();
    this.closePromise = Promise.allSettled([this.transport.leave(), this.encoderStopped, this.announcementStopped]).then(() => {
      this.phase = 'closed';
      this.events.emit('closed', { reason, diagnostic });
      this.events.clear();
    });
    return this.closePromise;
  }
}
