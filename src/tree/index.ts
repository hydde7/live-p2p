import {
  MEDIA, QUALITIES, SESSION_TIMING as timing, localNow,
  type ClockPort, type ControlMessageOf, type DiagnosticCode, type EncodedFragment, type HandoffResult,
  type ImmutableBytes, type LocalMs, type MediaControlMessage, type PeerId, type PeerMetrics, type PlaybackSettings, type Quality,
  type ResignReason, type RouteVerdict, type SessionMessage, type SessionState, type StreamInit, type TimerPort,
  type TopologyEvents, type TopologyMemberInfo, type TopologyPort, type TopologyStartParams, type TransportPeerInfo, type TransportPort,
  type TreeMessage, type TreeVersion, type Unsubscribe,
} from '../contracts';
import { Authority } from '../host/authority';
import { isMetrics, peerId, quality, uint } from '../host/validation';
import { Distribution } from './distribution';
import { placeTrees, rankSuccessors, validTree, type Viewer } from './placement';

interface TopologyDeps {
  readonly transport: TransportPort;
  readonly clock: ClockPort;
  readonly timers: TimerPort;
}

type MetricsMessage = ControlMessageOf<'metrics'>;
type ParentFailure = NonNullable<MetricsMessage['parentFailure']>;

interface Sample {
  readonly metrics: PeerMetrics;
  readonly epoch: number;
  readonly seq: number;
  readonly health: number;
  readonly delayed: boolean;
}

const runtimeClock = { now: localNow };

function startTicks(tick: () => void): Unsubscribe {
  if (typeof Worker === 'undefined') {
    const handle = globalThis.setInterval(tick, timing.tickMs);
    return () => globalThis.clearInterval(handle);
  }
  const worker = new Worker(new URL('./tick.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = tick;
  return () => worker.terminate();
}

export function createTopology(transport: TransportPort, clock: ClockPort): TopologyPort;
export function createTopology(deps: TopologyDeps): TopologyPort;
export function createTopology(input: TransportPort | TopologyDeps, clock?: ClockPort): TopologyPort {
  if ('transport' in input) return new Topology(input.transport, input.clock, input.timers);
  if (!clock) throw new TypeError('createTopology requires a clock');
  return new Topology(input, clock);
}

class Topology implements TopologyPort {
  private readonly listeners = new Map<keyof TopologyEvents, Set<(payload: unknown) => void>>();
  private readonly peers = new Map<PeerId, TransportPeerInfo>();
  private readonly departed = new Map<PeerId, boolean>();
  private readonly returning = new Map<PeerId, TransportPeerInfo>();
  private readonly samples = new Map<PeerId, Sample>();
  private readonly failedRelays = new Map<PeerId, number>();
  private readonly now: () => LocalMs;
  private host: Authority | null = null;
  private distribution: Distribution | null = null;
  private stopTicks: Unsubscribe | null = null;
  private localMetrics: PeerMetrics | null = null;
  private preference: Quality | null = null;
  private captureReady = false;
  private reserve = false;
  private joinedAt: LocalMs | null = null;
  private lastSampleAt = 0;
  private nextSampleAt = 0;
  private nextTreeAt = 0;
  private metricsSeq = 0;
  private readRate = 0;
  private sentRate = 0;
  private missed = 0;
  private repaired = 0;
  private queueDrops = 0;
  private dirty = true;
  private lastAuthority: TopologyEvents['authority'] | null = null;

  constructor(
    private readonly transport: TransportPort,
    private readonly clock: ClockPort,
    private readonly timers?: TimerPort,
  ) {
    this.now = () => timers ? timers.now() : localNow();
  }

  on<K extends keyof TopologyEvents>(event: K, handler: (payload: TopologyEvents[K]) => void): Unsubscribe {
    const listeners = this.listeners.get(event) ?? new Set();
    this.listeners.set(event, listeners);
    const listener = (payload: unknown) => handler(payload as TopologyEvents[K]);
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  start(params: TopologyStartParams): void {
    if (this.host) return;
    if (params.self !== this.transport.selfId) throw new TypeError('Topology self must be the transport peer id');
    const clockSource = this.timers ?? runtimeClock;
    const hooks = {
      emit: <K extends keyof TopologyEvents>(event: K, data: TopologyEvents[K]) => this.emit(event, data),
      diagnose: (code: DiagnosticCode, peer?: PeerId, detail?: string) => this.emit('diagnostic', {
        at: this.now(), code, peer: peer ?? null, detail: detail ?? null,
      }),
    };
    const host = new Authority(this.transport, this.clock, clockSource, params, {
      ...hooks,
      reachable: peer => this.reachable(peer),
      connected: () => [...this.peers.keys()].filter(peer => this.reachable(peer)),
      departed: peer => this.removePeer(peer),
      snapshot: () => ({ tree: this.distribution?.tree ?? null, streams: this.distribution?.snapshot() ?? {} }),
      restore: (from, state) => this.restore(from, state),
      syncMedia: peer => this.distribution?.syncPeer(peer),
      nextCut: earliest => this.distribution?.getClockCut(earliest) ?? earliest,
      captureChanged: () => this.sendMetrics(),
    });
    const distribution = new Distribution(this.transport, this.clock, clockSource, {
      ...hooks,
      canOriginate: captureTs => host.canOriginate(captureTs),
      acceptsMedia: () => host.acceptsMedia(),
      mediaReady: peer => this.reachable(peer) && this.peers.get(peer)?.mediaReady === true,
      holder: () => host.holder,
      settings: () => host.settings,
      upload: peer => this.samples.get(peer)?.metrics.uploadBps ?? 0,
      parentFailed: (peer, quality) => this.sendMetrics({ peer, quality }),
    });
    this.host = host;
    this.distribution = distribution;
    this.joinedAt = this.lastSampleAt = this.now();
    this.nextSampleAt = this.lastSampleAt + timing.metricsIntervalMs;
    distribution.setQuality(this.preference ?? this.localMetrics?.quality ?? params.settings?.qualities[0] ?? '720p');
    host.setCaptureReady(this.captureReady);
    host.start();
    if (this.host !== host) return;
    for (const peer of this.transport.peers()) this.handlePeerJoin(peer);
    const tick = () => this.tick();
    this.stopTicks = this.timers ? this.timers.every(timing.tickMs, tick) : startTicks(tick);
  }

  stop(): void {
    this.stopTicks?.();
    this.stopTicks = null;
    this.host?.stop();
    this.distribution?.stop();
    this.host = this.distribution = null;
    this.lastAuthority = null;
    this.joinedAt = null;
    this.localMetrics = null;
    this.preference = null;
    this.captureReady = false;
    this.reserve = false;
    this.dirty = true;
    this.metricsSeq = this.nextTreeAt = this.readRate = this.sentRate = this.missed = this.repaired = this.queueDrops = 0;
    this.peers.clear();
    this.departed.clear();
    this.returning.clear();
    this.samples.clear();
    this.failedRelays.clear();
  }

  authority(): TopologyEvents['authority'] {
    return this.host?.authority() ?? {
      state: 'no-holder', epoch: 0, holder: null, captureDeadline: null, succession: [],
      config: { version: 0, members: [] }, reachableMembers: 0, quorum: 1, handoff: null,
    };
  }

  handleControl(from: PeerId, message: SessionMessage | TreeMessage | MediaControlMessage, attachment: ArrayBuffer | null): void {
    if (!this.host || !this.reachable(from) || from === this.transport.selfId || !message) return;
    switch (message.t) {
      case 'metrics':
        this.receiveMetrics(from, message);
        break;
      case 'tree':
        this.receiveTree(from, message.tree);
        break;
      case 'frag': case 'link-tick': case 'have': case 'subscribe': case 'unsubscribe': case 'repair':
      case 'repair-nack': case 'stream-init': case 'init-request':
        this.distribution?.control(from, message, attachment);
        break;
      default:
        this.host.handle(from, message);
    }
  }

  handleMedia(from: PeerId, message: ImmutableBytes): void {
    if (from !== this.transport.selfId && this.reachable(from)) this.distribution?.media(from, message);
  }

  handlePeerJoin(peer: TransportPeerInfo): void {
    if (!this.host || peer.id === this.transport.selfId) return;
    if (this.departed.has(peer.id)) {
      if (this.departed.get(peer.id) && peer.route.status === 'verified' && peer.ready !== false) this.returning.set(peer.id, peer);
      else this.returning.delete(peer.id);
      this.readmitReturning();
      return;
    }
    const verified = this.reachable(peer.id);
    this.peers.set(peer.id, peer);
    this.routeChanged(peer.id, verified);
  }

  handlePeerLeave(peer: PeerId): void {
    const verified = this.reachable(peer);
    this.peers.delete(peer);
    if (this.departed.has(peer)) this.departed.set(peer, true);
    this.returning.delete(peer);
    if (!this.host?.members.includes(peer)) this.samples.delete(peer);
    this.routeChanged(peer, verified);
  }

  handleRoute(peer: PeerId, verdict: RouteVerdict): void {
    const current = this.transport.peers().find(info => info.id === peer) ?? this.peers.get(peer);
    this.handlePeerJoin(current ? { ...current, route: verdict } : { id: peer, mediaReady: false, rttMs: null, route: verdict });
  }

  handleDrain(peer: PeerId): void {
    if (this.reachable(peer)) this.distribution?.peerReady(peer);
  }

  publishStreamInit(init: StreamInit): void { this.distribution?.publishInit(init); }
  publishFragment(fragment: EncodedFragment): void { this.distribution?.publish(fragment); }

  setLocalMetrics(metrics: PeerMetrics): void {
    if (!isMetrics(metrics)) return;
    this.localMetrics = metrics;
    if (this.preference === null) this.distribution?.setQuality(metrics.quality);
  }

  setCaptureReady(ready: boolean): void {
    if (!ready && this.captureReady && this.host?.holder === this.transport.selfId) this.distribution?.captureEnded();
    const changed = this.captureReady !== ready;
    this.captureReady = ready;
    this.host?.setCaptureReady(ready);
    // The succession list is built from the replicated metrics. Without this send a reserve that just became ready
    // waits for the next 2 s sample, and a holder that leaves in that gap hands the capture request to someone else.
    if (changed) this.sendMetrics();
  }

  setReserve(on: boolean): void {
    if (this.reserve === on) return;
    this.reserve = on;
    // Same reason as above: the succession order must not wait for the next sample.
    this.sendMetrics();
  }

  setPreferredQuality(quality: Quality): void {
    if (this.preference === quality) return;
    this.preference = quality;
    this.distribution?.setQuality(quality);
    this.sendMetrics();
  }

  setPlaybackSettings(settings: PlaybackSettings): void { this.host?.setPlaybackSettings(settings); }

  memberInfo(peer: PeerId): TopologyMemberInfo {
    const profile = this.host?.profile(peer);
    return {
      nick: profile?.nick ?? null,
      capabilities: profile?.caps ?? null,
      metrics: this.samples.get(peer)?.metrics ?? null,
    };
  }

  revalidateLease(): void { this.host?.revalidateLease(); }
  requestHandoff(to: PeerId): Promise<HandoffResult> { return this.host?.requestHandoff(to) ?? Promise.resolve('not-holder'); }
  answerHandoff(accept: boolean): void { this.host?.answerHandoff(accept); }
  resign(reason: ResignReason, leaving: boolean): void { this.host?.resign(reason, leaving); }
  volunteer(): boolean { return this.host?.volunteer() ?? false; }
  forceTakeover(): void { this.host?.forceTakeover(); }

  private reachable(peer: PeerId): boolean {
    const info = this.peers.get(peer);
    return !this.departed.has(peer) && (peer === this.transport.selfId || (info?.route.status === 'verified' && info.ready !== false));
  }

  private routeChanged(peer: PeerId, wasVerified: boolean): void {
    if (wasVerified === this.reachable(peer)) return;
    this.dirty = true;
    if (wasVerified) {
      this.host?.peerDisconnected(peer);
      this.distribution?.peerLost(peer);
    } else {
      this.host?.peerConnected(peer);
      this.distribution?.peerReady(peer);
    }
  }

  private removePeer(peer: PeerId): void {
    this.departed.set(peer, false);
    this.peers.delete(peer);
    this.samples.delete(peer);
    this.failedRelays.delete(peer);
    this.dirty = true;
    this.distribution?.peerLost(peer);
  }

  private readmitReturning(): void {
    const host = this.host;
    if (!host) return;
    for (const [id, peer] of this.returning) {
      // Trystero reuses the page's ID. Admit a fresh link only after the old voter has left the configuration.
      if (id === host.holder || host.members.includes(id)) continue;
      this.returning.delete(id);
      this.departed.delete(id);
      host.readmitPeer(id);
      this.handlePeerJoin(peer);
    }
  }

  private emit<K extends keyof TopologyEvents>(event: K, data: TopologyEvents[K]): void {
    if (event === 'settings') this.dirty = true;
    if (event === 'authority') {
      const view = data as TopologyEvents['authority'];
      if (view.epoch !== this.lastAuthority?.epoch || view.holder !== this.lastAuthority?.holder) {
        this.distribution?.setAuthority(view.epoch, view.holder);
        this.nextSampleAt = Math.min(this.nextSampleAt, this.now());
        this.dirty = true;
      }
      if (view.config !== this.lastAuthority?.config || view.reachableMembers !== this.lastAuthority?.reachableMembers) {
        this.dirty = true;
      }
      this.lastAuthority = view;
    }
    for (const listener of this.listeners.get(event) ?? []) listener(data);
  }

  private restore(from: PeerId, state: SessionState): void {
    if (state.tree) this.receiveTree(from, state.tree);
    this.distribution?.restoreStreams(state.streams);
  }

  private receiveTree(from: PeerId, tree: TreeVersion): void {
    const host = this.host;
    if (!host || from !== host.holder || from === this.transport.selfId || !tree || tree.epoch !== host.epoch ||
      !validTree(tree, from, host.members)) return;
    this.distribution?.setTree(tree);
    if (this.distribution?.tree === tree) host.setSuccession(tree.succession);
  }

  private sendMetrics(parentFailure?: ParentFailure): void {
    const host = this.host;
    if (!host?.epoch || this.joinedAt === null || this.departed.has(this.transport.selfId)) return;
    const supplied = this.localMetrics;
    const rttMs = Object.assign(Object.create(null) as Record<string, number>, supplied?.rttMs);
    for (const peer of this.peers.values()) {
      if (this.reachable(peer.id) && peer.rttMs !== null && Number.isFinite(peer.rttMs)) rttMs[peer.id] = peer.rttMs;
    }
    const metrics: PeerMetrics = {
      uploadBps: supplied?.uploadBps ?? null,
      sentBps: supplied?.sentBps ?? this.sentRate,
      downloadBps: supplied?.downloadBps ?? null,
      receivedBps: supplied?.receivedBps ?? this.readRate,
      rttMs,
      bufferAheadMs: supplied?.bufferAheadMs ?? 0,
      quality: this.preference ?? supplied?.quality ?? host.settings?.qualities[0] ?? '720p',
      reserveReady: host.hasLocalCapture() || (this.reserve && host.holder !== this.transport.selfId),
      captureReady: host.hasLocalCapture(),
      missedFragments: Math.max(this.missed, supplied?.missedFragments ?? 0),
      repairedChunks: Math.max(this.repaired, supplied?.repairedChunks ?? 0),
      queueDrops: Math.max(this.queueDrops, supplied?.queueDrops ?? 0),
      joinedAt: supplied?.joinedAt ?? this.clock.toCommon(this.joinedAt),
    };
    const message: MetricsMessage = { t: 'metrics', epoch: host.epoch, seq: ++this.metricsSeq, metrics,
      ...(parentFailure ? { parentFailure } : {}) };
    this.receiveMetrics(this.transport.selfId, message);
    this.transport.sendControl('all', message);
  }

  private receiveMetrics(from: PeerId, message: MetricsMessage): void {
    const host = this.host;
    const { epoch, metrics, parentFailure, seq = 0 } = message;
    if (!host?.epoch || epoch !== host.epoch || !isMetrics(metrics) || !uint(seq)) return;
    const old = this.samples.get(from);
    if (old?.epoch === epoch && old.seq && old.seq >= seq) return;
    host.notePresence(from);
    const missed = metrics.missedFragments > (old?.metrics.missedFragments ?? metrics.missedFragments);
    const warmed = this.clock.toCommon(this.now()) - metrics.joinedAt >= 2 * timing.metricsIntervalMs;
    const low = metrics.bufferAheadMs < MEDIA.fragmentDurationMs / 2 &&
      (metrics.bufferAheadMs > 0 || (warmed && (metrics.receivedBps ?? 0) > 0));
    const troubled = missed || (metrics.queueDrops ?? 0) > 0;
    const previousHealth = old?.health ?? 0;
    const health = troubled ? -2 : low ? Math.max(-2, Math.min(previousHealth, 0) - 1)
      : Math.min(2, Math.max(previousHealth, 0) + 1);
    const delayed = health === -2 || (health < 2 && old?.delayed === true);
    this.samples.set(from, { metrics, seq, epoch, health, delayed });
    // Declaring oneself a reserve and getting the capture ready both move the member in the succession list.
    const reserveChanged = !old || old.metrics.reserveReady !== metrics.reserveReady ||
      (old.metrics.captureReady === true) !== (metrics.captureReady === true);
    if (reserveChanged || old.metrics.quality !== metrics.quality ||
      old.metrics.uploadBps !== metrics.uploadBps || old.metrics.downloadBps !== metrics.downloadBps ||
      old.delayed !== delayed) this.dirty = true;
    // A viewer that just became a ready reserve moves to the front of the replicated succession list. Do not wait
    // for the next 100 ms tick: a holder that closes in that gap would hand the capture request to someone else.
    if (old && from !== this.transport.selfId && reserveChanged) this.rebalanceNow();
    if (!parentFailure || !peerId(parentFailure.peer) || !quality(parentFailure.quality) || parentFailure.peer === host.holder) return;
    const edge = this.distribution?.tree?.trees[parentFailure.quality]?.find(edge => edge.peer === from);
    if (edge?.parent !== parentFailure.peer && edge?.backup !== parentFailure.peer) return;
    this.failedRelays.set(parentFailure.peer, this.now() + timing.treeRebalanceMs);
    this.dirty = true;
  }

  private tick(): void {
    const host = this.host;
    const distribution = this.distribution;
    if (!host || !distribution) return;
    for (const current of this.transport.peers()) {
      const peer = this.peers.get(current.id);
      if (peer && (peer.mediaReady !== current.mediaReady || peer.rttMs !== current.rttMs)) {
        this.peers.set(current.id, { ...peer, mediaReady: current.mediaReady, rttMs: current.rttMs });
      }
    }
    host.tick();
    if (this.host !== host) return;
    this.readmitReturning();
    const now = this.now();
    if (now >= this.nextSampleAt) {
      const elapsed = now - this.lastSampleAt;
      if (elapsed >= timing.metricsIntervalMs) {
        const traffic = distribution.readTraffic();
        this.sentRate = traffic.uploadedBytes * 8000 / elapsed;
        this.readRate = traffic.downloadedBytes * 8000 / elapsed;
        this.queueDrops = traffic.dropped;
        this.missed = traffic.missed;
        this.repaired = traffic.repaired;
        this.lastSampleAt = now;
      }
      this.nextSampleAt = this.lastSampleAt + timing.metricsIntervalMs;
      this.sendMetrics();
    }
    if (host.isLeader() && !host.authority().handoff?.cutTs && (this.dirty || now >= this.nextTreeAt)) {
      this.rebalance(host, distribution, now);
    }
    distribution.tick();
  }

  private rebalanceNow(): void {
    const host = this.host;
    const distribution = this.distribution;
    if (host && distribution && this.dirty && host.isLeader() && !host.authority().handoff?.cutTs) {
      this.rebalance(host, distribution, this.now());
    }
  }

  private rebalance(host: Authority, distribution: Distribution, now: LocalMs): void {
    const settings = host.settings;
    const holder = host.holder;
    if (!settings || !holder) return;
    for (const [id, until] of this.failedRelays) if (now >= until) this.failedRelays.delete(id);
    const viewers: Viewer[] = host.members.map(id => {
      const sample = this.samples.get(id);
      return {
        id, metrics: sample?.metrics ?? null,
        delayed: sample?.delayed === true || this.failedRelays.has(id),
      };
    });
    const successors = rankSuccessors(viewers.filter(viewer =>
      viewer.id !== holder && !this.departed.has(viewer.id) && host.canHost(viewer.id)));
    const previous = distribution.tree;
    const tree = placeTrees({
      holder, epoch: host.epoch, version: (previous?.version ?? 0) + 1, now: this.clock.toCommon(now),
      quality: QUALITIES.filter(q => settings.qualities.includes(q)),
      viewers: viewers.filter(viewer => this.reachable(viewer.id)), succession: successors, previous,
    });
    this.dirty = false;
    this.nextTreeAt = now + timing.treeRebalanceMs;
    this.transport.sendControl('all', { t: 'tree', tree });
    distribution.setTree(tree);
    host.setSuccession(tree.succession);
  }
}
