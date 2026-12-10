import '../styles/room.css';
import {
  MEDIA,
  QUALITIES,
  SESSION_TIMING,
  type BannerEvent,
  type CaptureError,
  type MemberView,
  type QualityPreference,
  type RoomHandle,
  type RoomSnapshot,
  type Unsubscribe,
} from '../contracts';
import { confirmModal } from './dialog';
import { h, prefersReducedMotion, type Child } from './dom';
import { formatMs } from './format';
import { helpLink } from './help-link';
import type { Unmount } from './home';
import { brand, icon } from './icons';
import { ROOM_TEXT } from './room-text';
import { copyButton, createChatPanel, createDiagnosticsPanel, createPeoplePanel, describePlayback } from './room-side';
import { bannerText, blockingAlerts, deriveStatus, hasDiagnostic, normalizeCaptureError, type StatusView } from './status';
import { loadVolume, saveVolume } from './storage';
import { DIAGNOSTIC_TEXT, HELP_LINK_LABEL, helpAnchorOf } from './text';

type AskReason = 'founded' | 'elected' | 'handoff-offer' | 'capture-ended';

interface CaptureAsk {
  readonly reason: AskReason;
  readonly fromNick: string | null;
  readonly endsAt: number | null;
  readonly key: string;
}

const MAX_FLOATERS = 24;
const BANNER_MS = 6000;
const RENDER_INTERVAL_MS = 100;

export function mountRoom(root: HTMLElement, room: RoomHandle): Unmount {
  let snapshot: RoomSnapshot = room.snapshot();
  const offs: Unsubscribe[] = [];
  const timers = new Set<number>();
  let destroyed = false;
  let lastRender = 0;
  let renderTimer = 0;

  let eventAsk: CaptureAsk | null = null;
  let captureBusy = false;
  let captureError: CaptureError | null = null;
  let captureSignature = '';
  let recoverySignature = '';
  let alertsSignature = '';
  let handoffBusyFor: string | null = null;
  let voice = { enabled: false, muted: true, busy: false, error: null as 'denied' | 'failed' | null };
  let leaving = false;
  let reactionTotal = 0;

  const later = (fn: () => void, ms: number): number => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  };

  const live = h('p', { class: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
  const announce = (message: string): void => {
    live.textContent = '';
    later(() => {
      live.textContent = message;
    }, 30);
  };

  const roomTitle = h('h1', { class: 'room-title' });
  const liveTag = h('span', { class: 'tag tag--live' });
  const hostName = h('span', { class: 'room-host-name' });
  const copyInvite = copyButton(ROOM_TEXT.bar.copyInvite, () => snapshot.room?.inviteLink ?? '', announce, 'button button--primary');
  const leaveButton = h('button', { type: 'button', class: 'button', onclick: () => void onLeave() }, icon('leave', 18), h('span', { text: ROOM_TEXT.bar.leave }));
  const helpButton = h('button', { type: 'button', class: 'button button--ghost', onclick: () => void import('./help').then((help) => help.openHelp('')) }, icon('help', 18), h('span', { text: ROOM_TEXT.bar.help }));

  const statusDot = h('span', { class: 'status-dot', 'aria-hidden': 'true' });
  const statusHeadline = h('strong', { class: 'status-headline' });
  const statusDetail = h('span', { class: 'status-detail' });
  const statusHelp = h('span', { class: 'status-help' });
  const statusTags = h('span', { class: 'status-tags mono' });
  const statusLine = h('div', { class: 'status', role: 'status', 'data-tone': 'info' }, statusDot, h('p', { class: 'status-text' }, statusHeadline, ' ', statusDetail, ' ', statusHelp), statusTags);

  const captureSlot = h('section', { class: 'action action--capture', hidden: true, 'aria-live': 'polite' });
  const recoverySlot = h('section', { class: 'action action--recovery', hidden: true });
  const alertsSlot = h('section', { class: 'action action--alerts', hidden: true, 'aria-label': ROOM_TEXT.alerts.title });

  const video = h('video', { class: 'stage-video', playsinline: true, 'aria-label': ROOM_TEXT.stage.videoLabel });
  video.volume = loadVolume();
  const overlayTitle = h('p', { class: 'stage-title' });
  const overlayDetail = h('p', { class: 'stage-detail' });
  const overlayDots = h('span', { class: 'dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'));
  const overlay = h('div', { class: 'stage-overlay', 'aria-hidden': 'true' }, overlayDots, overlayTitle, overlayDetail);
  const playButton = h('button', { type: 'button', class: 'button button--primary stage-play', hidden: true, onclick: () => void startPlayback(true) }, h('span', { text: ROOM_TEXT.stage.playWithSound }), h('span', { class: 'stage-play-hint', text: ROOM_TEXT.stage.playHint }));
  const floaterLayer = h('div', { class: 'floaters', 'aria-hidden': 'true' });
  const bannerSlot = h('div', { class: 'banner-slot', role: 'status', 'aria-live': 'polite' });
  const debugOverlay = h('p', { class: 'debug-overlay mono', hidden: true, 'aria-hidden': 'true' });
  const stage = h('div', { class: 'stage', 'data-live': 'false' }, video, overlay, playButton, floaterLayer, bannerSlot, debugOverlay);

  const muteButton = h('button', { type: 'button', class: 'icon-button', onclick: () => { video.muted = !video.muted; syncVolume(); } });
  const volumeSlider = h('input', { type: 'range', class: 'slider', min: '0', max: '100', step: '5', value: String(Math.round(video.volume * 100)), 'aria-label': ROOM_TEXT.controls.volume });
  volumeSlider.addEventListener('input', () => {
    video.volume = Number(volumeSlider.value) / 100;
    if (video.volume > 0) video.muted = false;
    saveVolume(video.volume);
    syncVolume();
  });
  const fullscreenButton = h('button', { type: 'button', class: 'icon-button', 'aria-pressed': 'false', onclick: () => void toggleFullscreen() });
  const autoQualityOption = h('option', { value: 'auto', text: ROOM_TEXT.controls.qualityAuto });
  const qualitySelect = h(
    'select',
    { class: 'select', id: 'quality-select' },
    autoQualityOption,
    ...QUALITIES.map(quality => h('option', { value: quality, text: quality })),
  );
  qualitySelect.addEventListener('change', () => room.setQualityPreference(qualitySelect.value as QualityPreference));
  const delayValue = h('output', { class: 'delay-value mono', 'aria-live': 'polite' });
  const delayLess = h('button', { type: 'button', class: 'icon-button', 'aria-label': ROOM_TEXT.controls.delayLess, onclick: () => stepDelay(-500) }, h('span', { 'aria-hidden': 'true', text: '−' }));
  const delayMore = h('button', { type: 'button', class: 'icon-button', 'aria-label': ROOM_TEXT.controls.delayMore, onclick: () => stepDelay(500) }, h('span', { 'aria-hidden': 'true', text: '+' }));
  const delayHint = h('p', { class: 'visually-hidden', id: 'delay-hint', text: ROOM_TEXT.controls.delayHint });
  delayLess.setAttribute('aria-describedby', 'delay-hint');
  delayMore.setAttribute('aria-describedby', 'delay-hint');

  const reactionCount = h('span', { class: 'reaction-count mono' });
  const reactionButton = h('button', { type: 'button', class: 'button reaction', title: ROOM_TEXT.reactions.heart, onclick: () => room.sendReaction('heart') },
    h('span', { 'aria-hidden': 'true', text: '♡' }), ROOM_TEXT.reactions.button, reactionCount);

  const voiceButton = h('button', { type: 'button', class: 'button', onclick: () => void toggleVoice() });
  const muteVoiceButton = h('button', { type: 'button', class: 'button', hidden: true, onclick: () => toggleMute() });
  const voiceMessage = h('p', { class: 'control-message', role: 'status' });
  const reserveButton = h('button', { type: 'button', class: 'button', onclick: () => onReserve() });
  const reserveNote = h('p', { class: 'control-note' });
  const stopButton = h('button', { type: 'button', class: 'button button--danger-outline', hidden: true, onclick: () => void onStop(), text: ROOM_TEXT.host.stop });
  const handoffNote = h('p', { class: 'control-message handoff-note', role: 'status' });

  const controls = h(
    'div',
    { class: 'controls' },
    h(
      'div',
      { class: 'control-group control-group--video', role: 'group', 'aria-label': ROOM_TEXT.controls.group },
      muteButton,
      volumeSlider,
      fullscreenButton,
      h('div', { class: 'control-field' }, h('label', { for: 'quality-select', text: ROOM_TEXT.controls.quality }), qualitySelect),
      h('div', { class: 'control-field' }, h('span', { class: 'control-label', text: ROOM_TEXT.controls.delay }), h('div', { class: 'stepper' }, delayLess, delayValue, delayMore), delayHint),
    ),
    h(
      'div',
      { class: 'control-row' },
      reactionButton,
      h(
        'div',
        { class: 'control-group control-group--room', role: 'group', 'aria-label': `${ROOM_TEXT.voice.group} e ${ROOM_TEXT.reserve.group.toLowerCase()}` },
        voiceButton,
        muteVoiceButton,
        reserveButton,
        stopButton,
      ),
    ),
    h('div', { class: 'control-notes' }, voiceMessage, reserveNote, handoffNote),
  );

  const chat = createChatPanel((text) => room.sendChat(text));
  const people = createPeoplePanel({ announce, onPass: (member) => void onPass(member) });
  const diagnostics = createDiagnosticsPanel();
  const debugId = 'debug-toggle';
  const debugToggle = h('input', { type: 'checkbox', id: debugId });
  debugToggle.addEventListener('change', () => {
    debugOverlay.hidden = !debugToggle.checked;
    renderNow();
  });
  diagnostics.element.prepend(h('label', { class: 'check check--debug', for: debugId }, debugToggle, h('span', { text: ROOM_TEXT.controls.debug })));

  const tabDefs = [
    { id: 'chat', label: ROOM_TEXT.tabs.chat, panel: chat.element },
    { id: 'people', label: ROOM_TEXT.tabs.people, panel: people.element },
    { id: 'diagnostics', label: ROOM_TEXT.tabs.diagnostics, panel: diagnostics.element },
  ] as const;
  const tabButtons = new Map<string, HTMLButtonElement>();
  const tabBadges = new Map<string, HTMLElement>();
  const tabList = h('div', { class: 'tabs', role: 'tablist', 'aria-label': ROOM_TEXT.tabs.label });
  const panels = h('div', { class: 'tab-panels' });
  const selectTab = (id: string, focus: boolean): void => {
    for (const def of tabDefs) {
      const selected = def.id === id;
      const button = tabButtons.get(def.id);
      button?.setAttribute('aria-selected', String(selected));
      button?.setAttribute('tabindex', selected ? '0' : '-1');
      def.panel.parentElement?.toggleAttribute('hidden', !selected);
      if (selected && focus) button?.focus();
    }
  };
  for (const def of tabDefs) {
    const badge = h('span', { class: 'tab-badge mono', hidden: true });
    const button = h('button', { type: 'button', class: 'tab', role: 'tab', id: `tab-${def.id}`, 'aria-controls': `panel-${def.id}`, 'aria-selected': 'false', tabindex: '-1' }, h('span', { text: def.label }), badge);
    button.addEventListener('click', () => selectTab(def.id, false));
    button.addEventListener('keydown', (event) => {
      const index = tabDefs.findIndex((item) => item.id === def.id);
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        selectTab(tabDefs[event.key === 'Home' ? 0 : tabDefs.length - 1]?.id ?? def.id, true);
      } else if (step) {
        event.preventDefault();
        selectTab(tabDefs[(index + step + tabDefs.length) % tabDefs.length]?.id ?? def.id, true);
      }
    });
    tabButtons.set(def.id, button);
    tabBadges.set(def.id, badge);
    tabList.appendChild(button);
    panels.appendChild(h('div', { class: 'tab-panel', id: `panel-${def.id}`, role: 'tabpanel', 'aria-labelledby': `tab-${def.id}`, hidden: true }, def.panel));
  }

  const container = h(
    'div',
    { class: 'room' },
    h(
      'header',
      { class: 'room-bar' },
      brand(true),
      h('div', { class: 'room-heading' }, roomTitle, liveTag, h('p', { class: 'room-host' }, `${ROOM_TEXT.bar.host}: `, hostName)),
      h('div', { class: 'room-actions' }, copyInvite, helpButton, leaveButton),
    ),
    h(
      'div',
      { class: 'room-body' },
      h('main', { class: 'stage-col', id: 'main' }, captureSlot,
        h('section', { class: 'player-card', 'aria-label': ROOM_TEXT.stage.videoLabel }, stage, controls),
        statusLine, recoverySlot, alertsSlot),
      h('aside', { class: 'side-col' }, tabList, panels),
    ),
    live,
  );

  function syncVolume(): void {
    const silent = video.muted || video.volume === 0;
    muteButton.replaceChildren(icon(silent ? 'volume-off' : 'volume', 22));
    muteButton.setAttribute('aria-label', silent ? ROOM_TEXT.controls.unmute : ROOM_TEXT.controls.mute);
    muteButton.setAttribute('aria-pressed', String(silent));
    volumeSlider.value = String(Math.round((video.muted ? 0 : video.volume) * 100));
  }

  function syncFullscreen(): void {
    const on = document.fullscreenElement === stage;
    fullscreenButton.replaceChildren(icon('fullscreen', 22));
    fullscreenButton.setAttribute('aria-label', on ? ROOM_TEXT.controls.exitFullscreen : ROOM_TEXT.controls.fullscreen);
    fullscreenButton.setAttribute('aria-pressed', String(on));
  }

  async function toggleFullscreen(): Promise<void> {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await stage.requestFullscreen();
    } catch {
    }
  }

  async function startPlayback(fromClick: boolean): Promise<void> {
    try {
      if (fromClick) video.muted = false;
      await video.play();
      playButton.hidden = true;
    } catch {
      if (snapshot.playback.status === 'live') playButton.hidden = false;
    }
    syncVolume();
  }

  const onMediaState = (): void => renderNow();
  video.addEventListener('playing', onMediaState);
  video.addEventListener('pause', onMediaState);
  video.addEventListener('volumechange', syncVolume);
  document.addEventListener('fullscreenchange', syncFullscreen);
  syncVolume();
  syncFullscreen();

  const bannerQueue: string[] = [];
  let bannerBusy = false;
  function showBanner(text: string): void {
    bannerQueue.push(text);
    if (!bannerBusy) nextBanner();
  }
  function nextBanner(): void {
    const text = bannerQueue.shift();
    if (text === undefined) {
      bannerBusy = false;
      return;
    }
    bannerBusy = true;
    const banner = h('p', { class: 'banner is-in', text });
    bannerSlot.replaceChildren(banner);
    later(() => {
      banner.classList.remove('is-in');
      banner.classList.add('is-out');
      const done = (): void => {
        banner.remove();
        nextBanner();
      };
      if (prefersReducedMotion()) done();
      else {
        banner.addEventListener('animationend', done, { once: true });
        later(done, 400);
      }
    }, BANNER_MS);
  }

  const floaterPool: HTMLElement[] = [];
  let floatersCreated = 0;
  function onReaction(): void {
    reactionCount.textContent = String(++reactionTotal);
    if (prefersReducedMotion()) return;
    let node = floaterPool.pop();
    if (!node) {
      if (floatersCreated >= MAX_FLOATERS) return;
      floatersCreated += 1;
      const created = h('span', { class: 'floater', text: '♥' });
      created.addEventListener('animationend', () => {
        created.classList.remove('is-rising');
        created.hidden = true;
        floaterPool.push(created);
      });
      floaterLayer.appendChild(created);
      node = created;
    }
    node.style.left = `${75 + Math.random() * 15}%`;
    node.hidden = false;
    node.classList.remove('is-rising');
    void node.offsetWidth;
    node.classList.add('is-rising');
  }

  const addChat: (item: Parameters<typeof chat.addChat>[0]) => void = item => {
    chat.addChat(item, { isSelf: item.author === snapshot.self.id, isHolder: snapshot.authority?.holder === item.author });
  };

  function updateCaptureAsk(request: RoomSnapshot['captureRequest']): void {
    if (!request || request.reason === 'elected') {
      if (request !== undefined) eventAsk = null;
      return;
    }
    const { reason, deadline, from } = request;
    const key = `${reason}:${from ?? ''}:${deadline ?? ''}`;
    const fromNick = from ? snapshot.members.find(member => member.id === from)?.nick ?? null : null;
    if (eventAsk?.key === key) {
      eventAsk = { ...eventAsk, fromNick };
      return;
    }
    const endsAt = reason === 'handoff-offer' && deadline !== null
      ? performance.now() + SESSION_TIMING.handoffAcceptTimeoutMs : null;
    eventAsk = { reason, fromNick, endsAt, key };
    captureError = null;
  }

  function currentAsk(): CaptureAsk | null {
    const authority = snapshot.authority;
    const selfId = snapshot.self.id;
    const selfHolder = authority !== null && authority.holder === selfId && selfId !== null;
    if (eventAsk) {
      const expired = eventAsk.endsAt !== null && performance.now() > eventAsk.endsAt + 1500;
      const done =
        (eventAsk.reason === 'handoff-offer' && (selfHolder || expired)) ||
        (eventAsk.reason === 'capture-ended' && selfHolder && (snapshot.playback.status === 'live' || snapshot.playback.status === 'starting'));
      if (done) eventAsk = null;
    }
    if (eventAsk) return eventAsk;
    if (authority && selfHolder && authority.state === 'holder-awaiting-capture') {
      const reason: AskReason = authority.epoch <= 1 ? 'founded' : 'elected';
      return { reason, fromNick: null, endsAt: null, key: `${reason}:${authority.epoch}` };
    }
    return null;
  }

  function onShare(): void {
    if (captureBusy) return;
    // getDisplayMedia needs the click's transient activation, so shareTab() is called before anything else.
    let promise: Promise<void>;
    try {
      promise = room.shareTab();
    } catch (error) {
      promise = Promise.reject(error);
    }
    captureBusy = true;
    captureError = null;
    renderNow();
    promise.then(
      () => {
        captureBusy = false;
        eventAsk = null;
        renderNow();
      },
      (reason: unknown) => {
        captureBusy = false;
        captureError = normalizeCaptureError(reason);
        renderNow();
        captureSlot.querySelector<HTMLElement>('.button--primary')?.focus();
      },
    );
  }

  function onDecline(): void {
    room.declineHost();
    eventAsk = null;
    captureError = null;
    renderNow();
  }

  function onReserve(): void {
    const state = snapshot.self.reserve;
    if (state === 'ready' || state === 'requesting') {
      room.stopReserve();
      return;
    }
    // Same rule as onShare: the capture prompt must open inside the click.
    let promise: Promise<void>;
    try {
      promise = room.becomeReserve();
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise.catch((reason: unknown) => {
      captureError = normalizeCaptureError(reason);
      announce(ROOM_TEXT.capture.errors[captureError].message);
      reserveNote.textContent = ROOM_TEXT.capture.errors[captureError].message;
    });
  }

  async function onPass(member: MemberView): Promise<void> {
    if (handoffBusyFor) return;
    const ok = await confirmModal({
      title: ROOM_TEXT.host.passTitle,
      message: ROOM_TEXT.host.passTo(member.nick),
      confirm: ROOM_TEXT.host.passConfirm,
      cancel: ROOM_TEXT.host.cancel,
    });
    if (!ok) return;
    handoffBusyFor = member.nick;
    handoffNote.textContent = ROOM_TEXT.host.passing(member.nick);
    renderNow();
    let message: string;
    try {
      message = ROOM_TEXT.host.handoffResult[await room.passHostTo(member.id)];
    } catch {
      message = ROOM_TEXT.host.handoffResult.failed;
    }
    handoffBusyFor = null;
    handoffNote.textContent = message;
    announce(message);
    later(() => {
      if (handoffNote.textContent === message) handoffNote.textContent = '';
    }, 8000);
    renderNow();
  }

  async function onStop(): Promise<void> {
    await room.stopStreaming().catch(() => undefined);
  }

  async function onLeave(): Promise<void> {
    if (leaving) return;
    const self = snapshot.members.find((member) => member.isSelf);
    if (self?.isHolder && snapshot.members.length > 1) {
      const ok = await confirmModal({ title: ROOM_TEXT.host.leaveTitle, message: ROOM_TEXT.host.leaveMessage, confirm: ROOM_TEXT.bar.leave, cancel: ROOM_TEXT.host.cancel });
      if (!ok) return;
    }
    leaving = true;
    leaveButton.disabled = true;
    await room.leave().catch(() => undefined);
  }

  function stepDelay(delta: number): void {
    const next = Math.min(MEDIA.maxPlayoutDelayMs, Math.max(MEDIA.minPlayoutDelayMs, snapshot.playback.playoutDelayMs + delta));
    if (next !== snapshot.playback.playoutDelayMs) room.setPlayoutDelay(next);
  }

  async function toggleVoice(): Promise<void> {
    if (voice.busy) return;
    const next = !voice.enabled;
    voice = { ...voice, busy: true, error: null };
    renderNow();
    try {
      await room.setVoice(next);
      voice = { enabled: next, muted: !next, busy: false, error: null };
      if (next) room.setMuted(false);
      if (next) voice = { ...voice, muted: false };
    } catch (error) {
      const name = (error as { name?: string; code?: string } | null)?.name;
      const code = (error as { code?: string } | null)?.code;
      voice = { ...voice, busy: false, error: name === 'NotAllowedError' || code === 'mic-permission-denied' || code === 'mic-permission-needed' ? 'denied' : 'failed' };
    }
    announce(voice.error ? (voice.error === 'denied' ? ROOM_TEXT.voice.denied : ROOM_TEXT.voice.failed) : voice.enabled ? ROOM_TEXT.voice.on : ROOM_TEXT.voice.off);
    renderNow();
    voiceButton.focus();
  }

  function toggleMute(): void {
    voice = { ...voice, muted: !voice.muted };
    room.setMuted(voice.muted);
    renderNow();
  }

  function patchAction(slot: HTMLElement, signature: string, previous: string, build: () => Child[]): string {
    if (signature === previous) return previous;
    slot.hidden = signature === '';
    slot.replaceChildren(...(signature === '' ? [] : build()).filter((child): child is Node => child instanceof Node));
    return signature;
  }

  function buildCapture(ask: CaptureAsk): Child[] {
    const C = ROOM_TEXT.capture;
    const canAccept = ask.reason === 'handoff-offer' && room.acceptHost !== undefined;
    const title = ask.reason === 'handoff-offer' ? C.offerTitle(ask.fromNick ?? ROOM_TEXT.system.someone)
      : ask.reason === 'capture-ended' ? C.endedTitle : C.title;
    const body = ask.reason === 'handoff-offer' ? C.offerBody : ask.reason === 'capture-ended' ? C.endedBody : C.body;
    const error = captureError ? C.errors[captureError] : null;
    return [
      h('div', { class: 'action-main' }, h('h2', { class: 'action-title', text: title }), h('p', { class: 'action-body', text: body })),
      h(
        'div',
        { class: 'action-buttons' },
        ask.endsAt !== null ? h('span', { class: 'countdown mono', 'data-countdown': '', 'aria-hidden': 'true' }) : null,
        h('button', { type: 'button', class: 'button button--primary', disabled: captureBusy, onclick: () => {
          if (!canAccept) { onShare(); return; }
          room.acceptHost?.();
          eventAsk = null;
          renderNow();
        }, text: canAccept ? C.accept : captureBusy ? C.sharing : C.share }),
        ask.reason === 'handoff-offer' ? h('button', { type: 'button', class: 'button', disabled: captureBusy, onclick: () => onDecline(), text: C.decline }) : null,
      ),
      error ? h('p', { class: 'action-error', role: 'alert' }, error.message, ' ', helpLink(error.help, HELP_LINK_LABEL)) : null,
    ];
  }

  function buildRecovery(): Child[] {
    const R = ROOM_TEXT.recovery;
    return [
      h('div', { class: 'action-main' }, h('h2', { class: 'action-title', text: R.title }), h('p', { class: 'action-body', text: R.available }), helpLink('retomar-sala', HELP_LINK_LABEL)),
      h('div', { class: 'action-buttons' }, h('button', {
        type: 'button',
        class: 'button button--primary',
        text: R.action,
        onclick: () => {
          void confirmModal({ title: R.confirmTitle, message: R.confirmMessage, confirm: R.confirm, cancel: R.cancel, danger: true }).then((ok) => {
            if (ok) void room.forceTakeover().catch(() => undefined);
          });
        },
      })),
    ];
  }

  function buildLinkRecovery(): Child[] {
    return [
      h('div', { class: 'action-main' }, h('h2', { class: 'action-title', text: ROOM_TEXT.recovery.linkTitle }),
        helpLink('servidores-de-encontro', HELP_LINK_LABEL)),
      h('div', { class: 'action-buttons' }, h('button', {
        type: 'button', class: 'button button--primary', text: ROOM_TEXT.recovery.rejoin, onclick: () => void onLeave(),
      })),
    ];
  }

  function renderNow(): void {
    if (destroyed) return;
    lastRender = performance.now();
    const status: StatusView = deriveStatus(snapshot);
    const inRoom = snapshot.phase === 'in-room';

    roomTitle.textContent = snapshot.room?.name ?? '';
    const livePlaying = snapshot.playback.status === 'live';
    liveTag.textContent = livePlaying ? ROOM_TEXT.bar.live : ROOM_TEXT.bar.offAir;
    liveTag.classList.toggle('tag--idle', !livePlaying);
    hostName.textContent = status.transmitter ? (status.transmitter.isSelf ? `${status.transmitter.nick} (${ROOM_TEXT.bar.you})` : status.transmitter.nick) : '...';
    hostName.classList.toggle('is-holder', status.transmitter !== null);

    statusLine.dataset['tone'] = status.tone;
    statusLine.dataset['recovering'] = String(status.recovering);
    statusLine.hidden = inRoom && snapshot.playback.status === 'no-stream' && !status.recovering;
    if (statusHeadline.textContent !== status.headline) statusHeadline.textContent = status.headline;
    const detail = status.action ? '' : (status.detail ?? '');
    if (statusDetail.textContent !== detail) statusDetail.textContent = detail;
    const statusAnchor = status.action ? '' : (status.help ?? '');
    if (statusHelp.dataset['anchor'] !== statusAnchor) {
      statusHelp.dataset['anchor'] = statusAnchor;
      statusHelp.replaceChildren(...(statusAnchor ? [helpLink(statusAnchor, HELP_LINK_LABEL)] : []));
    }
    const holder = snapshot.members.find((member) => member.isHolder);
    const tags = [snapshot.playback.quality, holder && !holder.isSelf && holder.rttMs !== null ? formatMs(holder.rttMs) : null].filter(Boolean).join(' · ');
    if (statusTags.textContent !== tags) statusTags.textContent = tags;

    const showOverlay = !inRoom || snapshot.playback.status !== 'live';
    stage.dataset['live'] = String(!showOverlay);
    overlay.hidden = !showOverlay;
    const idleHost = snapshot.playback.status === 'no-stream' ? status.transmitter : null;
    overlayTitle.textContent = idleHost ? idleHost.isSelf ? ROOM_TEXT.status.selfHost : ROOM_TEXT.status.waitingHost(idleHost.nick)
      : status.action ? ROOM_TEXT.status.noStream : status.headline;
    overlayDetail.textContent = idleHost ? ROOM_TEXT.status.noStream : status.action ? '' : (status.detail ?? '');
    overlayDots.hidden = idleHost !== null || !(status.recovering || status.tone === 'info');
    if (inRoom && snapshot.playback.status === 'live' && video.paused && !video.ended && playButton.hidden && video.readyState >= 2) void startPlayback(false);
    const playing = snapshot.playback.status === 'live' && !video.paused && snapshot.playback.health.state === 'playing';
    if (playing) root.dataset['playing'] = '';
    else delete root.dataset['playing'];
    if (showOverlay || !video.paused) playButton.hidden = true;

    const ask = currentAsk();
    const askSignature = ask ? `${ask.key}|${ask.fromNick ?? ''}|${ask.endsAt === null ? 0 : 1}|${captureBusy}|${captureError ?? ''}` : '';
    const previousAsk = captureSignature;
    captureSignature = patchAction(captureSlot, askSignature, captureSignature, () => (ask ? buildCapture(ask) : []));
    // A new request that needs a click takes the focus. Deferred: a dialog that is closing (the "opening the room"
    // progress) would still make the page inert for a moment.
    if (ask?.reason === 'handoff-offer' && previousAsk !== captureSignature && !captureError && !captureBusy) {
      later(() => captureSlot.querySelector<HTMLElement>('.button--primary')?.focus(), 80);
    }
    const holderLinkLost = holder && !holder.isSelf && snapshot.diagnostics.some(entry =>
      entry.code === 'signaling-manual-recovery' && entry.peer === holder.id);
    const recovery = status.action === 'force-takeover' ? 'takeover' : holderLinkLost ? 'rejoin' : '';
    recoverySignature = patchAction(recoverySlot, recovery, recoverySignature, recovery === 'rejoin' ? buildLinkRecovery : buildRecovery);
    const alerts = inRoom ? blockingAlerts(snapshot) : [];
    alertsSignature = patchAction(alertsSlot, alerts.map((entry) => entry.code).join(','), alertsSignature, () => [
      h('h2', { class: 'action-title', text: ROOM_TEXT.alerts.title }),
      h('ul', { class: 'diag-list' }, ...alerts.map((entry) => h('li', { class: 'diag-item diag-blocking' }, icon('blocking', 18), h('span', { class: 'diag-text', text: DIAGNOSTIC_TEXT[entry.code] }), ' ', helpLink(helpAnchorOf(entry.code), HELP_LINK_LABEL, 'link diag-link')))),
    ]);
    tickCountdown();

    const playback = snapshot.playback;
    for (const option of qualitySelect.options) {
      option.hidden = option.value !== 'auto' && !(playback.qualities ?? QUALITIES).some(quality => quality === option.value);
      option.disabled = option.hidden;
    }
    if (qualitySelect.value !== playback.preference) qualitySelect.value = playback.preference;
    autoQualityOption.textContent = playback.quality ? `${ROOM_TEXT.controls.qualityAuto} · ${playback.quality}` : ROOM_TEXT.controls.qualityAuto;
    const selfMember = snapshot.members.find((member) => member.isSelf);
    const selfIsHolder = selfMember?.isHolder ?? false;
    delayValue.textContent = describePlayback(playback).delay;
    delayLess.disabled = !selfIsHolder || playback.playoutDelayMs <= MEDIA.minPlayoutDelayMs;
    delayMore.disabled = !selfIsHolder || playback.playoutDelayMs >= MEDIA.maxPlayoutDelayMs;
    const delayTitle = selfIsHolder ? '' : ROOM_TEXT.controls.delayHolderOnly;
    delayLess.title = delayTitle;
    delayMore.title = delayTitle;

    const canHost = snapshot.self.capabilities.canHost;
    const reserve = snapshot.self.reserve;
    reserveButton.textContent = reserve === 'ready' ? ROOM_TEXT.reserve.stop : reserve === 'requesting' ? ROOM_TEXT.reserve.requesting : reserve === 'promoted' ? ROOM_TEXT.reserve.promoted : ROOM_TEXT.reserve.become;
    reserveButton.hidden = !canHost || selfIsHolder;
    reserveButton.disabled = reserve === 'requesting';
    reserveButton.setAttribute('aria-pressed', String(reserve === 'ready'));
    if (!canHost) reserveNote.textContent = ROOM_TEXT.reserve.cannot;
    else if (selfIsHolder && snapshot.self.captureHasAudio === false) reserveNote.textContent = ROOM_TEXT.capture.silent;
    else if (reserve === 'ready') reserveNote.textContent = ROOM_TEXT.reserve.ready;
    else if (!captureError || reserve !== 'off') reserveNote.textContent = selfIsHolder ? '' : ROOM_TEXT.reserve.hint;
    stopButton.hidden = !selfIsHolder || reserve !== 'promoted';

    voiceButton.disabled = voice.busy;
    voiceButton.textContent = voice.enabled ? ROOM_TEXT.voice.turnOff : ROOM_TEXT.voice.turnOn;
    voiceButton.setAttribute('aria-pressed', String(voice.enabled));
    muteVoiceButton.hidden = !voice.enabled;
    muteVoiceButton.textContent = voice.muted ? ROOM_TEXT.voice.unmute : ROOM_TEXT.voice.mute;
    muteVoiceButton.setAttribute('aria-pressed', String(voice.muted));
    voiceMessage.textContent = voice.error === 'denied' ? ROOM_TEXT.voice.denied : voice.error === 'failed' ? ROOM_TEXT.voice.failed : voice.enabled ? (voice.muted ? ROOM_TEXT.voice.muted : ROOM_TEXT.voice.on) : '';

    const handoff = snapshot.authority?.handoff ?? null;
    const handoffBusy = handoffBusyFor !== null || handoff !== null;
    if (handoff && handoffBusyFor === null) {
      const target = snapshot.members.find((member) => member.id === handoff.to);
      handoffNote.textContent = ROOM_TEXT.host.passing(target?.nick ?? ROOM_TEXT.system.someone);
    }

    people.update(snapshot, handoffBusy);
    diagnostics.update(snapshot);
    const warnings = diagnostics.warningCount();
    const badge = tabBadges.get('diagnostics');
    if (badge) {
      badge.hidden = warnings === 0;
      badge.textContent = String(warnings);
    }
    const peopleBadge = tabBadges.get('people');
    if (peopleBadge) {
      peopleBadge.hidden = snapshot.members.length === 0;
      peopleBadge.textContent = String(snapshot.members.length);
    }

    if (!debugOverlay.hidden) {
      const key = playback.health.currentKey;
      const text = describePlayback(playback);
      debugOverlay.textContent = [
        `${ROOM_TEXT.controls.debugFragment} ${key ? `época ${key.epoch} · stream ${key.streamId} · ${key.quality} · seq ${key.seq}` : '-'}`,
        `${ROOM_TEXT.controls.debugClock} ${text.clock} · buffer ${text.buffer} · desvio ${text.drift} · ${text.rate}`,
      ].join('\n');
    }
  }

  function tickCountdown(): void {
    const node = captureSlot.querySelector<HTMLElement>('[data-countdown]');
    if (!node) return;
    const ask = currentAsk();
    if (!ask || ask.endsAt === null) return;
    const seconds = Math.max(0, Math.ceil((ask.endsAt - performance.now()) / 1000));
    const text = ROOM_TEXT.capture.seconds(seconds);
    if (node.textContent !== text) node.textContent = text;
  }

  function queueRender(): void {
    if (destroyed || renderTimer) return;
    const wait = Math.max(0, RENDER_INTERVAL_MS - (performance.now() - lastRender));
    renderTimer = window.setTimeout(() => {
      renderTimer = 0;
      renderNow();
    }, wait);
  }

  offs.push(
    room.on('snapshot', (next) => {
      snapshot = next;
      updateCaptureAsk(next.captureRequest);
      queueRender();
    }),
    room.on('chat', addChat),
    room.on('system', (item) => chat.addSystem(item)),
    room.on('reaction', onReaction),
    room.on('voice', ({ enabled, muted }) => {
      voice = { ...voice, enabled, muted };
      queueRender();
    }),
    room.on('banner', (event: BannerEvent) => {
      const stillHere = event.handoff ?? (event.previous ? snapshot.members.some((member) => member.id === event.previous?.id) : false);
      showBanner(bannerText(event, stillHere));
    }),
    room.on('capture-request', request => {
      updateCaptureAsk(request);
      renderNow();
    }),
    room.on('diagnostic', (entry) => {
      if (entry.code === 'capture-ended' && !eventAsk) {
        eventAsk = { reason: 'capture-ended', fromNick: null, endsAt: null, key: `capture-ended:${Math.round(performance.now())}` };
        renderNow();
      }
    }),
  );
  updateCaptureAsk(snapshot.captureRequest);
  for (const item of room.transcript?.() ?? []) {
    if ('author' in item) addChat(item);
    else chat.addSystem(item);
  }

  const countdownTimer = window.setInterval(tickCountdown, 500);

  root.dataset['view'] = 'room';
  delete root.dataset['playing'];
  root.replaceChildren(container);
  room.attachVideo(video);
  selectTab('chat', false);
  renderNow();
  if (hasDiagnostic(snapshot, 'no-capable-host')) selectTab('diagnostics', false);
  roomTitle.setAttribute('tabindex', '-1');
  later(() => {
    if (!currentAsk() && !root.querySelector('dialog[open]')) roomTitle.focus({ preventScroll: true });
  }, 120);

  return () => {
    destroyed = true;
    for (const off of offs) off();
    for (const id of timers) clearTimeout(id);
    timers.clear();
    clearTimeout(renderTimer);
    clearInterval(countdownTimer);
    document.removeEventListener('fullscreenchange', syncFullscreen);
    video.removeEventListener('playing', onMediaState);
    video.removeEventListener('pause', onMediaState);
    video.removeEventListener('volumechange', syncVolume);
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (document.fullscreenElement === stage) void document.exitFullscreen().catch(() => undefined);
    delete root.dataset['playing'];
    delete root.dataset['view'];
    root.replaceChildren();
  };
}
