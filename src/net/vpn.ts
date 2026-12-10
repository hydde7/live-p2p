import type { RouteKind, VpnKind } from '../contracts';

export const VPN_KINDS: readonly VpnKind[] = ['radmin', 'hamachi'];
export const LOCAL_ADDRESS_KINDS: readonly AddressKind[] = [...VPN_KINDS, 'private'];

export type AddressKind =
  | VpnKind
  | 'mdns'
  | 'hidden'
  | 'hostname'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'cgnat'
  | 'public'
  | 'invalid';

export interface AddressClass {
  readonly kind: AddressKind;
  readonly family: 4 | 6 | null;
}

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function parseIPv4(address: string): readonly number[] | null {
  const match = IPV4_PATTERN.exec(address);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
}

export function parseIPv6(address: string): readonly number[] | null {
  let text = (address.replace(/^\[|\]$/g, '').split('%')[0] ?? '').toLowerCase();
  if (!text.includes(':')) return null;
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const maybeV4 = parseIPv4(text.slice(lastColon + 1));
  if (maybeV4) {
    const [a = 0, b = 0, c = 0, d = 0] = maybeV4;
    tail = [(a << 8) | b, (c << 8) | d];
    text = `${text.slice(0, lastColon)}:0:0`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest].map((group) =>
    /^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN,
  );
  if (groups.length !== 8 || groups.some(Number.isNaN)) return null;
  if (tail.length) groups.splice(6, 2, ...tail);
  return groups;
}

export function classifyAddress(address: string | null | undefined): AddressClass {
  if (address === null || address === undefined || address === '') return { kind: 'hidden', family: null };
  const text = String(address).trim();
  if (/\.local\.?$/i.test(text)) return { kind: 'mdns', family: null };
  const v4 = parseIPv4(text);
  if (v4) {
    const [a = 0, b = 0] = v4;
    if (a === 26) return { kind: 'radmin', family: 4 };
    if (a === 25) return { kind: 'hamachi', family: 4 };
    if (a === 127) return { kind: 'loopback', family: 4 };
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return { kind: 'private', family: 4 };
    if (a === 169 && b === 254) return { kind: 'link-local', family: 4 };
    if (a === 100 && b >= 64 && b <= 127) return { kind: 'cgnat', family: 4 };
    if (a === 0 || a >= 224) return { kind: 'invalid', family: 4 };
    return { kind: 'public', family: 4 };
  }
  const v6 = parseIPv6(text);
  if (v6) {
    const g = (index: number): number => v6[index] ?? 0;
    // Radmin VPN: fdfd::/64 whose interface id embeds the 26.x IPv4 (fdfd::1a01:203 = 26.1.2.3).
    if (g(0) === 0xfdfd && g(1) === 0 && g(2) === 0 && g(3) === 0 && g(4) === 0 && g(5) === 0 && g(6) >> 8 === 26) {
      return { kind: 'radmin', family: 6 };
    }
    // Hamachi: 2620:9b::/96 (LogMeIn).
    if (g(0) === 0x2620 && g(1) === 0x9b && g(2) === 0 && g(3) === 0 && g(4) === 0 && g(5) === 0) return { kind: 'hamachi', family: 6 };
    if (v6.slice(0, 7).every((group) => group === 0) && g(7) === 1) return { kind: 'loopback', family: 6 };
    if ((g(0) & 0xffc0) === 0xfe80) return { kind: 'link-local', family: 6 };
    if ((g(0) & 0xfe00) === 0xfc00) return { kind: 'private', family: 6 };
    return { kind: 'public', family: 6 };
  }
  if (/^[a-z0-9.-]+$/i.test(text)) return { kind: 'hostname', family: null };
  return { kind: 'invalid', family: null };
}

export const isVpnKind = (kind: AddressKind | null | undefined): kind is VpnKind => kind === 'radmin' || kind === 'hamachi';

export function localRoute(kind: AddressKind, allowLan: boolean): RouteKind | null {
  if (isVpnKind(kind)) return kind;
  return allowLan && kind === 'private' ? 'lan' : null;
}

/** Chrome writes IPv6 between brackets in RTCIceCandidate.address and without them in getStats(). */
export const normalizeAddress = (address: string | null | undefined): string | null =>
  address === null || address === undefined ? null : String(address).replace(/^\[|\]$/g, '').toLowerCase();

export interface CandidateLine {
  readonly foundation: string;
  readonly component: number;
  readonly protocol: string;
  readonly priority: number;
  readonly address: string;
  readonly port: number;
  readonly type: string;
}

export function parseCandidateLine(line: string | null | undefined): CandidateLine | null {
  if (!line || /[\r\n\u0000]/.test(line)) return null;
  const text = String(line ?? '').replace(/^a=/, '').trim();
  const parts = text.split(/\s+/);
  const first = parts[0];
  if (!first?.startsWith('candidate:') || first.length <= 'candidate:'.length || parts.length < 8 || parts[6] !== 'typ') return null;
  const component = Number(parts[1]);
  const priority = Number(parts[3]);
  const port = Number(parts[5]);
  if (!Number.isInteger(component) || component < 1 || component > 256 || !Number.isInteger(priority) || priority < 0 || priority > 0xffffffff ||
    !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    foundation: first.slice('candidate:'.length),
    component,
    protocol: (parts[2] ?? '').toLowerCase(),
    priority,
    address: parts[4] ?? '',
    port,
    type: parts[7] ?? 'unknown',
  };
}

export function isSignalableCandidate(line: string | null | undefined, allowed: readonly AddressKind[] = VPN_KINDS): boolean {
  const candidate = parseCandidateLine(line);
  if (!candidate || candidate.type !== 'host' || /\s(?:raddr|rport)\s/i.test(line ?? '')) return false;
  return allowed.includes(classifyAddress(candidate.address).kind);
}

/** Identity of a local address for the filter report: never a port, so the count is stable across connections. */
export const candidateAddressKey = (candidate: CandidateLine): string => `${normalizeAddress(candidate.address) ?? ''}/${candidate.protocol}`;

export interface FilterOutcome {
  readonly kept: readonly string[];
  /** Kind/type of each dropped candidate (`mdns/host`, `private/host`, `public/srflx`...), never the address. */
  readonly dropped: readonly string[];
  readonly droppedKeys: readonly string[];
}

const dropLabel = (line: string): { label: string; key: string } => {
  const parsed = parseCandidateLine(line);
  if (!parsed) return { label: 'unparsed', key: 'unparsed' };
  return { label: `${classifyAddress(parsed.address).kind}/${parsed.type}`, key: candidateAddressKey(parsed) };
};

const SDP_ADDRESS = /^((?:o=\S+ \S+ \S+ |c=|a=rtcp:\d+ )IN IP(4|6) )(\S+)$/;
const SDP_GATHER_TIMEOUT_MS = 250;

export function filterSdp(sdp: string, allowed: readonly AddressKind[] = VPN_KINDS): { readonly sdp: string; readonly outcome: FilterOutcome } {
  const kept: string[] = [];
  const dropped: string[] = [];
  const droppedKeys: string[] = [];
  const out: string[] = [];
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('a=candidate:')) {
      if (isSignalableCandidate(line, allowed)) {
        const parsed = parseCandidateLine(line);
        if (parsed) kept.push(candidateAddressKey(parsed));
        out.push(line);
      } else {
        const { label, key } = dropLabel(line);
        dropped.push(label);
        droppedKeys.push(key);
      }
      continue;
    }
    if (!line.startsWith('a=remote-candidates:')) {
      out.push(line.replace(SDP_ADDRESS, (original, prefix: string, family: string, address: string) =>
        allowed.includes(classifyAddress(address).kind) ? original : `${prefix}${family === '6' ? '::' : '0.0.0.0'}`,
      ));
    }
  }
  return { sdp: out.join('\r\n'), outcome: { kept, dropped, droppedKeys } };
}

interface IceDescription {
  readonly mid: string;
  readonly ufrag: string;
  readonly session: string;
  readonly section: string;
}

/** For a max-bundle connection, ICE belongs to the section named by the negotiated BUNDLE tag. */
export function bundledIceDescription(sdp: string | null | undefined): IceDescription | null {
  if (!sdp) return null;
  const [session = '', ...sections] = sdp.split(/^m=/m);
  const bundleTag = /^a=group:BUNDLE[ \t]+(\S+)/m.exec(session)?.[1];
  const section = bundleTag
    ? sections.find((media) => /^a=mid:(\S+)/m.exec(media)?.[1] === bundleTag)
    : sections.find((media) => media.startsWith('application '));
  if (!section) return null;
  const mid = /^a=mid:(\S+)/m.exec(section)?.[1];
  const ufrag = /^a=ice-ufrag:(\S+)/m.exec(section)?.[1] ?? /^a=ice-ufrag:(\S+)/m.exec(session)?.[1];
  return mid && ufrag ? { mid, ufrag, session, section } : null;
}

/** The stable SDP answer records the DTLS role already in use by the bundled transport. */
export function localDtlsRole(pc: RTCPeerConnection): 'active' | 'passive' | null {
  const local = pc.currentLocalDescription;
  const remote = pc.currentRemoteDescription;
  const answer = local?.type === 'answer' ? local : remote?.type === 'answer' ? remote : null;
  const ice = bundledIceDescription(answer?.sdp);
  if (!ice) return null;
  const setup = /^a=setup:(active|passive)\s*$/m;
  const role = setup.exec(ice.section)?.[1] ?? setup.exec(ice.session)?.[1];
  if (role !== 'active' && role !== 'passive') return null;
  return answer === local ? role : role === 'active' ? 'passive' : 'active';
}

export function vpnCandidateLines(sdp: string | null | undefined, allowed: readonly AddressKind[] = VPN_KINDS): {
  readonly mid: string;
  readonly ufrag: string;
  readonly lines: readonly string[];
} | null {
  const ice = bundledIceDescription(sdp);
  if (!ice) return null;
  const lines = ice.section
    .split(/\r?\n/)
    .filter((line) => line.startsWith('a=candidate:') && isSignalableCandidate(line, allowed))
    .map((line) => line.slice(2));
  return { mid: ice.mid, ufrag: ice.ufrag, lines };
}

export type FilterDirection = 'local' | 'local-trickle' | 'remote' | 'remote-trickle';

export interface FilterHooks {
  readonly localKinds?: () => readonly AddressKind[];
  readonly remoteKinds?: () => readonly AddressKind[];
  readonly onFiltered?: (pc: RTCPeerConnection, direction: FilterDirection, outcome: FilterOutcome) => void;
  readonly reserveAudio?: boolean;
}

type IceHandler = ((this: RTCPeerConnection, event: RTCPeerConnectionIceEvent) => unknown) | null;

function findAccessor(proto: object, name: string): PropertyDescriptor {
  for (let current: object | null = proto; current; current = Object.getPrototypeOf(current) as object | null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) return descriptor;
  }
  throw new TypeError(`RTCPeerConnection.${name} not found`);
}

/** Accessors are installed on the prototype so the same code works whether Trystero uses `onicecandidate` or `addEventListener('icecandidate')`. */
export function createFilteredPeerConnection(Base: typeof RTCPeerConnection, hooks: FilterHooks = {}): typeof RTCPeerConnection {
  const localKinds = hooks.localKinds ?? ((): readonly AddressKind[] => VPN_KINDS);
  const remoteKinds = hooks.remoteKinds ?? ((): readonly AddressKind[] => VPN_KINDS);
  const report = (pc: RTCPeerConnection, direction: FilterDirection, outcome: FilterOutcome): void => hooks.onFiltered?.(pc, direction, outcome);
  const proto = Base.prototype;
  const baseGetter = (name: string): ((this: RTCPeerConnection) => RTCSessionDescription | null) => {
    const get = findAccessor(proto, name).get;
    if (!get) throw new TypeError(`RTCPeerConnection.${name} has no getter`);
    return get as (this: RTCPeerConnection) => RTCSessionDescription | null;
  };
  const getLocal = baseGetter('localDescription');
  const getCurrentLocal = baseGetter('currentLocalDescription');
  const getPendingLocal = baseGetter('pendingLocalDescription');
  const iceAccessor = findAccessor(proto, 'onicecandidate');
  type ListenerMethod = (this: RTCPeerConnection, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => void;
  const baseAddListener = proto.addEventListener as ListenerMethod;
  const baseRemoveListener = proto.removeEventListener as ListenerMethod;
  const baseSetRemote = proto.setRemoteDescription as (this: RTCPeerConnection, description: RTCSessionDescriptionInit) => Promise<void>;
  const baseAddIce = proto.addIceCandidate as (this: RTCPeerConnection, candidate?: RTCIceCandidateInit) => Promise<void>;
  const handlers = new WeakMap<RTCPeerConnection, IceHandler>();
  const wrappedListeners = new WeakMap<RTCPeerConnection, Map<unknown, EventListener>>();

  const wrapDescription = (pc: RTCPeerConnection, description: RTCSessionDescription | null): RTCSessionDescription | null => {
    if (!description) return description;
    const { sdp, outcome } = filterSdp(description.sdp, localKinds());
    report(pc, 'local', outcome);
    const type = description.type;
    return { type, sdp, toJSON: () => ({ type, sdp }) } as RTCSessionDescription;
  };

  const forward = (pc: RTCPeerConnection, event: RTCPeerConnectionIceEvent, deliver: (event: RTCPeerConnectionIceEvent) => unknown): unknown => {
    const line = event.candidate?.candidate;
    if (!line) return deliver(event);
    if (isSignalableCandidate(line, localKinds())) {
      const parsed = parseCandidateLine(line);
      report(pc, 'local-trickle', { kept: parsed ? [candidateAddressKey(parsed)] : [], dropped: [], droppedKeys: [] });
      return deliver(event);
    }
    const { label, key } = dropLabel(line);
    report(pc, 'local-trickle', { kept: [], dropped: [label], droppedKeys: [key] });
    return undefined;
  };

  class FilteredPeerConnection extends Base {
    override createDataChannel(label: string, options?: RTCDataChannelInit): RTCDataChannel {
      const channel = super.createDataChannel(label, options);
      // In Trystero 0.27.0 the initiator opens "data" before the first offer.
      if (hooks.reserveAudio && label === 'data' && this.getTransceivers().length === 0) {
        this.addTransceiver('audio', { direction: 'sendrecv' });
      }
      return channel;
    }

    override async setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void> {
      const previous = bundledIceDescription(getCurrentLocal.call(this)?.sdp)?.ufrag;
      await super.setLocalDescription(description);
      if (this.iceGatheringState === 'complete') return;
      const next = bundledIceDescription(getLocal.call(this)?.sdp)?.ufrag;
      if (!next || previous === next) return;

      // Give the remote endpoint the host candidates with the SDP, before a connectivity check
      // can create an address-obscured peer-reflexive candidate. Trickle still delivers late ones.
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          this.removeEventListener('icegatheringstatechange', onGathering);
          this.removeEventListener('connectionstatechange', onGathering);
          resolve();
        };
        const onGathering = (): void => {
          if (this.iceGatheringState === 'complete' || this.connectionState === 'closed') finish();
        };
        const timer = setTimeout(finish, SDP_GATHER_TIMEOUT_MS);
        this.addEventListener('icegatheringstatechange', onGathering);
        this.addEventListener('connectionstatechange', onGathering);
      });
    }
  }
  Object.defineProperties(FilteredPeerConnection.prototype, {
    localDescription: {
      configurable: true,
      get(this: RTCPeerConnection) {
        return wrapDescription(this, getLocal.call(this));
      },
    },
    currentLocalDescription: {
      configurable: true,
      get(this: RTCPeerConnection) {
        return wrapDescription(this, getCurrentLocal.call(this));
      },
    },
    pendingLocalDescription: {
      configurable: true,
      get(this: RTCPeerConnection) {
        return wrapDescription(this, getPendingLocal.call(this));
      },
    },
    onicecandidate: {
      configurable: true,
      get(this: RTCPeerConnection) {
        return handlers.get(this) ?? null;
      },
      set(this: RTCPeerConnection, handler: IceHandler) {
        handlers.set(this, handler);
        const pc = this;
        iceAccessor.set?.call(this, handler ? (event: RTCPeerConnectionIceEvent) => forward(pc, event, (e) => handler.call(pc, e)) : null);
      },
    },
    addEventListener: {
      configurable: true,
      writable: true,
      value(this: RTCPeerConnection, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
        if (type === 'icecandidate' && typeof listener === 'function') {
          const pc = this;
          const wrapped: EventListener = (event) => {
            forward(pc, event as RTCPeerConnectionIceEvent, (e) => listener.call(pc, e));
          };
          let map = wrappedListeners.get(pc);
          if (!map) wrappedListeners.set(pc, (map = new Map()));
          map.set(listener, wrapped);
          baseAddListener.call(this, type, wrapped, options);
          return;
        }
        baseAddListener.call(this, type, listener, options);
      },
    },
    removeEventListener: {
      configurable: true,
      writable: true,
      value(this: RTCPeerConnection, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
        const wrapped = type === 'icecandidate' ? wrappedListeners.get(this)?.get(listener) : undefined;
        if (wrapped) {
          wrappedListeners.get(this)?.delete(listener);
          baseRemoveListener.call(this, type, wrapped, options);
          return;
        }
        baseRemoveListener.call(this, type, listener, options);
      },
    },
    setRemoteDescription: {
      configurable: true,
      writable: true,
      value(this: RTCPeerConnection, description: RTCSessionDescriptionInit) {
        if (description && typeof description.sdp === 'string') {
          const { sdp, outcome } = filterSdp(description.sdp, remoteKinds());
          report(this, 'remote', outcome);
          const initialOffer = hooks.reserveAudio && description.type === 'offer' && !this.currentRemoteDescription;
          const setting = baseSetRemote.call(this, { type: description.type, sdp });
          if (!initialOffer) return setting;
          return setting.then(() => {
            const audio = this.getTransceivers().find((transceiver) => transceiver.receiver.track.kind === 'audio');
            if (audio?.direction === 'recvonly') audio.direction = 'sendrecv';
          });
        }
        return baseSetRemote.call(this, description);
      },
    },
    addIceCandidate: {
      configurable: true,
      writable: true,
      value(this: RTCPeerConnection, candidate?: RTCIceCandidateInit | RTCIceCandidate | null) {
        const line = candidate && typeof candidate === 'object' ? candidate.candidate : undefined;
        if (typeof line === 'string' && line !== '' && !isSignalableCandidate(line, remoteKinds())) {
          const { label, key } = dropLabel(line);
          report(this, 'remote-trickle', { kept: [], dropped: [label], droppedKeys: [key] });
          return Promise.resolve();
        }
        return baseAddIce.call(this, candidate ?? undefined);
      },
    },
  });
  return FilteredPeerConnection;
}
