/**
 * Authorization requires a current pair from the SCTP ICE transport. A redacted peer-reflexive
 * candidate can be completed only by a fresh selected-pair report from the same ICE generation.
 */
import type { DurationMs, RouteKind, RouteStatus, RouteVerdict, TimerPort } from '../contracts';
import { LOCAL_ADDRESS_KINDS, bundledIceDescription, classifyAddress, isVpnKind, localRoute, normalizeAddress, parseCandidateLine, vpnCandidateLines } from './vpn';

interface CandidateView {
  readonly address: string | null;
  readonly port: number | null;
  readonly protocol: string | null;
  readonly type: string | null;
  readonly foundation: string | null;
  readonly priority: number | null;
}

interface ActivePair {
  readonly transport: RTCIceTransport;
  readonly local: CandidateView;
  readonly remote: CandidateView;
  readonly key: string;
}

type StatRecord = Readonly<Record<string, unknown>>;

const statText = (stat: StatRecord | undefined, key: string): string | null => {
  const value = stat?.[key];
  return typeof value === 'string' ? value : null;
};

const statNumber = (stat: StatRecord | undefined, key: string): number | null => {
  const value = stat?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

const STATS_PROOF_MS = 3000;
const RTT_WINDOW = 5;

const matchesCandidate = (candidate: CandidateView, stat: StatRecord): boolean =>
  normalizeAddress(statText(stat, 'address') ?? statText(stat, 'ip')) === candidate.address &&
  statNumber(stat, 'port') === candidate.port && statText(stat, 'protocol') === candidate.protocol;

interface PairStats {
  readonly transport: StatRecord;
  readonly pair: StatRecord;
  readonly remote: StatRecord;
}

const obscuredReflexive = (candidate: CandidateView): boolean => candidate.type === 'prflx' && !!candidate.foundation && candidate.priority !== null &&
  (!candidate.address || candidate.address === 'redacted-ip.invalid' || candidate.address === 'redacted-literal.invalid');

const matchesObscuredCandidate = (candidate: CandidateView, stat: StatRecord): boolean =>
  stat['type'] === 'remote-candidate' && candidate.port === statNumber(stat, 'port') && candidate.protocol === statText(stat, 'protocol') &&
  candidate.foundation === statText(stat, 'foundation') && candidate.priority === statNumber(stat, 'priority') &&
  candidate.type === statText(stat, 'candidateType');

async function readPairStats(pc: RTCPeerConnection, active: ActivePair): Promise<PairStats | null> {
  const report = await pc.getStats();
  const matches: PairStats[] = [];
  const obscured = obscuredReflexive(active.remote);
  let transports = 0;
  let remoteCandidates = 0;
  report.forEach((transport: StatRecord) => {
    if (obscured && matchesObscuredCandidate(active.remote, transport)) remoteCandidates += 1;
    if (transport['type'] !== 'transport') return;
    transports += 1;
    const pair = report.get(statText(transport, 'selectedCandidatePairId') ?? '') as StatRecord | undefined;
    if (!pair || pair['transportId'] !== transport['id']) return;
    const local = report.get(statText(pair, 'localCandidateId') ?? '') as StatRecord | undefined;
    const remote = report.get(statText(pair, 'remoteCandidateId') ?? '') as StatRecord | undefined;
    if (!local || !remote || local['transportId'] !== transport['id'] || remote['transportId'] !== transport['id']) return;
    if (!matchesCandidate(active.local, local)) return;
    const remoteMatches = obscured ? matchesObscuredCandidate(active.remote, remote) : matchesCandidate(active.remote, remote);
    if (remoteMatches) matches.push({ transport, pair, remote });
  });
  // A redacted candidate cannot be used to distinguish the SCTP transport from a separate RTP transport.
  if (obscured && (transports !== 1 || remoteCandidates !== 1)) return null;
  return matches.length === 1 ? matches[0] ?? null : null;
}

function provedRemote(
  pc: RTCPeerConnection, active: ActivePair, stats: PairStats, observedAt: number, minChanges: number, now: number, allowLan: boolean,
): { readonly address: string; readonly timestamp: number; readonly localUfrag: string; readonly remoteUfrag: string } | null {
  const count = statNumber(stats.transport, 'selectedCandidatePairChanges');
  const timestamp = statNumber(stats.transport, 'timestamp');
  if (count === null || !Number.isSafeInteger(count) || count < minChanges ||
    timestamp === null || timestamp <= observedAt || timestamp > now || now - timestamp >= STATS_PROOF_MS) return null;
  const localIce = bundledIceDescription(pc.currentLocalDescription?.sdp);
  const remoteIce = vpnCandidateLines(pc.currentRemoteDescription?.sdp, allowLan ? LOCAL_ADDRESS_KINDS : undefined);
  if (!localIce || !remoteIce || statText(stats.transport, 'iceLocalUsernameFragment') !== localIce.ufrag ||
    statText(stats.remote, 'usernameFragment') !== remoteIce.ufrag) return null;
  const address = normalizeAddress(statText(stats.remote, 'address'));
  const route = classifyAddress(address).kind;
  if (!address || !localRoute(route, allowLan) || classifyAddress(active.local.address).kind !== route) return null;
  const found = remoteIce.lines.some((line) => {
    const candidate = parseCandidateLine(line);
    return candidate && normalizeAddress(candidate.address) === address &&
      candidate.port === active.remote.port && candidate.protocol === active.remote.protocol;
  });
  return found ? { address, timestamp, localUfrag: localIce.ufrag, remoteUfrag: remoteIce.ufrag } : null;
}

interface PairEvaluation {
  readonly status: RouteStatus;
  readonly reason: string;
  readonly route: RouteKind | null;
}

function evaluatePair(active: ActivePair, allowLan: boolean): PairEvaluation {
  const { local, remote, transport } = active;
  const localKind = classifyAddress(local.address).kind;
  const remoteKind = classifyAddress(remote.address).kind;
  if (remoteKind === 'hidden' || obscuredReflexive(remote)) return { status: 'unverifiable', reason: 'remote-address-hidden', route: null };
  if (remoteKind === 'mdns' || remoteKind === 'hostname') return { status: 'unverifiable', reason: 'remote-address-is-hostname', route: null };
  if (localKind === 'hidden' || localKind === 'mdns' || localKind === 'hostname') return { status: 'unverifiable', reason: 'local-address-hidden', route: null };
  if (!local.port || !remote.port || !local.protocol || local.protocol !== remote.protocol) {
    return { status: 'unverifiable', reason: 'selected-pair-incomplete', route: null };
  }
  const route = localRoute(localKind, allowLan);
  if (route && localKind === remoteKind) return { status: 'verified', reason: route === 'lan' ? 'lan-pair' : 'vpn-pair', route };
  // Two tabs on one machine may reach its VPN address via another local interface.
  const ice = transport as RTCIceTransport & { getLocalCandidates?: () => RTCIceCandidate[] };
  if (isVpnKind(remoteKind) && ice.getLocalCandidates?.().some((candidate) =>
    candidate.type === 'host' && normalizeAddress(candidate.address) === remote.address,
  )) return { status: 'verified', reason: 'same-host-vpn-address', route: remoteKind };
  return { status: 'blocked', reason: 'route-outside-vpn', route: null };
}

export const PENDING_VERDICT: RouteVerdict = { status: 'pending', reason: 'not-checked', route: null, localAddress: null, remoteAddress: null };

const fromIceCandidate = (candidate: RTCIceCandidate): CandidateView => ({
  address: normalizeAddress(candidate.address),
  port: candidate.port ?? null,
  protocol: candidate.protocol ?? null,
  type: candidate.type ?? null,
  foundation: candidate.foundation ?? null,
  priority: candidate.priority ?? null,
});

const candidateKey = (candidate: RTCIceCandidate): string =>
  [normalizeAddress(candidate.address), candidate.port, candidate.protocol, candidate.type,
    candidate.foundation, candidate.priority, candidate.usernameFragment, candidate.candidate].join('|');

const samePair = (a: ActivePair | null | undefined, b: ActivePair | null | undefined): boolean =>
  !!a && !!b && a.transport === b.transport && a.key === b.key;

export interface RouteChange {
  readonly verdict: RouteVerdict;
  readonly allowed: boolean;
  readonly trigger: string;
  readonly unsafe: boolean;
}

export interface RouteGuardOptions {
  readonly timers: TimerPort;
  readonly allowLan?: boolean;
  /** Backup for selectedcandidatepairchange and for refreshing RTT. */
  readonly pollMs?: DurationMs;
  readonly onChange?: (change: RouteChange) => void;
}

export interface RouteGuard {
  /** Rechecks the selected pair on access. */
  readonly allowed: boolean;
  readonly verdict: RouteVerdict;
  readonly rttMs: number | null;
  readonly staleDropped: number;
  check(trigger: string): Promise<void>;
  suspend(reason: string, canResume?: () => boolean): void;
  stop(): void;
}

export function createRouteGuard(pc: RTCPeerConnection, options: RouteGuardOptions): RouteGuard {
  const { timers } = options;
  const allowLan = options.allowLan === true;
  const pollMs = options.pollMs ?? 1000;
  let verdict: RouteVerdict = PENDING_VERDICT;
  let verifiedPair: ActivePair | null = null;
  let statsProof: ReturnType<typeof provedRemote> = null;
  let proofTimer: number | null = null;
  let unsafe = false;
  let lastPair: ActivePair | null = null;
  let observedAt = timers.now() as number;
  let lastPairCounter: number | null = null;
  let minPairCounter = 1;
  let rttMs: number | null = null;
  let rttResponses: number | null = null;
  const rttSamples: number[] = [];
  let stopped = false;
  let pollTimer: number | null = null;
  let polling = false;
  let epoch = 0;
  let nextSeq = 0;
  let appliedSeq = -1;
  let staleDropped = 0;
  let attachedTransport: RTCIceTransport | null = null;
  let canResume: (() => boolean) | undefined;

  const iceTransport = (): RTCIceTransport | null => pc.sctp?.transport?.iceTransport ?? null;
  const connected = (): boolean =>
    (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') && pc.connectionState === 'connected';
  const stable = (): boolean => pc.signalingState === 'stable';

  const selectedFromApi = (): ActivePair | null | undefined => {
    const transport = iceTransport();
    if (!transport || typeof transport.getSelectedCandidatePair !== 'function') return undefined;
    const pair = transport.getSelectedCandidatePair();
    if (!pair) return null;
    return {
      transport,
      local: fromIceCandidate(pair.local),
      remote: fromIceCandidate(pair.remote),
      key: `${candidateKey(pair.local)};${candidateKey(pair.remote)}`,
    };
  };

  const clearRtt = (): void => {
    rttSamples.length = 0;
    rttResponses = null;
    rttMs = null;
  };

  // One STUN round trip spikes whenever a media burst fills the path. The median follows the path itself.
  const sampleRtt = (pair: StatRecord | undefined): void => {
    const current = statNumber(pair, 'currentRoundTripTime');
    if (current === null || current < 0) return;
    const responses = statNumber(pair, 'responsesReceived');
    if (responses !== null && responses === rttResponses && rttSamples.length > 0) return;
    rttResponses = responses;
    rttSamples.push(current * 1000);
    if (rttSamples.length > RTT_WINDOW) rttSamples.shift();
    const sorted = [...rttSamples].sort((a, b) => a - b);
    rttMs = sorted[(sorted.length - 1) >> 1] ?? null;
  };

  const clearStatsProof = (): void => {
    if (proofTimer !== null) timers.clearTimeout(proofTimer);
    proofTimer = null;
    statsProof = null;
  };

  const provenAddress = (pair: ActivePair): string | null => {
    if (!statsProof || !samePair(pair, lastPair) || timers.now() - statsProof.timestamp >= STATS_PROOF_MS) return null;
    const local = bundledIceDescription(pc.currentLocalDescription?.sdp);
    const remote = bundledIceDescription(pc.currentRemoteDescription?.sdp);
    return local?.ufrag === statsProof.localUfrag && remote?.ufrag === statsProof.remoteUfrag ? statsProof.address : null;
  };

  const publish = (next: RouteVerdict, pair: ActivePair | null, trigger: string, nextUnsafe = false): void => {
    const newPair = (pair !== null || lastPair !== null) && !samePair(pair, lastPair);
    const changed = newPair || next.status !== verdict.status || next.reason !== verdict.reason || nextUnsafe !== unsafe;
    if (newPair) {
      clearStatsProof();
      epoch += 1;
      clearRtt();
      observedAt = timers.now();
      if (lastPair && pair?.transport === lastPair.transport && lastPairCounter !== null) {
        minPairCounter = lastPairCounter + 1;
      } else if (pair?.transport !== lastPair?.transport) {
        lastPairCounter = null;
        minPairCounter = 1;
      }
    }
    lastPair = pair;
    verdict = next;
    unsafe = nextUnsafe;
    verifiedPair = next.status === 'verified' ? pair : null;
    if (changed) options.onChange?.({ verdict, allowed: verifiedPair !== null, trigger, unsafe });
  };

  const closeGate = (reason: string): void => {
    epoch += 1;
    observedAt = timers.now();
    clearRtt();
    publish({ ...verdict, status: 'pending', route: null, reason }, lastPair, reason);
  };

  const check = async (trigger: string, sampleStats = true): Promise<void> => {
    if (stopped || pc.connectionState === 'closed') return;
    attach();
    let pair: ReturnType<typeof selectedFromApi>;
    let evaluation: PairEvaluation | null = null;
    try {
      pair = selectedFromApi();
      if (pair) evaluation = evaluatePair(pair, allowLan);
    } catch {
      pair = undefined;
    }
    if (!pair || !evaluation) {
      const unavailable = pair === undefined;
      publish({
        ...PENDING_VERDICT,
        status: unavailable ? 'unverifiable' : 'pending',
        reason: unavailable ? 'selected-pair-unavailable' : 'no-selected-pair',
      }, null, trigger, true);
      return;
    }
    // A planned restart pauses application sends even while the previously proven pair is selected.
    const mayAuthorize = connected() && stable() && (!canResume || canResume());
    if (mayAuthorize) canResume = undefined;
    const obscured = obscuredReflexive(pair.remote);
    const address = obscured ? provenAddress(pair) : null;
    const current = address ? evaluatePair({ ...pair, remote: { ...pair.remote, address } }, allowLan) : evaluation;
    const observed = { ...current, localAddress: pair.local.address, remoteAddress: address ?? pair.remote.address };
    // A sample from before suspension can still identify the previous native route while it is
    // selected. Reopening the application gate requires a sample taken after that suspension.
    const freshProof = !obscured || (statsProof !== null && statsProof.timestamp > observedAt);
    if (current.status !== 'verified') {
      const reason = samePair(pair, lastPair) && statsProof ? 'selected-pair-proof-expired' : observed.reason;
      publish({ ...observed, reason }, pair, trigger, true);
    } else if (mayAuthorize && freshProof) {
      publish(observed, pair, trigger);
    } else if (verdict.status !== 'pending' || !samePair(pair, lastPair) || unsafe) {
      publish({ ...observed, status: 'pending', route: null, reason: 'ice-revalidating' }, pair, trigger);
    }
    if (stopped || !sampleStats || !mayAuthorize || (evaluation.status !== 'verified' && !obscured)) return;
    const startedEpoch = epoch;
    const seq = nextSeq++;
    let stats: PairStats | null;
    try {
      stats = await readPairStats(pc, pair);
    } catch {
      stats = null;
    }
    if (stopped || !connected() || !stable() || startedEpoch !== epoch || seq < appliedSeq) {
      staleDropped += 1;
      return;
    }
    try {
      if (!samePair(selectedFromApi(), pair)) {
        onPairChange();
        return;
      }
    } catch {
      onPairChange();
      return;
    }
    appliedSeq = seq;
    const counter = statNumber(stats?.transport, 'selectedCandidatePairChanges');
    const proof = obscured && stats ? provedRemote(pc, pair, stats, observedAt, Math.max(minPairCounter, lastPairCounter ?? 0), timers.now(), allowLan) : null;
    if (counter !== null && (evaluation.status === 'verified' || proof !== null)) lastPairCounter = Math.max(lastPairCounter ?? 0, counter);
    if (obscured && !proof) clearRtt();
    else sampleRtt(stats?.pair);
    if (obscured && statsProof && !proof && (!stats || (statNumber(stats.transport, 'timestamp') ?? 0) > statsProof.timestamp)) {
      clearStatsProof();
      publish({ ...evaluation, localAddress: pair.local.address, remoteAddress: pair.remote.address }, pair, trigger, true);
      return;
    }
    if (!proof || (statsProof && proof.timestamp <= statsProof.timestamp)) return;
    clearStatsProof();
    statsProof = proof;
    proofTimer = timers.setTimeout(() => {
      proofTimer = null;
      void check('selected-pair-proof-expired', false);
    }, Math.ceil(proof.timestamp + STATS_PROOF_MS - timers.now()));
    const resolved = evaluatePair({ ...pair, remote: { ...pair.remote, address: proof.address } }, allowLan);
    publish({ ...resolved, localAddress: pair.local.address, remoteAddress: proof.address }, pair, trigger);
  };

  const onPairChange = (): void => {
    if (stopped) return;
    if (lastPairCounter !== null) minPairCounter = lastPairCounter + 1;
    clearStatsProof();
    epoch += 1;
    observedAt = timers.now();
    clearRtt();
    void check('selectedcandidatepairchange');
  };

  const attach = (): void => {
    const transport = iceTransport();
    if (transport === attachedTransport) return;
    attachedTransport?.removeEventListener('selectedcandidatepairchange', onPairChange);
    attachedTransport = transport;
    attachedTransport?.addEventListener('selectedcandidatepairchange', onPairChange);
  };

  const tick = (): void => {
    pollTimer = null;
    if (stopped) return;
    pollTimer = timers.setTimeout(tick, pollMs);
    if (polling) void check('poll', false);
    else {
      polling = true;
      void check('poll').finally(() => { polling = false; });
    }
  };

  const onIceState = (): void => {
    if (!connected()) {
      const state = pc.connectionState === 'connected' ? pc.iceConnectionState : pc.connectionState;
      closeGate(`ice-${state}`);
      void check('connectionstatechange', false);
      return;
    }
    void check('connectionstatechange');
  };
  const onSignalingState = (): void => {
    if (!stable()) closeGate('ice-renegotiating');
    void check('signalingstatechange');
  };
  pc.addEventListener('iceconnectionstatechange', onIceState);
  pc.addEventListener('connectionstatechange', onIceState);
  pc.addEventListener('signalingstatechange', onSignalingState);
  queueMicrotask(tick);

  return {
    get allowed() {
      if (!verifiedPair || stopped) return false;
      if (!connected()) {
        onIceState();
        return false;
      }
      if (!stable()) {
        onSignalingState();
        return false;
      }
      try {
        const selected = selectedFromApi();
        if (selected && samePair(selected, verifiedPair) && (!obscuredReflexive(selected.remote) || provenAddress(selected))) return true;
      } catch {
        // check() publishes the diagnostic on any read failure.
      }
      void check('before-send');
      return false;
    },
    get verdict() {
      return verdict;
    },
    get rttMs() {
      return rttMs;
    },
    get staleDropped() {
      return staleDropped;
    },
    check,
    suspend(reason, resumeWhen) {
      canResume = resumeWhen;
      closeGate(reason);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      verifiedPair = null;
      clearStatsProof();
      if (pollTimer !== null) timers.clearTimeout(pollTimer);
      pc.removeEventListener('iceconnectionstatechange', onIceState);
      pc.removeEventListener('connectionstatechange', onIceState);
      pc.removeEventListener('signalingstatechange', onSignalingState);
      attachedTransport?.removeEventListener('selectedcandidatepairchange', onPairChange);
    },
  };
}
