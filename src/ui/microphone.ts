// Microphone gate. Browsers hide the VPN address (they mask it with mDNS) until the page has the microphone
// permission, and the permission only counts for connections created afterwards.
// So the page asks BEFORE the lobby search and BEFORE the session creates any RTCPeerConnection.
import type { SessionUiHooks } from '../contracts';
import { openModal } from './dialog';
import { h } from './dom';
import { helpLink } from './help-link';
import { MICROPHONE_TEXT } from './text';

export type MicrophonePermission = 'granted' | 'denied' | 'prompt' | 'unknown';
export type MicrophoneResult =
  | { readonly ok: true; readonly track: MediaStreamTrack | null }
  | { readonly ok: false; readonly reason: 'denied' | 'unavailable' };

export interface MicrophoneGate {
  readonly hooks: SessionUiHooks;
  permission(): Promise<MicrophonePermission>;
  /** Call it inside a click. */
  allow(keep: boolean, signal?: AbortSignal): Promise<MicrophoneResult>;
  track(): MediaStreamTrack | null;
  release(): void;
}

export const isFirefox = (): boolean => /Firefox\//.test(navigator.userAgent);

export function createMicrophoneGate(): MicrophoneGate {
  let held: MediaStreamTrack | null = null;
  let generation = 0;

  const liveHeld = (): MediaStreamTrack | null => (held && held.readyState === 'live' ? held : null);

  async function permission(): Promise<MicrophonePermission> {
    try {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      return status.state;
    } catch {
      return 'unknown';
    }
  }

  async function allow(keep: boolean, signal?: AbortSignal): Promise<MicrophoneResult> {
    signal?.throwIfAborted();
    const attempt = generation;
    const alive = liveHeld();
    if (alive) return { ok: true, track: alive };
    if (!navigator.mediaDevices?.getUserMedia) return { ok: false, reason: 'unavailable' };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const track = stream.getAudioTracks()[0] ?? null;
      const shared = liveHeld();
      if (signal?.aborted || attempt !== generation || shared) {
        for (const item of stream.getTracks()) item.stop();
        return shared && !signal?.aborted && attempt === generation ? { ok: true, track: shared } : { ok: false, reason: 'unavailable' };
      }
      for (const item of stream.getTracks()) if (item !== track) item.stop();
      if (!track) return { ok: false, reason: 'unavailable' };
      track.enabled = false;
      // Firefox only exposes the VPN address while a capture is active, so it must be kept there.
      if (keep || isFirefox()) {
        held = track;
        return { ok: true, track };
      }
      track.stop();
      return { ok: true, track: null };
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      return { ok: false, reason: name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError' ? 'unavailable' : 'denied' };
    }
  }

  function release(): void {
    generation++;
    held?.stop();
    held = null;
  }

  function askWithDialog(signal?: AbortSignal): Promise<MediaStreamTrack | null> {
    signal?.throwIfAborted();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (track: MediaStreamTrack | null): void => {
        if (settled) return;
        settled = true;
        controller.abort();
        signal?.removeEventListener('abort', abort);
        modal.close('done');
        resolve(track);
      };
      const controller = new AbortController();
      const abort = (): void => finish(null);
      const status = h('p', { class: 'modal-text modal-status', role: 'alert' });
      const show = (reason: 'denied' | 'unavailable' | null): void => {
        status.textContent = reason === 'denied' ? `${MICROPHONE_TEXT.deniedTitle}. ${MICROPHONE_TEXT.deniedBody}` : reason === 'unavailable' ? MICROPHONE_TEXT.unavailable : '';
        allowButton.textContent = reason ? MICROPHONE_TEXT.retry : MICROPHONE_TEXT.allow;
        laterButton.textContent = reason ? MICROPHONE_TEXT.continueWithout : MICROPHONE_TEXT.later;
      };
      const allowButton = h('button', {
        type: 'button',
        class: 'button button--primary',
        onclick: () => {
          allowButton.disabled = true;
          void allow(true, controller.signal).then((result) => {
            if (settled) return;
            allowButton.disabled = false;
            if (result.ok) finish(result.track);
            else {
              show(result.reason);
              allowButton.focus();
            }
          });
        },
        text: MICROPHONE_TEXT.allow,
      });
      signal?.addEventListener('abort', abort, { once: true });
      const laterButton = h('button', { type: 'button', class: 'button', onclick: () => finish(null), text: MICROPHONE_TEXT.later });
      const modal = openModal({
        title: MICROPHONE_TEXT.title,
        className: 'modal-microphone',
        body: [
          h('p', { class: 'modal-text', text: MICROPHONE_TEXT.why }),
          h('p', { class: 'modal-text modal-note', text: MICROPHONE_TEXT.privacy }),
          status,
          h('div', { class: 'modal-actions' }, laterButton, allowButton),
          h('p', { class: 'modal-foot' }, helpLink('microfone', MICROPHONE_TEXT.more)),
        ],
        initialFocus: '.button--primary',
      });
      void modal.closed.then(() => finish(null));
    });
  }

  const hooks: SessionUiHooks = {
    async requestMicrophone(signal) {
      signal?.throwIfAborted();
      const alive = liveHeld();
      if (alive) return alive;
      if ((await permission()) === 'granted') {
        const result = await allow(true, signal);
        return result.ok ? result.track : null;
      }
      return askWithDialog(signal);
    },
  };

  return { hooks, permission, allow, track: liveHeld, release };
}
