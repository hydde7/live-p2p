import type { PeerId } from '../contracts';

export interface VoiceOutput {
  setStream(peer: PeerId, stream: MediaStream | null): void;
  setMuted(muted: boolean): void;
  close(): void;
}

/** Keep remote audio out of the video player (voice follows the live conversation). */
export function createVoiceOutput(): VoiceOutput {
  const outputs = new Map<PeerId, { readonly audio: HTMLAudioElement; blocked: boolean }>();
  let silenced = false;

  const play = (output: { readonly audio: HTMLAudioElement; blocked: boolean }): void => {
    output.blocked = false;
    void output.audio.play().catch((error: unknown) => {
      output.blocked = output.audio.srcObject !== null && error instanceof DOMException && error.name === 'NotAllowedError';
    });
  };

  const retry = (): void => {
    for (const output of outputs.values()) if (output.blocked) play(output);
  };

  const remove = (peer: PeerId): void => {
    const output = outputs.get(peer);
    if (!output) return;
    outputs.delete(peer);
    output.audio.pause();
    output.audio.srcObject = null;
  };

  document.addEventListener('click', retry, true);
  document.addEventListener('keydown', retry, true);
  return {
    setStream(peer, stream) {
      if (outputs.get(peer)?.audio.srcObject === stream) return;
      remove(peer);
      if (!stream) return;
      const audio = new Audio();
      audio.srcObject = stream;
      audio.muted = silenced;
      const output = { audio, blocked: false };
      outputs.set(peer, output);
      play(output);
    },
    setMuted(muted) {
      silenced = muted;
      for (const output of outputs.values()) output.audio.muted = muted;
    },
    close() {
      document.removeEventListener('click', retry, true);
      document.removeEventListener('keydown', retry, true);
      for (const peer of outputs.keys()) remove(peer);
    },
  };
}
