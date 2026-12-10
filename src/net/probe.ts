// Without the microphone permission (or a live capture in Firefox) the browser only shows mDNS
// candidates of the default route and the VPN address never appears.
import type { CandidateFilterReport, DurationMs, RouteKind, TimerPort } from '../contracts';
import { candidateAddressKey, classifyAddress, localRoute, parseCandidateLine } from './vpn';

export type MicPermission = 'granted' | 'denied' | 'prompt' | 'unknown';

export async function queryMicPermission(): Promise<MicPermission> {
  try {
    const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
    return status.state;
  } catch {
    return 'unknown';
  }
}

export interface ProbeReport extends CandidateFilterReport {
  readonly routes: readonly RouteKind[];
  /** Kind/type of the dropped candidates (`mdns/host`, `private/host`...), never the address. */
  readonly droppedKinds: Readonly<Record<string, number>>;
}

export async function probeLocalCandidates(
  timers: TimerPort,
  Peer: typeof RTCPeerConnection = RTCPeerConnection,
  signal?: AbortSignal,
  timeoutMs: DurationMs = 3000,
  allowLan = false,
): Promise<ProbeReport> {
  signal?.throwIfAborted();
  const pc = new Peer({ iceServers: [] });
  const lines = new Set<string>();
  let finish!: () => void;
  const gathered = new Promise<void>((resolve) => { finish = resolve; });
  const timer = timers.setTimeout(finish, timeoutMs);
  try {
    signal?.addEventListener('abort', finish, { once: true });
    pc.createDataChannel('probe');
    pc.addEventListener('icecandidate', (event) => {
      if (event.candidate?.candidate) lines.add(event.candidate.candidate);
      else finish();
    });
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') finish();
    });
    const offer = pc.createOffer().then((description) => pc.setLocalDescription(description)).then(() => gathered);
    await Promise.race([offer, gathered]);
    signal?.throwIfAborted();
    for (const line of (pc.localDescription?.sdp ?? '').split(/\r\n/)) if (line.startsWith('a=candidate:')) lines.add(line.slice(2));
  } finally {
    timers.clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    pc.close();
  }
  const kept = new Set<string>();
  const dropped = new Set<string>();
  const routes = new Set<RouteKind>();
  const droppedKinds: Record<string, number> = {};
  for (const line of lines) {
    const candidate = parseCandidateLine(line);
    if (!candidate) continue;
    const kind = classifyAddress(candidate.address).kind;
    const key = candidateAddressKey(candidate);
    const route = localRoute(kind, allowLan);
    if (candidate.type === 'host' && route) {
      kept.add(key);
      routes.add(route);
    } else if (!dropped.has(key)) {
      dropped.add(key);
      const label = `${kind}/${candidate.type}`;
      droppedKinds[label] = (droppedKinds[label] ?? 0) + 1;
    }
  }
  return { keptLocal: kept.size, droppedLocal: dropped.size, routes: [...routes], droppedKinds };
}
