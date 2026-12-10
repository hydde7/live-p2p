import type { PeerId, TransportEvents, TransportPeerInfo, TransportPort, Unsubscribe, VoiceState } from '../contracts';
import type { VoiceOutput } from './voice';

// The VPN transport exposes these capabilities on the same connection that carries room control.
type VoiceTransportEvents = TransportEvents & {
  'peer-ready': TransportPeerInfo;
  'peer-blocked': TransportPeerInfo;
  voice: { readonly from: PeerId; readonly stream: MediaStream | null };
};

interface VoiceTransport extends TransportPort {
  on<K extends keyof VoiceTransportEvents>(event: K, handler: (payload: VoiceTransportEvents[K]) => void): Unsubscribe;
  setVoiceTrack(track: MediaStreamTrack | null): void;
}

export function voiceTransportFor(transport: TransportPort): VoiceTransport | null {
  return 'setVoiceTrack' in transport && typeof transport.setVoiceTrack === 'function' ? transport as VoiceTransport : null;
}

async function requestMicrophone(): Promise<MediaStreamTrack> {
  const devices = globalThis.navigator?.mediaDevices;
  if (!devices?.getUserMedia) throw new DOMException('Microphone capture unavailable', 'NotSupportedError');
  const stream = await devices.getUserMedia({ audio: true, video: false });
  const track = stream.getAudioTracks().find((candidate) => candidate.readyState === 'live');
  for (const other of stream.getTracks()) if (other !== track) other.stop();
  if (!track) throw new DOMException('No audio track', 'NotFoundError');
  track.enabled = false;
  return track;
}

export function createVoiceControl(transport: TransportPort, onState: (state: VoiceState) => void) {
  const voiceTransport = voiceTransportFor(transport);
  const streams = new Map<PeerId, MediaStream>();
  const talking = new Map<PeerId, boolean>();
  let started = false;
  let primed: MediaStreamTrack | null = null;
  let active: MediaStreamTrack | null = null;
  let output: VoiceOutput | null = null;
  let opening: { readonly controller: AbortController; readonly done: Promise<void> } | null = null;
  let muted = true;
  let deafened = false;
  let permission: VoiceState['permission'] = 'prompt';
  let lastState: VoiceState | null = null;

  function report(): void {
    const speakers = output ? [...streams.keys()].filter((peer) => talking.get(peer)).sort() : [];
    const state: VoiceState = { enabled: output !== null, muted, deafened, speakers, permission };
    if (lastState?.enabled === state.enabled && lastState.muted === muted && lastState.deafened === deafened &&
        lastState.permission === permission &&
        lastState.speakers.length === speakers.length && speakers.every((peer, index) => lastState?.speakers[index] === peer)) return;
    lastState = state;
    onState(state);
  }

  function announce(to: PeerId | 'all' = 'all'): void {
    transport.sendControl(to, { t: 'voice-state', enabled: output !== null, muted });
  }

  function updateSpeaker(peer: PeerId): void {
    output?.setStream(peer, talking.get(peer) ? streams.get(peer) ?? null : null);
    report();
  }

  function release(): void {
    const track = active;
    active = null;
    if (track) {
      track.removeEventListener('ended', onEnded);
      track.enabled = false;
      voiceTransport?.setVoiceTrack(null);
      if (track !== primed) track.stop();
    }
    output?.close();
    output = null;
    muted = true;
    deafened = false;
  }

  function disable(): void {
    const wasEnabled = output !== null;
    opening?.controller.abort();
    opening = null;
    release();
    if (wasEnabled) announce();
    report();
  }

  function onEnded(): void {
    disable();
  }

  async function enable(signal: AbortSignal): Promise<void> {
    const supplied = primed?.readyState === 'live' ? primed : null;
    const track = supplied ?? await requestMicrophone();
    if (signal.aborted) {
      if (!supplied) track.stop();
      throw signal.reason;
    }
    active = track;
    permission = 'granted';
    const { createVoiceOutput } = await import('./voice');
    signal.throwIfAborted();
    if (track.readyState !== 'live') throw new DOMException('Microphone track ended', 'NotReadableError');
    output = createVoiceOutput();
    output.setMuted(deafened);
    track.enabled = !muted;
    track.addEventListener('ended', onEnded, { once: true });
    voiceTransport?.setVoiceTrack(track);
    for (const peer of streams.keys()) updateSpeaker(peer);
    announce();
    report();
  }

  return {
    start(track: MediaStreamTrack | null) {
      started = true;
      primed = track;
      if (track) track.enabled = false;
      permission = track?.readyState === 'live' ? 'granted' : 'prompt';
      report();
    },
    stop() {
      started = false;
      disable();
      primed?.stop();
      primed = null;
      streams.clear();
      talking.clear();
      lastState = null;
    },
    setVoice(enabled: boolean): Promise<void> {
      if (!enabled) {
        disable();
        return Promise.resolve();
      }
      if (!started) return Promise.reject(new DOMException('Voice is outside a room', 'InvalidStateError'));
      if (!voiceTransport) return Promise.reject(new DOMException('Voice transport unavailable', 'NotSupportedError'));
      if (opening) return opening.done;
      if (output) return Promise.resolve();
      const controller = new AbortController();
      muted = false;
      const done = enable(controller.signal).catch((error: unknown) => {
        if (!controller.signal.aborted) {
          if (error instanceof Error && error.name === 'NotAllowedError') permission = 'denied';
          release();
          report();
        }
        throw error;
      }).finally(() => {
        if (opening?.controller === controller) opening = null;
      });
      opening = { controller, done };
      return done;
    },
    setMuted(next: boolean) {
      if ((!output && !opening) || next === muted) return;
      muted = next;
      if (output && active) {
        active.enabled = !muted;
        announce();
        report();
      }
    },
    setDeafened(next: boolean) {
      if (!output || next === deafened) return;
      deafened = next;
      output.setMuted(deafened);
      report();
    },
    receiveState(from: PeerId, enabled: boolean, peerMuted: boolean) {
      talking.set(from, enabled && !peerMuted);
      updateSpeaker(from);
    },
    receiveStream(from: PeerId, stream: MediaStream | null) {
      if (stream) streams.set(from, stream);
      else streams.delete(from);
      updateSpeaker(from);
    },
    removePeer(peer: PeerId) {
      streams.delete(peer);
      talking.delete(peer);
      updateSpeaker(peer);
    },
    announce,
  };
}
