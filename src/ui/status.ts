import {
  DIAGNOSTICS,
  type BannerEvent,
  type CaptureError,
  type DiagnosticCode,
  type DiagnosticEntry,
  type MemberView,
  type RoomSnapshot,
  type SystemItem,
} from '../contracts';
import { isHighVpnRtt } from './ping';
import { ROOM_TEXT } from './room-text';

export type StatusTone = 'live' | 'info' | 'warning' | 'blocking';

export type StatusAction = 'share-tab' | 'force-takeover' | null;

export interface StatusView {
  readonly tone: StatusTone;
  readonly headline: string;
  readonly detail: string | null;
  readonly action: StatusAction;
  readonly recovering: boolean;
  readonly help: string | null;
  readonly transmitter: { readonly nick: string; readonly isSelf: boolean } | null;
}

export function holderMember(snapshot: RoomSnapshot): MemberView | null {
  const id = snapshot.authority?.holder ?? null;
  return snapshot.members.find((member) => member.isHolder) ?? (id ? snapshot.members.find((member) => member.id === id) ?? null : null);
}

export const hasDiagnostic = (snapshot: RoomSnapshot, code: DiagnosticCode): boolean => snapshot.diagnostics.some((entry) => entry.code === code);

export function deriveStatus(snapshot: RoomSnapshot): StatusView {
  const T = ROOM_TEXT.status;
  const base = { action: null, recovering: false, help: null, transmitter: null } as const;
  const holder = holderMember(snapshot);
  const transmitter = holder ? { nick: holder.nick, isSelf: holder.isSelf } : null;

  switch (snapshot.phase) {
    case 'idle':
    case 'preparing':
      return { ...base, tone: 'info', headline: T.preparing, detail: T.preparingDetail, help: 'microfone' };
    case 'joining':
      return { ...base, tone: 'info', headline: T.joining, detail: T.joiningDetail, help: 'sala-nao-encontrada' };
    case 'leaving':
    case 'closed':
      return { ...base, tone: 'info', headline: T.leaving, detail: null };
    case 'failed':
      return { ...base, tone: 'blocking', headline: T.failed, detail: T.failedDetail };
    case 'in-room':
      break;
  }

  const authority = snapshot.authority;
  if (!authority) return { ...base, tone: 'info', headline: T.entering, detail: null };
  if (hasDiagnostic(snapshot, 'no-capable-host')) {
    return { ...base, tone: 'blocking', headline: T.noCapable, detail: T.noCapableDetail, help: 'navegadores' };
  }

  switch (authority.state) {
    case 'quorum-lost': {
      const manual = hasDiagnostic(snapshot, 'manual-recovery-available');
      return { tone: 'blocking', headline: T.quorumLost, detail: manual ? T.quorumRecover : T.quorumLostDetail, action: manual ? 'force-takeover' : null, recovering: !manual, help: 'rede-dividida', transmitter };
    }
    case 'holder-suspended':
      return { tone: 'warning', headline: T.suspended, detail: T.suspendedDetail, action: null, recovering: true, help: 'rede-dividida', transmitter };
    case 'no-holder':
      return { tone: 'warning', headline: T.noHolder, detail: T.noHolderDetail, action: null, recovering: true, help: 'troca-de-host', transmitter: null };
    case 'candidate':
      return { tone: 'warning', headline: T.candidate, detail: null, action: null, recovering: true, help: 'troca-de-host', transmitter: null };
    case 'holder-awaiting-capture':
      return { tone: 'warning', headline: T.shareYourTab, detail: null, action: 'share-tab', recovering: false, help: 'compartilhar-aba', transmitter };
    case 'holder-handing-off': {
      const target = authority.handoff ? snapshot.members.find((member) => member.id === authority.handoff?.to) : undefined;
      return { tone: 'info', headline: T.handingOff(target?.nick ?? ROOM_TEXT.system.someone), detail: null, action: null, recovering: false, help: 'troca-de-host', transmitter };
    }
    case 'follower':
    case 'holder':
      break;
  }

  const playback = snapshot.playback;
  const headline = transmitter ? (transmitter.isSelf ? T.transmittingSelf : T.transmitting(transmitter.nick)) : T.noStream;
  switch (playback.status) {
    case 'live': {
      const trouble = playback.health.state === 'stalled' || playback.health.state === 'buffering';
      if (trouble) return { tone: 'warning', headline: T.recovering, detail: T.recoveringDetail, action: null, recovering: true, help: 'travadas', transmitter };
      return { tone: 'live', headline, detail: null, action: null, recovering: false, help: null, transmitter };
    }
    case 'starting':
      return { tone: 'info', headline: T.starting, detail: T.startingDetail, action: null, recovering: false, help: null, transmitter };
    case 'switching':
      return { tone: 'warning', headline: T.switching, detail: T.switchingDetail, action: null, recovering: true, help: 'troca-de-host', transmitter };
    case 'suspended':
      return { tone: 'warning', headline: T.suspended, detail: T.suspendedDetail, action: null, recovering: true, help: 'rede-dividida', transmitter };
    case 'no-stream': {
      if (transmitter?.isSelf) return { tone: 'warning', headline: T.shareYourTab, detail: null, action: 'share-tab', recovering: false, help: 'compartilhar-aba', transmitter };
      const waiting = transmitter ? T.waitingHost(transmitter.nick) : T.noStream;
      return { tone: 'info', headline: waiting, detail: T.noStreamDetail, action: null, recovering: false, help: null, transmitter };
    }
  }
}

export function blockingAlerts(snapshot: RoomSnapshot): readonly DiagnosticEntry[] {
  const seen = new Set<DiagnosticCode>();
  const alerts: DiagnosticEntry[] = [];
  for (const entry of [...snapshot.diagnostics].reverse()) {
    if (DIAGNOSTICS[entry.code].severity !== 'blocking' || seen.has(entry.code)) continue;
    // These have their own panel (capture request, manual recovery, status line).
    if (entry.code === 'quorum-lost' || entry.code === 'manual-recovery-available' || entry.code === 'no-capable-host') continue;
    seen.add(entry.code);
    alerts.push(entry);
  }
  return alerts;
}

export function recentDiagnostics(snapshot: RoomSnapshot, limit = 8): readonly DiagnosticEntry[] {
  const seen = new Set<string>();
  const result: DiagnosticEntry[] = [];
  for (const entry of [...snapshot.diagnostics].reverse()) {
    const key = `${entry.code}|${entry.peer ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
    if (result.length >= limit) break;
  }
  return result;
}

export type RouteTone = 'ok' | 'warn' | 'bad' | 'off';

export interface RouteView {
  readonly label: string;
  readonly tone: RouteTone;
  readonly address: string | null;
  readonly outsideVpn: boolean;
  readonly help: string | null;
}

export function describeRoute(member: MemberView): RouteView {
  const D = ROOM_TEXT.diagnostics;
  const route = member.route;
  if (!route) return { label: D.routeNone, tone: 'off', address: null, outsideVpn: false, help: null };
  const address = route.remoteAddress ?? route.localAddress;
  switch (route.status) {
    case 'verified': {
      const high = isHighVpnRtt(member.rttMs);
      return { label: route.route ? D.routeVerified[route.route] : D.routeNone, tone: high ? 'warn' : 'ok', address, outsideVpn: false,
        help: high ? (route.route === 'radmin' ? 'radmin-relay' : 'travadas') : null };
    }
    case 'pending':
      return { label: D.routePending, tone: 'off', address, outsideVpn: false, help: 'rota' };
    case 'blocked':
      return { label: D.routeBlocked, tone: 'bad', address, outsideVpn: true, help: 'rota-fora-da-vpn' };
    case 'unverifiable':
      return { label: D.routeUnverifiable, tone: 'warn', address, outsideVpn: true, help: 'rota-nao-verificavel' };
  }
}

export function roleLabel(member: MemberView): string {
  const R = ROOM_TEXT.people;
  if (member.isHolder) return R.roles.holder;
  if (member.reserveReady) return R.reserveReady;
  if (!member.canHost && member.role === 'unplaced') return R.cannotHost;
  return R.roles[member.role];
}

export function bannerText(event: BannerEvent, previousStillHere: boolean): string {
  const B = ROOM_TEXT.banner;
  const previous = event.previous?.nick ?? ROOM_TEXT.system.someone;
  const next = event.next?.nick ?? ROOM_TEXT.system.someone;
  switch (event.kind) {
    case 'holder-changed':
      if (!event.previous) return B.newHost(next);
      return previousStillHere ? B.handed(previous, next) : B.left(previous, next);
    case 'holder-waiting-capture':
      return B.waiting(next);
    case 'stream-restarted':
      return B.restarted;
    case 'quorum-lost':
      return B.quorumLost;
  }
}

/** Every peer builds the same text from the same replicated event. */
export function systemText(item: SystemItem): string {
  const S = ROOM_TEXT.system;
  const first = item.subjects[0]?.nick ?? S.someone;
  const second = item.subjects[1]?.nick ?? null;
  switch (item.kind) {
    case 'holder-changed':
      return second ? (item.handoff ? S.handed(first, second) : S.left(first, second)) : S.newHost(first);
    case 'holder-waiting-capture':
      return S.waiting(first);
    case 'member-joined':
      return S.joined(first);
    case 'member-left':
      return S.memberLeft(first);
    case 'quorum-lost':
      return S.quorumLost;
    case 'stream-restarted':
      return S.restarted;
  }
}

const CAPTURE_ERRORS: readonly CaptureError[] = ['denied', 'cancelled', 'no-audio', 'unsupported', 'failed'];

export function normalizeCaptureError(reason: unknown): CaptureError {
  if (typeof reason === 'string' && (CAPTURE_ERRORS as readonly string[]).includes(reason)) return reason as CaptureError;
  const record = (reason ?? {}) as { code?: unknown; name?: unknown; message?: unknown };
  if (typeof record.code === 'string' && (CAPTURE_ERRORS as readonly string[]).includes(record.code)) return record.code as CaptureError;
  switch (record.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'denied';
    case 'AbortError':
      return 'cancelled';
    case 'NotSupportedError':
    case 'TypeError':
      return 'unsupported';
    default:
      return 'failed';
  }
}
