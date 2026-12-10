import {
  CHANNELS,
  CONTROL_CATEGORY,
  MEDIA_HEADER_BYTES,
  MEDIA_MESSAGE_BYTES,
  ROOM_LIMITS,
  SESSION_TIMING,
  readMediaHeader,
} from '../contracts';
import type {
  CandidateFilterReport,
  ControlMessage,
  DiagnosticCode,
  Invite,
  MediaQueueState,
  MediaSendResult,
  PeerId,
  RouteVerdict,
  TimerPort,
  TransportEvents,
  TransportJoinParams,
  TransportMetrics,
  TransportPeerInfo,
  TransportPeerMetrics,
  TransportPort,
  TransportRecovery,
  TransportState,
} from '../contracts';
import { createEmitter } from './emitter';
import { createMediaQueue } from './media-queue';
import type { MediaQueue } from './media-queue';
import { createPeerRoom } from './peer-room';
import type { ControlCategory, LinkPeer, PeerRoom, PeerRoomEnvironment } from './peer-room';
import { probeLocalCandidates, queryMicPermission } from './probe';
import type { MicPermission } from './probe';
import { deriveRoomJoinParams } from './secrets';
import { bundledIceDescription, localDtlsRole } from './vpn';

export interface TransportDeps {
  readonly timers: TimerPort;
  readonly microphone: MediaStreamTrack | null;
}

export interface TransportEnvironment extends PeerRoomEnvironment {
  readonly probe?: boolean;
  readonly micPermission?: () => Promise<MicPermission>;
}

const ROOM_CATEGORIES: readonly ControlCategory[] = ['session', 'tree', 'media', 'clock', 'social'];
const RATE_WINDOW_MS = 500;
const RATE_SMOOTHING = 0.3;

class RateMeter {
  private rate: number | null = null;
  private windowStart: number;
  private windowBytes = 0;
  total = 0;
  constructor(now: number) {
    this.windowStart = now;
  }
  add(bytes: number, now: number): void {
    this.total += bytes;
    this.windowBytes += bytes;
    this.sample(now);
  }
  read(now: number): number {
    this.sample(now);
    return this.rate ?? 0;
  }
  private sample(now: number): void {
    const elapsed = now - this.windowStart;
    if (elapsed < RATE_WINDOW_MS) return;
    const instant = (this.windowBytes * 1000) / elapsed;
    this.rate = this.rate === null ? instant : this.rate + RATE_SMOOTHING * (instant - this.rate);
    this.windowStart = now;
    this.windowBytes = 0;
  }
}

interface MediaLink {
  readonly id: PeerId;
  readonly pc: RTCPeerConnection;
  readonly peer: LinkPeer;
  verdict: RouteVerdict;
  channel: RTCDataChannel | null;
  remoteReady: boolean;
  controlReady: boolean;
  readyEmitted: boolean;
  readonly queue: MediaQueue;
  readonly received: RateMeter;
  lastRestartAt: number;
  rejected: number;
  tooLargeReported: boolean;
  voiceTransceiver: RTCRtpTransceiver | null;
  voiceTarget: MediaStreamTrack | null;
  voiceBlocked: boolean;
  readonly remoteVoice: { receiver: RTCRtpReceiver; stream: MediaStream } | null;
  voiceEmitted: MediaStream | null;
  readonly cleanup: (() => void)[];
}

/** min(MEDIA_MESSAGE_BYTES, pc.sctp.maxMessageSize); 0 means "no limit" in the spec. */
export function maxMediaMessageBytes(pc: RTCPeerConnection): number {
  const limit = pc.sctp?.maxMessageSize;
  return typeof limit === 'number' && limit > 0 ? Math.min(MEDIA_MESSAGE_BYTES, limit) : MEDIA_MESSAGE_BYTES;
}

export function createTransportWith(deps: TransportDeps, env: TransportEnvironment, invite: Invite | null = null): TransportPort {
  const { timers } = deps;
  const events = createEmitter<TransportEvents>();
  const links = new Map<PeerId, MediaLink>();
  const recovery = new Map<PeerId, { value: TransportRecovery; timer: number | null }>();
  let state: TransportState = 'idle';
  let room: PeerRoom | null = null;
  let selfId = '' as PeerId;
  let probeReport: CandidateFilterReport | null = null;
  let voiceTrack: MediaStreamTrack | null = null;
  let removeVoiceListener: (() => void) | null = null;
  let leavePromise: Promise<void> | null = null;
  const probeController = new AbortController();
  const cleanups: (() => void)[] = [];

  const diagnose = (code: DiagnosticCode, peer: PeerId | null, detail: string | null): void => {
    if (room) room.diagnose(code, peer, detail);
    else if (state !== 'closed' && state !== 'leaving') events.emit('diagnostic', { code, at: timers.now(), peer, detail });
  };

  const filterReport = (): CandidateFilterReport => {
    const fromRoom = room?.filterReport() ?? { keptLocal: 0, droppedLocal: 0 };
    return {
      keptLocal: Math.max(fromRoom.keptLocal, probeReport?.keptLocal ?? 0),
      droppedLocal: Math.max(fromRoom.droppedLocal, probeReport?.droppedLocal ?? 0),
    };
  };

  const canUseMedia = (link: MediaLink): boolean => link.channel?.readyState === 'open' &&
    link.remoteReady && maxMediaMessageBytes(link.pc) >= MEDIA_MESSAGE_BYTES && link.peer.allowed();

  const info = (link: MediaLink): TransportPeerInfo => {
    const ready = link.peer.allowed();
    return { id: link.id, route: link.peer.guard.verdict, ready, mediaReady: ready && canUseMedia(link), rttMs: ready ? link.peer.guard.rttMs : null };
  };

  const maybeMediaReady = (link: MediaLink): void => {
    if (state !== 'joined' || link.readyEmitted || !canUseMedia(link)) return;
    link.readyEmitted = true;
    events.emit('media-ready', { id: link.id });
    link.queue.pump();
  };

  const sharesDataTransport = (link: MediaLink, transport: RTCDtlsTransport | null): boolean =>
    transport !== null && transport === link.pc.sctp?.transport;

  const replaceVoice = (link: MediaLink, track: MediaStreamTrack | null): void => {
    const transceiver = link.voiceTransceiver;
    if (!transceiver || link.voiceTarget === track) return;
    link.voiceTarget = track;
    void transceiver.sender.replaceTrack(track).catch(() => {
      if (link.voiceTarget !== track) return;
      link.voiceTarget = null;
      if (track === null) {
        // If detaching fails the transceiver must stop sending before any future reattachment.
        link.voiceTransceiver = null;
        if (link.pc.signalingState !== 'closed') transceiver.stop();
      }
      if (links.get(link.id) === link) diagnose('peer-connection-error', link.id, 'voice-track-replace-failed');
    });
  };

  const syncVoice = (link: MediaLink): void => {
    if (state !== 'joined' || links.get(link.id) !== link) return;
    const allowed = link.peer.allowed();
    const liveTrack = voiceTrack?.readyState === 'live' ? voiceTrack : null;
    const transceiver = link.voiceTransceiver;
    const transport = transceiver?.sender.transport ?? null;
    const bundled = sharesDataTransport(link, transport);
    const negotiated = transceiver?.currentDirection === 'sendonly' || transceiver?.currentDirection === 'sendrecv';
    replaceVoice(link, allowed && bundled && negotiated ? liveTrack : null);
    if (allowed && (bundled || transport === null)) link.voiceBlocked = false;
    const reason = link.verdict.status === 'verified' ? 'remote-route-not-verified' : link.verdict.reason;
    const blocked = transport !== null && !bundled ? 'voice-transport-not-bundled' : reason;
    if ((voiceTrack || link.voiceEmitted) && (!allowed || (transport !== null && !bundled)) && !link.voiceBlocked) {
      link.voiceBlocked = true;
      diagnose('voice-route-blocked', link.id, blocked);
    }
  };

  const syncRemoteVoice = (link: MediaLink): void => {
    const remote = link.remoteVoice;
    if (!remote) return;
    const allowed = state === 'joined' && link.peer.allowed() && sharesDataTransport(link, remote.receiver.transport);
    remote.receiver.track.enabled = allowed;
    const visible = allowed && !remote.receiver.track.muted && remote.receiver.track.readyState === 'live' ? remote.stream : null;
    if (visible === link.voiceEmitted) return;
    link.voiceEmitted = visible;
    events.emit('voice', { from: link.id, stream: visible });
  };

  const addLink = (peer: LinkPeer): void => {
    const existing = links.get(peer.id);
    if (existing) removeLink(existing);
    const now = timers.now() as number;
    const voiceTransceiver = peer.pc.getTransceivers().find((candidate) => candidate.receiver.track.kind === 'audio') ?? null;
    const receiver = voiceTransceiver?.receiver;
    let channel: RTCDataChannel | null = null;
    const link: MediaLink = {
      id: peer.id,
      pc: peer.pc,
      peer,
      verdict: peer.verdict,
      channel: null,
      remoteReady: false,
      controlReady: false,
      readyEmitted: false,
      queue: createMediaQueue({
        timers,
        channel: () => link.channel,
        canSend: () => state === 'joined' && canUseMedia(link),
        maxMessageBytes: () => maxMediaMessageBytes(peer.pc),
        onDrop: (reason) => diagnose('media-backpressure-drop', peer.id, reason),
      }),
      received: new RateMeter(now),
      lastRestartAt: -Infinity,
      rejected: 0,
      tooLargeReported: false,
      voiceTransceiver,
      voiceTarget: null,
      voiceBlocked: false,
      remoteVoice: receiver ? { receiver, stream: new MediaStream([receiver.track]) } : null,
      voiceEmitted: null,
      cleanup: [],
    };
    try {
      channel = peer.pc.createDataChannel('media', { ...CHANNELS.media });
      channel.binaryType = 'arraybuffer';
    } catch {
      channel = null; // connection already closed: Trystero will report the leave
    }
    link.channel = channel;
    links.set(peer.id, link);
    const onNegotiation = (): void => {
      syncVoice(link);
      syncRemoteVoice(link);
    };
    const onVoiceChange = (): void => syncRemoteVoice(link);
    const voiceEvents = ['unmute', 'mute', 'ended'] as const;
    peer.pc.addEventListener('signalingstatechange', onNegotiation);
    if (receiver) {
      receiver.track.enabled = false;
      for (const event of voiceEvents) receiver.track.addEventListener(event, onVoiceChange);
    }
    link.cleanup.push(() => {
      peer.pc.removeEventListener('signalingstatechange', onNegotiation);
      if (receiver) for (const event of voiceEvents) receiver.track.removeEventListener(event, onVoiceChange);
    });
    if (channel) {
      const onOpen = (): void => {
        if (maxMediaMessageBytes(peer.pc) < MEDIA_MESSAGE_BYTES && !link.tooLargeReported) {
          link.tooLargeReported = true;
          diagnose('media-message-too-large', peer.id, `maxMessageSize ${peer.pc.sctp?.maxMessageSize ?? 'unknown'} < ${MEDIA_MESSAGE_BYTES}`);
        }
        if (link.peer.allowed() && maxMediaMessageBytes(peer.pc) >= MEDIA_MESSAGE_BYTES) room?.sendMediaReady(link.id);
        maybeMediaReady(link);
      };
      const onClose = (): void => {
        link.readyEmitted = false;
        link.queue.clear();
      };
      const onLow = (): void => {
        link.queue.pump();
        if (link.queue.pending === 0 && links.get(link.id) === link && canUseMedia(link)) events.emit('drain', { id: link.id });
      };
      const onMessage = (event: MessageEvent): void => {
        const data: unknown = event.data;
        if (!(data instanceof ArrayBuffer) || state !== 'joined' || !link.peer.allowed()) {
          link.rejected += 1;
          return;
        }
        if (data.byteLength <= MEDIA_HEADER_BYTES || data.byteLength > maxMediaMessageBytes(link.pc) || !readMediaHeader(new DataView(data)).ok) {
          link.rejected += 1;
          return;
        }
        link.received.add(data.byteLength, timers.now() as number);
        events.emit('media', { from: link.id, message: new Uint8Array(data) });
      };
      channel.addEventListener('open', onOpen);
      channel.addEventListener('close', onClose);
      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('message', onMessage);
      link.cleanup.push(() => {
        channel?.removeEventListener('open', onOpen);
        channel?.removeEventListener('close', onClose);
        channel?.removeEventListener('bufferedamountlow', onLow);
        channel?.removeEventListener('message', onMessage);
      });
      if (channel.readyState === 'open') onOpen();
    }
    events.emit('peer-join', info(link));
    if (link.peer.allowed()) onRoute(link, link.verdict);
  };

  const removeLink = (link: MediaLink): void => {
    if (links.get(link.id) !== link) return;
    links.delete(link.id);
    link.queue.clear();
    replaceVoice(link, null);
    if (link.remoteVoice) link.remoteVoice.receiver.track.enabled = false;
    for (const fn of link.cleanup) fn();
    try {
      link.channel?.close();
    } catch {
      // already closed
    }
    if (link.voiceEmitted) {
      link.voiceEmitted = null;
      events.emit('voice', { from: link.id, stream: null });
    }
  };

  const onRoute = (link: MediaLink, verdict: RouteVerdict): void => {
    link.verdict = verdict;
    if (state !== 'joined') return;
    const ready = link.peer.allowed();
    const wasReady = link.controlReady;
    if (ready) {
      if (!link.controlReady) {
        link.controlReady = true;
        if (link.channel?.readyState === 'open' && maxMediaMessageBytes(link.pc) >= MEDIA_MESSAGE_BYTES) room?.sendMediaReady(link.id);
        events.emit('peer-ready', info(link));
      }
      maybeMediaReady(link);
      if (recovery.has(link.id)) setRecovery(link.id, 'recovered', verdict.reason);
    } else {
      link.controlReady = false;
      link.readyEmitted = false;
      link.queue.clear();
    }
    syncVoice(link);
    syncRemoteVoice(link);
    if (wasReady && !ready) events.emit('peer-blocked', info(link));
  };

  const wire = (opened: PeerRoom): void => {
    cleanups.push(
      opened.on('peer-join', (peer) => addLink(peer)),
      opened.on('peer-leave', ({ id, peer }) => {
        const link = links.get(id);
        if (!link) return;
        removeLink(link);
        if (peer.everVerified && (!link.controlReady || recovery.has(id))) awaitSignaling(id, peer.verdict.reason);
        events.emit('peer-leave', { id });
      }),
      opened.on('route', ({ peer, verdict }) => {
        const link = links.get(peer.id);
        if (!link || link.peer.guard !== peer.guard) return;
        onRoute(link, verdict);
        events.emit('route', { id: peer.id, verdict });
      }),
      opened.on('authorization', ({ peer }) => {
        const link = links.get(peer.id);
        if (link?.peer.guard === peer.guard) onRoute(link, peer.verdict);
      }),
      opened.on('unverified', ({ peer }) => {
        const link = links.get(peer.id);
        if (link) syncVoice(link);
        if (peer.everVerified && !recovery.has(peer.id) && !restartIce(peer.id)) awaitSignaling(peer.id, peer.verdict.reason);
      }),
      opened.on('media-ready', ({ from }) => {
        const link = links.get(from);
        if (!link) return;
        link.remoteReady = true;
        maybeMediaReady(link);
      }),
      opened.on('ice-restart', ({ from }) => {
        const link = links.get(from);
        if (link && localDtlsRole(link.pc) === 'passive') restartIce(from);
      }),
      opened.on('control', ({ from, message, attachment }) => {
        if (state === 'joined') events.emit('control', { from, message, attachment });
      }),
      opened.on('filter', () => events.emit('filter', filterReport())),
      opened.on('diagnostic', (entry) => events.emit('diagnostic', entry)),
      opened.on('signaling-restored', () => events.emit('signaling-restored', undefined)),
    );
  };

  const checkMicrophone = async (): Promise<void> => {
    if (state !== 'joining') return;
    const track = deps.microphone;
    if (track && track.readyState === 'live') {
      const onEnded = (): void => diagnose('mic-permission-needed', null, 'microphone track ended');
      track.addEventListener('ended', onEnded);
      cleanups.push(() => track.removeEventListener('ended', onEnded));
      return;
    }
    const permission = await (env.micPermission ?? queryMicPermission)();
    if (state !== 'joining') return;
    if (permission === 'denied') diagnose('mic-permission-denied', null, null);
    else if (permission !== 'granted') diagnose('mic-permission-needed', null, `permission: ${permission}`);
  };

  const runProbe = async (): Promise<void> => {
    try {
      const report = await probeLocalCandidates(timers, env.PeerConnection, probeController.signal, undefined, env.localKinds?.().includes('private'));
      if (state === 'closed' || state === 'leaving') return;
      probeReport = { keptLocal: report.keptLocal, droppedLocal: report.droppedLocal };
      events.emit('filter', filterReport());
      if (report.keptLocal === 0) {
        const kinds = Object.entries(report.droppedKinds).map(([kind, count]) => `${kind}:${count}`).join(', ');
        diagnose('no-vpn-candidates', null, kinds || 'no local candidates');
      }
    } catch {
      // RTCPeerConnection unavailable: join() fails on its own
    }
  };

  const peerMetrics = (link: MediaLink, now: number): TransportPeerMetrics => {
    const sent = link.queue.stats();
    const voice: TransportPeerMetrics['voice'] = !voiceTrack ? 'off' : link.peer.allowed() && link.voiceTransceiver?.sender.track === voiceTrack ? 'sending' : 'blocked';
    return {
      ...info(link),
      bytesSent: sent.bytesSent,
      bytesReceived: link.received.total,
      sendBps: sent.sendRate * 8,
      receiveBps: link.received.read(now) * 8,
      queue: link.queue.state(),
      rejectedMessages: link.rejected,
      voice,
    };
  };

  const emptyQueue: MediaQueueState = { bufferedAmount: 0, highWater: 0, queuedMessages: 0, droppedFragments: 0 };

  function setVoiceTrack(track: MediaStreamTrack | null): void {
    if (state === 'leaving' || state === 'closed') return;
    removeVoiceListener?.();
    removeVoiceListener = null;
    voiceTrack = track?.kind === 'audio' && track.readyState === 'live' ? track : null;
    if (voiceTrack) {
      const active = voiceTrack;
      const stopVoice = (): void => setVoiceTrack(null);
      active.addEventListener('ended', stopVoice, { once: true });
      removeVoiceListener = () => active.removeEventListener('ended', stopVoice);
    }
    for (const link of links.values()) syncVoice(link);
  }

  function setRecovery(peer: PeerId, status: TransportRecovery['status'], reason: string, retry?: () => void, timeout: number = SESSION_TIMING.joinTimeoutMs): void {
    const current = recovery.get(peer);
    if (current?.timer != null) timers.clearTimeout(current.timer);
    recovery.delete(peer);
    const value: TransportRecovery = { peer, status, reason };
    if (status !== 'recovered') {
      if (recovery.size >= ROOM_LIMITS.maxPeers) {
        const oldest = recovery.keys().next().value;
        if (oldest !== undefined) {
          const timer = recovery.get(oldest)?.timer;
          if (timer != null) timers.clearTimeout(timer);
          recovery.delete(oldest);
        }
      }
      recovery.set(peer, { value, timer: retry ? timers.setTimeout(retry, timeout) : null });
    }
    events.emit('recovery', value);
    if (status === 'manual') diagnose('signaling-manual-recovery', peer, reason);
  }

  function awaitSignaling(peer: PeerId, reason: string): void {
    setRecovery(peer, 'signaling', reason, () => {
      const link = links.get(peer);
      if (link?.peer.allowed()) setRecovery(peer, 'recovered', link.verdict.reason);
      else setRecovery(peer, 'manual', room?.relays().open ? 'route-not-restored' : 'no-signaling-path');
    });
  }

  function restartIce(to: PeerId): boolean {
    const link = links.get(to);
    if (state !== 'joined' || link?.pc.sctp?.state !== 'connected' || link.pc.signalingState !== 'stable') return false;
    if (!room?.peer(to)?.everVerified || recovery.get(to)?.value.status === 'renegotiating') return false;
    const now = timers.now();
    if (now - link.lastRestartAt < SESSION_TIMING.routeVerifyTimeoutMs) return false;
    const ufrag = (): string | null => bundledIceDescription(link.pc.currentLocalDescription?.sdp)?.ufrag ?? null;
    const previousUfrag = ufrag();
    const role = localDtlsRole(link.pc);
    if (!previousUfrag || !role) return false;
    // A passive answerer may switch to active on an ICE restart in Firefox. The passive side
    // originates the re-offer so the answerer can keep the already active role.
    if (role === 'passive') {
      try {
        link.pc.restartIce();
      } catch {
        return false;
      }
    } else if (!room.requestIceRestart(to)) {
      return false;
    }
    link.lastRestartAt = now;
    let waiting = true;
    const reason = (): string => link.verdict.status === 'verified' ? 'remote-route-not-verified' : link.verdict.reason;
    link.peer.guard.suspend('ice-restart', () => {
      const currentUfrag = ufrag();
      return !waiting || (currentUfrag !== null && currentUfrag !== previousUfrag);
    });
    setRecovery(to, 'renegotiating', 'ice-restart', () => {
      waiting = false;
      if (link.peer.allowed()) setRecovery(to, 'recovered', link.verdict.reason);
      else if (link.pc.sctp?.state === 'connected') setRecovery(to, 'manual', reason());
      else awaitSignaling(to, reason());
      void link.peer.guard.check('ice-restart-timeout');
    }, SESSION_TIMING.routeVerifyTimeoutMs);
    return true;
  }

  return {
    on: events.on,
    invite,
    get selfId() {
      return selfId;
    },
    async join(params?: TransportJoinParams) {
      if (state !== 'idle') throw new Error(`transport already ${state}`);
      if (!params && !invite) throw new TypeError('A room invite is required.');
      if (params && !params.password) throw new TypeError('A room password is required (never empty).');
      state = 'joining';
      let opened: PeerRoom;
      try {
        const joinedRoom = params ?? await deriveRoomJoinParams(invite!);
        await checkMicrophone();
        if (state !== 'joining') throw new Error('transport left while joining');
        if (env.probe !== false) void runProbe();
        opened = createPeerRoom({
          timers,
          env,
          roomId: joinedRoom.roomId,
          password: joinedRoom.password,
          passive: false,
          maxUsers: ROOM_LIMITS.maxPeers,
          categories: ROOM_CATEGORIES,
          reserveAudio: true,
        });
        room = opened;
        wire(opened);
        await opened.ready;
      } catch (error) {
        if (state === 'joining') {
          probeController.abort();
          for (const dispose of cleanups.splice(0)) dispose();
          for (const link of [...links.values()]) removeLink(link);
          removeVoiceListener?.();
          removeVoiceListener = null;
          voiceTrack = null;
          room = null;
          state = 'closed';
          events.clear();
        }
        throw error;
      }
      if (state !== 'joining') throw new Error('transport left while joining');
      selfId = opened.selfId;
      state = 'joined';
      for (const link of links.values()) {
        onRoute(link, link.verdict);
      }
    },
    leave() {
      if (leavePromise) return leavePromise;
      if (state === 'closed') return Promise.resolve();
      const opened = room;
      state = 'leaving';
      probeController.abort();
      leavePromise = Promise.resolve().then(async () => {
        for (const link of [...links.values()]) removeLink(link);
        for (const dispose of cleanups.splice(0)) dispose();
        for (const { timer } of recovery.values()) if (timer !== null) timers.clearTimeout(timer);
        recovery.clear();
        removeVoiceListener?.();
        removeVoiceListener = null;
        voiceTrack = null;
        room = null;
        await opened?.leave();
      }).finally(() => {
        state = 'closed';
        events.clear();
      });
      return leavePromise;
    },
    restartIce,
    peers() {
      return [...links.values()].map(info);
    },
    sendControl(to: PeerId | 'all', message: ControlMessage, attachment?: ArrayBuffer) {
      if (state !== 'joined' || !room) return 0;
      const category = CONTROL_CATEGORY[message.t];
      if (category === 'transport' || category === 'lobby') return 0;
      return room.send(category, to, message, attachment ?? null);
    },
    sendMedia(to, message, deadline): MediaSendResult {
      if (state !== 'joined') return 'closed';
      const link = links.get(to);
      if (!link || !link.channel || link.channel.readyState === 'closed' || link.channel.readyState === 'closing') return 'closed';
      const limit = maxMediaMessageBytes(link.pc);
      if (limit < MEDIA_MESSAGE_BYTES || message.byteLength > limit) {
        if (!link.tooLargeReported) {
          link.tooLargeReported = true;
          diagnose('media-message-too-large', to, `${message.byteLength} > ${limit}`);
        }
        return 'blocked';
      }
      if (!canUseMedia(link)) return 'blocked';
      return link.queue.enqueue(message, deadline);
    },
    mediaQueue(to: PeerId) {
      return links.get(to)?.queue.state() ?? emptyQueue;
    },
    setVoiceTrack,
    metrics(): TransportMetrics {
      const now = timers.now() as number;
      const peers = [...links.values()].map((link) => peerMetrics(link, now));
      return {
        at: timers.now(),
        state,
        relays: room?.relays() ?? { open: 0, total: 0 },
        filter: filterReport(),
        uploadBps: peers.reduce((sum, peer) => sum + peer.sendBps, 0),
        downloadBps: peers.reduce((sum, peer) => sum + peer.receiveBps, 0),
        peers,
        recovery: [...recovery.values()].map(({ value }) => value),
      };
    },
  };
}

