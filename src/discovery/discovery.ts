// Seekers join `passive`, so they only connect to hosts and never to each other.
import { LOBBY_LIMITS } from '../contracts';
import type {
  AnnounceSession,
  BrowseEvents,
  BrowseSession,
  BrowseState,
  BrowseStatus,
  DiagnosticCode,
  DiscoveryPort,
  LobbyAnnouncement,
  LobbyNetwork,
  PeerId,
  TimerPort,
  Unsubscribe,
} from '../contracts';
import { createEmitter } from '../net/emitter';
import { createPeerRoom } from '../net/peer-room';
import type { PeerRoom, PeerRoomEnvironment } from '../net/peer-room';
import { probeLocalCandidates, queryMicPermission } from '../net/probe';
import type { MicPermission } from '../net/probe';
import { deriveLobbyJoinParams, normalizeNetworkName } from '../net/secrets';
import { ANNOUNCE_REFRESH_MS, RoomBook, parseAnnouncement } from './lobby';

export interface DiscoveryEnvironment extends PeerRoomEnvironment {
  readonly probe?: boolean;
  readonly micPermission?: () => Promise<MicPermission>;
}

const EXPIRE_CHECK_MS = 5000;
const AUTO_LOBBY: LobbyNetwork = { name: 'live-p2p/local', password: '' };
const MIN_PONG_INTERVAL_MS = 200;
const ROUTE_DIAGNOSTICS: readonly DiagnosticCode[] = ['route-unverifiable', 'route-blocked'];
const BROWSE_DIAGNOSTICS: ReadonlySet<DiagnosticCode> = new Set<DiagnosticCode>([
  'mic-permission-needed',
  'mic-permission-denied',
  'no-vpn-candidates',
  'signaling-unreachable',
  'signaling-failed',
  'route-unverifiable',
  'route-blocked',
]);

/** Bound native allocations across lobbies, including PCs that Trystero has yet to connect. */
function limitBrowserConnections(Base: typeof RTCPeerConnection, timers: TimerPort, limit: number, expireProbes: boolean) {
  const open = new Map<RTCPeerConnection, { timer: number | null; onTimeout?: () => void }>();
  let closed = false;
  const release = (pc: RTCPeerConnection): void => {
    const entry = open.get(pc);
    if (entry?.timer != null) timers.clearTimeout(entry.timer);
    open.delete(pc);
  };
  const setVerified = (pc: RTCPeerConnection, verified: boolean): void => {
    const entry = open.get(pc);
    if (!entry || !expireProbes) return;
    if (verified) {
      if (entry.timer !== null) timers.clearTimeout(entry.timer);
      entry.timer = null;
    } else if (entry.timer === null) {
      entry.timer = timers.setTimeout(() => {
        pc.close();
        entry.onTimeout?.();
        // Trystero also watches for a closed connection during signaling.
        pc.dispatchEvent(new Event('connectionstatechange'));
      }, LOBBY_LIMITS.verifyTimeoutMs);
    }
  };
  class LimitedConnection extends Base {
    constructor(configuration?: RTCConfiguration) {
      if (closed || open.size >= limit) {
        throw new DOMException('Discovery connection limit reached', 'QuotaExceededError');
      }
      super(configuration);
      open.set(this, { timer: null });
      setVerified(this, false);
      this.addEventListener('connectionstatechange', () => {
        if (this.connectionState === 'closed') release(this);
      });
    }

    override close(): void {
      super.close();
      release(this);
    }
  }
  return {
    PeerConnection: LimitedConnection,
    setVerified,
    onTimeout(pc: RTCPeerConnection, fn: () => void) {
      const entry = open.get(pc);
      if (entry) entry.onTimeout = fn;
    },
    close() {
      closed = true;
      for (const pc of open.keys()) pc.close();
    },
  };
}

export function uniqueNetworks(networks: readonly LobbyNetwork[]): LobbyNetwork[] {
  const seen = new Set<string>();
  const out: LobbyNetwork[] = [];
  for (const network of networks) {
    const name = normalizeNetworkName(network.name);
    if (!name) continue;
    const key = `${name}\u0000${network.password}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, password: network.password });
  }
  return out;
}

export function createDiscoveryWith(deps: { readonly timers: TimerPort }, env: DiscoveryEnvironment): DiscoveryPort {
  const { timers } = deps;
  const now = (): number => timers.now() as number;
  const permissionFor = async (track?: MediaStreamTrack | null): Promise<MicPermission> => {
    if (track?.kind === 'audio' && track.readyState === 'live') return 'granted';
    return (env.micPermission ?? queryMicPermission)();
  };

  function browse(networks: readonly LobbyNetwork[], microphone?: MediaStreamTrack | null): BrowseSession {
    const automatic = networks.length === 0;
    const events = createEmitter<BrowseEvents>();
    const book = new RoomBook();
    const diagnostics = new Set<DiagnosticCode>();
    const unverified = new Map<string, number>();
    const probes = new Map<string, { t1: number; pending: boolean }>();
    const recentPings: number[] = [];
    let connections: ReturnType<typeof limitBrowserConnections> | null = null;
    let status: BrowseStatus = 'deriving';
    let visible = true;
    let generation = 0;
    let explicitlyStopped = false;
    let rooms: { readonly scope: string; readonly room: PeerRoom; readonly dispose: Unsubscribe[] }[] = [];
    let timersToClear: number[] = [];
    let loops: Unsubscribe[] = [];
    let idleTimer: number | null = null;
    let halting: Promise<void> | null = null;
    let probeController: AbortController | null = null;
    const canPing = (): boolean => visible && (typeof document === 'undefined' || document.visibilityState === 'visible');

    const state = (): BrowseState => ({ status, unverifiedHosts: unverified.size, diagnostics: [...diagnostics] });
    const publishState = (): void => events.emit('state', state());
    const setStatus = (next: BrowseStatus): void => {
      if (status === next) return;
      status = next;
      publishState();
    };

    const emitDiff = (): void => {
      const gen = generation;
      const diff = book.diff(now());
      for (const lost of diff.lost) {
        if (gen !== generation) return;
        events.emit('room-lost', lost);
      }
      for (const room of diff.changed) {
        if (gen !== generation) return;
        events.emit('room', room);
      }
      if (diff.changed.length && status === 'searching') setStatus('ready');
    };

    const updateRouteDiagnostics = (): void => {
      const before = diagnostics.size;
      if (unverified.size === 0) for (const code of ROUTE_DIAGNOSTICS) diagnostics.delete(code);
      if (diagnostics.size !== before) publishState();
    };

    const markUnverified = (key: string): void => {
      if (automatic) return; // Hosts outside the local routes are expected in shared rendezvous.
      unverified.delete(key);
      unverified.set(key, now());
      if (unverified.size > LOBBY_LIMITS.maxBrowseConnections) {
        const oldest = unverified.keys().next().value;
        if (oldest !== undefined) unverified.delete(oldest);
      }
      publishState();
    };

    const ping = (room: PeerRoom, id: PeerId, key: string): void => {
      if (!canPing()) return;
      const t1 = now();
      const previous = probes.get(key);
      if (previous && t1 - previous.t1 < LOBBY_LIMITS.pingIntervalMs) return;
      while (recentPings[0] !== undefined && t1 - recentPings[0] >= LOBBY_LIMITS.pingIntervalMs) recentPings.shift();
      // Budget across all configured lobbies. Fast pongs or disconnects must not refill it early.
      if (recentPings.length >= LOBBY_LIMITS.maxListedHosts) return;
      if (room.send('lobby', id, { t: 'lobby-ping', t1 })) {
        recentPings.push(t1);
        probes.set(key, { t1, pending: true });
      }
    };

    const pingAll = (): void => {
      if (!canPing()) return;
      const candidates: { room: PeerRoom; id: PeerId; key: string }[] = [];
      for (const { scope, room } of rooms) {
        for (const peer of room.peers()) {
          const key = `${scope}|${peer.id}`;
          if (peer.allowed() && book.has(key)) candidates.push({ room, id: peer.id, key });
        }
      }
      candidates.sort((a, b) => (probes.get(a.key)?.t1 ?? 0) - (probes.get(b.key)?.t1 ?? 0));
      for (const candidate of candidates) ping(candidate.room, candidate.id, candidate.key);
    };

    const touch = (): void => {
      if (idleTimer !== null) timers.clearTimeout(idleTimer);
      idleTimer = null;
      if (automatic && canPing()) return;
      idleTimer = timers.setTimeout(() => {
        idleTimer = null;
        void halt();
      }, LOBBY_LIMITS.idleLeaveMs);
    };

    const wire = (network: string, scope: string, room: PeerRoom, budget: ReturnType<typeof limitBrowserConnections>): Unsubscribe[] => [
      room.on('peer-join', (peer) => {
        budget.onTimeout(peer.pc, () => {
          if (automatic) return;
          diagnostics.add('route-unverifiable');
          markUnverified(`${scope}|${peer.id}`);
        });
      }),
      room.on('authorization', ({ peer, allowed }) => {
        const key = `${scope}|${peer.id}`;
        budget.setVerified(peer.pc, allowed);
        if (allowed) {
          const removed = unverified.delete(key);
          const signalingRecovered = diagnostics.delete('signaling-failed');
          updateRouteDiagnostics();
          if (removed || signalingRecovered) publishState();
          return;
        }
        probes.delete(key);
        if (book.has(key)) {
          book.remove(key);
          emitDiff();
        }
      }),
      room.on('unverified', ({ peer }) => {
        markUnverified(`${scope}|${peer.id}`);
      }),
      room.on('peer-leave', ({ id }) => {
        const key = `${scope}|${id}`;
        probes.delete(key);
        if (book.has(key)) {
          book.remove(key);
          emitDiff();
        }
      }),
      room.on('control', ({ from, message }) => {
        const peer = room.peer(from);
        if (!peer?.allowed() || !peer.verdict.route) return;
        const key = `${scope}|${from}`;
        if (message.t === 'announce') {
          const announcement = parseAnnouncement(message.room);
          if (!announcement) return;
          book.announce(key, network, peer.verdict.route, announcement, now());
          if (book.needsPing(key)) ping(room, from, key);
          emitDiff();
        } else if (message.t === 'lobby-pong') {
          const probe = probes.get(key);
          const receivedAt = now();
          if (!probe?.pending || probe.t1 !== message.t1 || receivedAt - probe.t1 >= LOBBY_LIMITS.pingIntervalMs) return;
          probe.pending = false;
          book.rtt(key, receivedAt - probe.t1);
          emitDiff();
        }
      }),
      room.on('diagnostic', (entry) => {
        if (automatic && entry.peer !== null) return;
        if (!BROWSE_DIAGNOSTICS.has(entry.code) || diagnostics.has(entry.code)) return;
        diagnostics.add(entry.code);
        publishState();
      }),
      room.on('signaling-restored', () => {
        if (diagnostics.delete('signaling-unreachable')) publishState();
      }),
    ];

    const probe = async (gen: number, PeerConnection: typeof RTCPeerConnection, signal: AbortSignal): Promise<void> => {
      try {
        const report = await probeLocalCandidates(timers, PeerConnection, signal, undefined, env.localKinds?.().includes('private'));
        if (gen !== generation || report.keptLocal > 0) return;
        diagnostics.add('no-vpn-candidates');
        publishState();
      } catch {
        // The probe is optional. A lobby can report its own errors.
      }
    };

    const start = async (): Promise<void> => {
      const gen = ++generation;
      setStatus('deriving');
      await halting;
      if (gen !== generation) return;
      const list = uniqueNetworks(automatic ? [AUTO_LOBBY] : networks);
      if (!list.length) {
        setStatus('error');
        return;
      }
      diagnostics.clear();
      let derived: { network: string; roomId: string; password: string }[];
      try {
        const permission = await permissionFor(microphone);
        if (gen !== generation) return;
        if (permission !== 'granted') {
          diagnostics.add(permission === 'denied' ? 'mic-permission-denied' : 'mic-permission-needed');
          setStatus('error');
          return;
        }
        derived = await Promise.all(list.map(async (network) => ({ network: network.name, ...(await deriveLobbyJoinParams(network)) })));
      } catch {
        if (gen === generation) setStatus('error');
        return;
      }
      if (gen !== generation) return;
      const budget = limitBrowserConnections(env.PeerConnection, timers, LOBBY_LIMITS.maxBrowseConnections, true);
      connections = budget;
      const browseEnv = { ...env, PeerConnection: budget.PeerConnection };
      if (env.probe !== false) {
        probeController = new AbortController();
        void probe(gen, budget.PeerConnection, probeController.signal);
      }
      for (const { network, roomId, password } of derived) {
        try {
          const room = createPeerRoom({
            timers, env: browseEnv, roomId, password, passive: true,
            maxUsers: 1 + LOBBY_LIMITS.maxBrowseConnections, categories: ['lobby'],
          });
          rooms.push({ scope: roomId, room, dispose: wire(network, roomId, room, budget) });
        } catch {
          continue; // other configured networks may still be reachable
        }
      }
      if (!rooms.length) {
        await halt('error');
        return;
      }
      touch();
      loops = [
        timers.every(LOBBY_LIMITS.pingIntervalMs, pingAll),
        timers.every(EXPIRE_CHECK_MS, () => {
          emitDiff();
          for (const key of probes.keys()) if (!book.has(key)) probes.delete(key);
          const size = unverified.size;
          for (const [key, at] of unverified) {
            if (now() - at >= LOBBY_LIMITS.verifyTimeoutMs) unverified.delete(key);
          }
          if (size !== unverified.size) {
            updateRouteDiagnostics();
            publishState();
          }
        }),
      ];
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', pingAll);
        loops.push(() => document.removeEventListener('visibilitychange', pingAll));
      }
      timersToClear.push(
        timers.setTimeout(() => {
          if (gen === generation && status === 'searching') setStatus('ready');
        }, LOBBY_LIMITS.verifyTimeoutMs),
      );
      setStatus('searching');
      if (gen !== generation) return;
      const results = await Promise.allSettled(rooms.map(({ room }) => room.ready));
      if (gen === generation && results.every((result) => result.status === 'rejected')) await halt('error');
    };

    const halt = (next: 'stopped' | 'error' = 'stopped'): Promise<void> => {
      const gen = ++generation;
      probeController?.abort();
      probeController = null;
      const leaving = rooms;
      rooms = [];
      const budget = connections;
      connections = null;
      for (const stop of loops) stop();
      loops = [];
      for (const timer of timersToClear) timers.clearTimeout(timer);
      timersToClear = [];
      if (idleTimer !== null) timers.clearTimeout(idleTimer);
      idleTimer = null;
      for (const { dispose } of leaving) for (const fn of dispose) fn();
      // Shut down pending native connections even if the vendor's leave is still in progress.
      budget?.close();
      const pending = Promise.all([halting, ...leaving.map(({ room }) => room.leave())]).then(() => undefined);
      halting = pending;
      const changed = status !== next;
      status = next;
      const cleared = book.clear();
      probes.clear();
      recentPings.length = 0;
      unverified.clear();
      for (const code of ROUTE_DIAGNOSTICS) diagnostics.delete(code);
      for (const lost of cleared.lost) {
        if (gen !== generation) return pending;
        events.emit('room-lost', lost);
      }
      if (changed && gen === generation) publishState();
      return pending;
    };

    void start();

    return {
      on: events.on,
      get state() {
        return state();
      },
      setVisible(next: boolean) {
        visible = next;
        if (status === 'ready' || status === 'searching') {
          if (next || automatic) touch();
          if (next) pingAll();
        } else if (next && automatic && !explicitlyStopped && status === 'stopped') {
          void start();
        }
      },
      refresh() {
        if (explicitlyStopped) return;
        if (status === 'stopped' || status === 'error') {
          void start();
          return;
        }
        if (status === 'ready' || status === 'searching') {
          touch();
          pingAll();
        }
      },
      async stop() {
        if (explicitlyStopped) {
          await halting;
          return;
        }
        explicitlyStopped = true;
        await halt();
        events.clear();
      },
    };
  }

  function announce(networks: readonly LobbyNetwork[], announcement: LobbyAnnouncement, microphone?: MediaStreamTrack | null): AnnounceSession {
    const initial = parseAnnouncement(announcement);
    if (!initial) throw new TypeError('Invalid lobby announcement');
    let current = initial;
    let stopped = false;
    let stopping: Promise<void> | null = null;
    const rooms: { room: PeerRoom; dispose: Unsubscribe[] }[] = [];
    const automatic = networks.length === 0;
    const connections = limitBrowserConnections(env.PeerConnection, timers, LOBBY_LIMITS.maxHostConnections, automatic);
    const announceEnv = { ...env, PeerConnection: connections.PeerConnection };

    const sendAll = (): void => {
      for (const { room } of rooms) room.send('lobby', 'all', { t: 'announce', room: current });
    };

    const wire = (room: PeerRoom): Unsubscribe[] => {
      const lastPong = new Map<PeerId, number>();
      return [
        room.on('authorization', ({ peer, allowed }) => {
          connections.setVerified(peer.pc, allowed);
          if (allowed) room.send('lobby', peer.id, { t: 'announce', room: current });
        }),
        room.on('control', ({ from, message }) => {
          if (message.t !== 'lobby-ping' || typeof message.t1 !== 'number' || !Number.isFinite(message.t1)) return;
          const last = lastPong.get(from);
          const at = now();
          if (last !== undefined && at - last < MIN_PONG_INTERVAL_MS) return;
          lastPong.set(from, at);
          room.send('lobby', from, { t: 'lobby-pong', t1: message.t1 });
        }),
        room.on('peer-leave', ({ id }) => lastPong.delete(id)),
      ];
    };

    let refreshLoop: Unsubscribe | null = null;
    void (async () => {
      if (await permissionFor(microphone) !== 'granted' || stopped) return;
      const list = uniqueNetworks(automatic ? [AUTO_LOBBY] : networks);
      const derived = await Promise.all(list.map((network) => deriveLobbyJoinParams(network)));
      if (stopped || !derived.length) return;
      for (const { roomId, password } of derived) {
        try {
          const room = createPeerRoom({
            timers, env: announceEnv, roomId, password, passive: false,
            maxUsers: 1 + LOBBY_LIMITS.maxHostConnections, categories: ['lobby'],
          });
          rooms.push({ room, dispose: wire(room) });
        } catch {
          continue;
        }
      }
      if (rooms.length) refreshLoop = timers.every(ANNOUNCE_REFRESH_MS, sendAll);
    })().catch(() => undefined);

    return {
      update(next: LobbyAnnouncement) {
        const parsed = parseAnnouncement(next);
        if (!parsed) throw new TypeError('Invalid lobby announcement');
        current = parsed;
        sendAll();
      },
      stop() {
        if (stopping) return stopping;
        stopped = true;
        refreshLoop?.();
        const leaving = rooms.splice(0);
        for (const { dispose } of leaving) for (const fn of dispose) fn();
        connections.close();
        stopping = Promise.all(leaving.map(({ room }) => room.leave())).then(() => undefined);
        return stopping;
      },
    };
  }

  return { browse, announce };
}
