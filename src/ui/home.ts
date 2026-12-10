import {
  QUALITIES,
  ROOM_LIMITS,
  TRYSTERO,
  parseInvite,
  type BrowseSession,
  type BrowseState,
  type DiagnosticCode,
  type DiscoveredRoom,
  type DiscoveryPort,
  type Invite,
  type LobbyNetwork,
  type RoomHandle,
  type RoomOptions,
  type SessionUiHooks,
  type Unsubscribe,
} from '../contracts';
import { browserCaptureEnvironment, captureSupportOf } from '../media/capture';
import { takeInviteFromLocation } from '../net/invite';
import { openModal } from './dialog';
import { append, clear, h, must, nextId, prefersReducedMotion, type Child } from './dom';
import { cleanLabel, formatCount, plural } from './format';
import { helpAnchorFromHash, helpLink, openHelpAt } from './help-link';
import { brand, icon, pingBars } from './icons';
import { createMicrophoneGate, isFirefox, type MicrophoneGate, type MicrophonePermission } from './microphone';
import { pingLabel } from './ping';
import { loadHostDefaults, loadNickname, saveHostDefaults, saveNickname } from './storage';
import { HOME_TEXT, INVITE_ERROR_TEXT, LIST_MESSAGES, MICROPHONE_TEXT, describeOpenError, helpAnchorOf, unreachableMessage, type ListMessage } from './text';

export type OpenRoomRequest =
  | { readonly kind: 'host'; readonly options: RoomOptions }
  | { readonly kind: 'join'; readonly invite: Invite; readonly nickname: string; readonly networks?: readonly LobbyNetwork[] };

export type OpenRoom = (request: OpenRoomRequest, ui: SessionUiHooks, signal?: AbortSignal) => Promise<RoomHandle>;

export type DiscoverySource = DiscoveryPort | (() => Promise<DiscoveryPort>);

export type Unmount = () => void;

export interface RoomUi {
  mount(root: HTMLElement, room: RoomHandle): Promise<Unmount>;
  readonly onIntent?: () => void;
}

interface RoomEntry {
  readonly key: string;
  room: DiscoveredRoom;
  readonly firstSeen: number;
  readonly row: HTMLElement;
  readonly parts: {
    readonly name: HTMLElement;
    readonly host: HTMLElement;
    readonly info: HTMLElement;
    readonly lock: HTMLElement;
    readonly viewers: HTMLElement;
    readonly ping: HTMLElement;
  };
  pingKey: string;
  leaving: boolean;
}

const idle = (callback: () => void): void => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(() => callback(), { timeout: 1500 });
  else setTimeout(callback, 50);
};

const canHostHere = (): boolean => captureSupportOf(browserCaptureEnvironment()).canHost;

export function mountHome(root: HTMLElement, source: DiscoverySource, openRoom: OpenRoom, roomUi: RoomUi): Unmount {
  const gate: MicrophoneGate = createMicrophoneGate();
  let nickname = loadNickname();
  let micReady = false;
  let micPermission: MicrophonePermission = 'unknown';
  let micDenied = false;
  let discovery: DiscoveryPort | null = null;
  let discoveryLoad: Promise<DiscoveryPort> | null = null;
  let browse: BrowseSession | null = null;
  let browseOffs: Unsubscribe[] = [];
  let browseState: BrowseState | null = null;
  let browseStopping = Promise.resolve();
  let browseAttempt = 0;
  let selectedKey: string | null = null;
  let busy = false;
  let destroyed = false;
  let opening: AbortController | null = null;
  let activeRoom: RoomHandle | null = null;
  let unmountRoom: Unmount | null = null;
  let homeGeneration = 0;
  let asking: Promise<string | null> | null = null;
  let editingRelays = false;
  const rooms = new Map<string, RoomEntry>();
  let ui: HomeRefs | null = null;
  let listenersOff: Unsubscribe[] = [];

  interface HomeRefs {
    readonly container: HTMLElement;
    readonly nickName: HTMLElement;
    readonly counter: HTMLElement;
    readonly live: HTMLElement;
    readonly notices: HTMLElement;
    readonly list: HTMLElement;
    readonly empty: HTMLElement;
    readonly joinButton: HTMLButtonElement;
    readonly refreshButton: HTMLButtonElement;
    readonly hostButton: HTMLButtonElement;
    readonly directInvite: HTMLInputElement;
    readonly directPassword: HTMLInputElement;
    readonly directError: HTMLElement;
  }

  const discoveryReady = async (): Promise<DiscoveryPort> => {
    if (discovery) return discovery;
    if (typeof source !== 'function') return (discovery = source);
    discoveryLoad ??= source().then((port) => (discovery = port)).catch(error => {
      discoveryLoad = null;
      throw error;
    });
    return discoveryLoad;
  };

  const announce = (message: string): void => {
    if (ui) ui.live.textContent = message;
  };

  const showNotice = (message: string, help: string | null, tone: 'error' | 'info' = 'error'): void => {
    if (!ui) return;
    const close = h('button', { type: 'button', class: 'notice-close', 'aria-label': HOME_TEXT.failure.dismiss, onclick: () => notice.remove() }, icon('close', 18));
    const notice = h(
      'div',
      { class: `notice notice--${tone}`, role: tone === 'error' ? 'alert' : 'status' },
      h('p', { class: 'notice-text' }, message, ' ', help ? helpLink(help, HOME_TEXT.failure.helpLink) : null),
      close,
    );
    ui.notices.replaceChildren(notice);
  };

  async function ensureNickname(): Promise<string | null> {
    return nickname || askNickname();
  }

  async function configureRelays(): Promise<void> {
    if (!ui || busy || editingRelays) return;
    editingRelays = true;
    const generation = homeGeneration;
    const T = HOME_TEXT.relays;
    try {
      const { loadRelayUrls, saveRelayUrls } = await import('../net/environment');
      if (generation !== homeGeneration || !ui) return;
      const id = nextId('relays');
      const input = h('textarea', {
        id, rows: TRYSTERO.maxRelayUrls, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
        value: loadRelayUrls().join('\n'), 'aria-describedby': `${id}-hint ${id}-error`,
      });
      const error = h('p', { class: 'field-error', id: `${id}-error`, role: 'alert' });
      const apply = (value: string | null): void => {
        if (generation !== homeGeneration || !ui) {
          modal.close();
          return;
        }
        const result = saveRelayUrls(value);
        if (result === 'invalid') {
          error.textContent = T.invalid;
          input.setAttribute('aria-invalid', 'true');
          input.focus();
          return;
        }
        modal.close('ok');
        if (result === 'temporary') showNotice(T.temporary, null, 'info');
        else announce(T.updated);
        void startBrowse();
      };
      const form = h('form', { class: 'modal-form' },
        h('div', { class: 'field' },
          h('label', { for: id, text: T.label }), input,
          h('p', { class: 'field-hint', id: `${id}-hint`, text: T.hint }), error,
        ),
        h('div', { class: 'modal-actions' },
          h('button', { type: 'button', class: 'button', text: T.reset, onclick: () => apply(null) }),
          h('button', { type: 'button', class: 'button', text: T.cancel, onclick: () => modal.close() }),
          h('button', { type: 'submit', class: 'button button--primary', text: T.save }),
        ),
      );
      const modal = openModal({ title: T.title, body: [form], initialFocus: 'textarea' });
      form.addEventListener('submit', event => {
        event.preventDefault();
        apply(input.value);
      });
      await modal.closed;
    } catch {
      if (generation === homeGeneration) showNotice(T.unavailable, 'servidores-de-encontro');
    } finally {
      editingRelays = false;
    }
  }

  function askNickname(): Promise<string | null> {
    asking ??= new Promise<string | null>((resolve) => {
      const input = h('input', {
        type: 'text',
        id: nextId('nick'),
        name: 'nickname',
        autocomplete: 'nickname',
        maxlength: ROOM_LIMITS.nicknameMax,
        value: nickname,
        'aria-describedby': 'nick-hint',
      });
      const error = h('p', { class: 'field-error', id: 'nick-error', role: 'alert' });
      const form = h(
        'form',
        { class: 'modal-form', novalidate: true },
        h('p', { class: 'modal-text', id: 'nick-hint', text: HOME_TEXT.nicknameDialog.hint }),
        h('div', { class: 'field' }, h('label', { for: input.id, text: HOME_TEXT.nicknameDialog.label }), input, error),
        h('div', { class: 'modal-actions' }, h('button', { type: 'submit', class: 'button button--primary', text: HOME_TEXT.nicknameDialog.save })),
      );
      const modal = openModal({ title: HOME_TEXT.nicknameDialog.title, body: [form], className: 'modal-nickname', initialFocus: 'input', dismissible: Boolean(nickname) });
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const clean = cleanLabel(input.value, ROOM_LIMITS.nicknameMax);
        if (!clean) {
          error.textContent = HOME_TEXT.nicknameDialog.error;
          input.setAttribute('aria-invalid', 'true');
          input.focus();
          return;
        }
        nickname = saveNickname(clean);
        if (ui) ui.nickName.textContent = nickname;
        modal.close('ok');
      });
      void modal.closed.then(() => resolve(nickname || null));
    }).finally(() => {
      asking = null;
    });
    return asking;
  }

  const keyOf = (room: DiscoveredRoom): string => `${room.network}|${room.code}`;

  function flip(mutate: () => void): void {
    const list = ui?.list;
    if (!list || prefersReducedMotion()) {
      mutate();
      return;
    }
    const before = new Map<Element, number>();
    for (const child of list.children) before.set(child, (child as HTMLElement).offsetTop);
    mutate();
    const moved: HTMLElement[] = [];
    for (const child of list.children) {
      const element = child as HTMLElement;
      const previous = before.get(element);
      if (previous === undefined || element.classList.contains('is-leaving')) continue;
      const delta = previous - element.offsetTop;
      if (delta === 0) continue;
      element.style.transform = `translateY(${delta}px)`;
      moved.push(element);
    }
    if (!moved.length) return;
    void list.offsetHeight; // one forced layout so the inverted position is the start of the transition
    for (const element of moved) {
      element.classList.add('is-flipping');
      element.style.transform = '';
      element.addEventListener('transitionend', () => element.classList.remove('is-flipping'), { once: true });
    }
  }

  function buildRow(room: DiscoveredRoom): RoomEntry {
    const key = keyOf(room);
    const lock = h('span', { class: 'room-lock' }, icon('lock', 22));
    const name = h('span', { class: 'room-name' });
    const host = h('span', { class: 'room-host-name' });
    const info = h('span', { class: 'room-info' });
    const viewers = h('span', { class: 'room-count-value mono' });
    const ping = h('span', { class: 'room-ping' });
    const row = h(
      'div',
      { class: 'room-row is-entering', role: 'option', id: nextId('room'), 'aria-selected': 'false' },
      lock,
      h('span', { class: 'room-main' }, name, h('span', { class: 'room-sub' }, HOME_TEXT.list.host, ': ', host, info)),
      h('span', { class: 'room-count' }, viewers, h('span', { class: 'room-count-caption', text: HOME_TEXT.list.viewers })),
      ping,
    );
    row.addEventListener('animationend', (event) => {
      if (event.target === row) row.classList.remove('is-entering');
    });
    row.addEventListener('click', () => selectRoom(key, true));
    row.addEventListener('dblclick', () => {
      selectRoom(key, true);
      void joinSelected();
    });
    return { key, room, firstSeen: performance.now(), row, parts: { name, host, info, lock, viewers, ping }, pingKey: '', leaving: false };
  }

  function paintRow(entry: RoomEntry): void {
    const { room, parts } = entry;
    parts.name.textContent = room.roomName;
    parts.host.textContent = room.hostNick;
    parts.info.textContent = ` · ${room.qualities[0] ?? '480p'} · ${HOME_TEXT.list.routes[room.route]}`;
    if (room.hasPassword) {
      parts.lock.setAttribute('role', 'img');
      parts.lock.setAttribute('aria-label', HOME_TEXT.list.lockedLabel);
      parts.lock.removeAttribute('aria-hidden');
    } else {
      parts.lock.removeAttribute('role');
      parts.lock.removeAttribute('aria-label');
      parts.lock.setAttribute('aria-hidden', 'true');
    }
    parts.lock.dataset['locked'] = String(room.hasPassword);
    parts.viewers.textContent = formatCount(room.viewers);
    const silent = room.rttMs === null && performance.now() - entry.firstSeen > 6000;
    const rtt = silent ? Number.NaN : room.rttMs;
    const pingKey = silent ? 'cut' : room.rttMs === null ? 'measuring' : String(Math.round(room.rttMs));
    if (pingKey === entry.pingKey) return;
    entry.pingKey = pingKey;
    const label = silent ? HOME_TEXT.list.noRoute : room.rttMs === null ? HOME_TEXT.list.measuring : `${Math.round(room.rttMs)} ms`;
    parts.ping.replaceChildren(
      h('span', { class: 'room-ping-art', role: 'img', 'aria-label': silent ? 'Sem resposta' : pingLabel(room.rttMs) }, pingBars(rtt)),
      h('span', { class: 'room-ping-text mono', 'aria-hidden': 'true', text: label }),
    );
  }

  function upsertRoom(room: DiscoveredRoom): void {
    if (!ui) return;
    const key = keyOf(room);
    const existing = rooms.get(key);
    if (existing && !existing.leaving) {
      existing.room = room;
      paintRow(existing);
      refreshCounter();
      return;
    }
    const entry = buildRow(room);
    rooms.set(key, entry);
    entry.row.style.setProperty('--row-index', String(Math.min(rooms.size - 1, 5)));
    paintRow(entry);
    ui.list.appendChild(entry.row);
    renderListState();
    refreshCounter();
  }

  function removeRoom(key: string): void {
    const entry = rooms.get(key);
    if (!entry || entry.leaving) return;
    entry.leaving = true;
    rooms.delete(key);
    if (selectedKey === key) selectRoom(null, false);
    entry.row.setAttribute('aria-hidden', 'true');
    const finish = (): void => {
      if (!entry.row.isConnected) return;
      flip(() => entry.row.remove());
      renderListState();
    };
    if (prefersReducedMotion()) {
      finish();
    } else {
      entry.row.classList.add('is-leaving');
      entry.row.addEventListener('animationend', finish, { once: true });
      setTimeout(finish, 400);
    }
    refreshCounter();
  }

  function clearRooms(): void {
    rooms.clear();
    selectedKey = null;
    ui?.list.replaceChildren();
    refreshCounter();
  }

  function refreshCounter(): void {
    if (!ui) return;
    const live = [...rooms.values()];
    const viewers = live.reduce((sum, entry) => sum + entry.room.viewers, 0);
    ui.counter.textContent = `${formatCount(live.length)} ${plural(live.length, 'sala', 'salas')} · ${formatCount(viewers)} assistindo`;
    ui.joinButton.disabled = busy || selectedKey === null;
  }

  function selectRoom(key: string | null, focus: boolean): void {
    if (!ui) return;
    selectedKey = key;
    for (const entry of rooms.values()) entry.row.setAttribute('aria-selected', String(entry.key === key));
    const entry = key ? rooms.get(key) : undefined;
    if (entry) {
      ui.list.setAttribute('aria-activedescendant', entry.row.id);
      entry.row.scrollIntoView({ block: 'nearest' });
    } else {
      ui.list.removeAttribute('aria-activedescendant');
    }
    if (focus) ui.list.focus({ preventScroll: true });
    refreshCounter();
  }

  function onListKey(event: KeyboardEvent): void {
    const entries = [...rooms.values()].filter((entry) => !entry.leaving);
    if (!entries.length) return;
    const current = entries.findIndex((entry) => entry.key === selectedKey);
    let next = current;
    if (event.key === 'ArrowDown') next = Math.min(entries.length - 1, current + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, current < 0 ? 0 : current - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = entries.length - 1;
    else if (event.key === 'Enter' && selectedKey) {
      event.preventDefault();
      void joinSelected();
      return;
    } else return;
    event.preventDefault();
    const target = entries[next];
    if (target) selectRoom(target.key, false);
  }

  function sortByPing(): void {
    if (!ui) return;
    const ordered = [...rooms.values()].sort((a, b) => (a.room.rttMs ?? Infinity) - (b.room.rttMs ?? Infinity));
    flip(() => {
      for (const entry of ordered) ui?.list.appendChild(entry.row);
    });
  }

  function currentMessage(): ListMessage | null {
    if (micDenied) return LIST_MESSAGES.microphoneDenied;
    if (!micReady) return LIST_MESSAGES.needMicrophone;
    if (rooms.size > 0) return null;
    if (!browseState) return LIST_MESSAGES.preparing;
    if (browseState.status === 'stopped') return LIST_MESSAGES.stopped;
    const diagnostics = browseState.diagnostics;
    const has = (code: DiagnosticCode): boolean => diagnostics.includes(code);
    if (has('signaling-unreachable') || has('signaling-failed')) return LIST_MESSAGES.signaling;
    if (has('no-vpn-candidates') || has('mic-permission-needed') || has('mic-permission-denied')) return LIST_MESSAGES.noVpnAddress;
    if (browseState.status === 'error') return LIST_MESSAGES.failed;
    if (browseState.unverifiedHosts > 0) return unreachableMessage(browseState.unverifiedHosts);
    if (browseState.status === 'deriving') return LIST_MESSAGES.preparing;
    if (browseState.status === 'searching') return LIST_MESSAGES.searching;
    return LIST_MESSAGES.empty;
  }

  function renderListState(): void {
    if (!ui) return;
    const message = currentMessage();
    const hasRooms = rooms.size > 0;
    ui.list.hidden = !hasRooms && message !== null;
    ui.empty.hidden = message === null;
    if (!message) return;
    const key = `${message.title}|${message.action ?? ''}`;
    if (ui.empty.dataset['key'] === key) return;
    ui.empty.dataset['key'] = key;
    ui.empty.dataset['tone'] = message.tone;
    const actions: Child[] = [];
    if (message.action === 'allow-microphone') actions.push(h('button', { type: 'button', class: 'button button--primary', onclick: () => void allowMicrophone(), text: MICROPHONE_TEXT.allow }));
    if (message.action === 'retry-microphone') actions.push(h('button', { type: 'button', class: 'button button--primary', onclick: () => void allowMicrophone(), text: MICROPHONE_TEXT.retry }));
    if (message.help) actions.push(helpLink(message.help.anchor, message.help.label));
    clear(ui.empty);
    append(
      ui.empty,
      [
        message.tone === 'busy' ? h('span', { class: 'dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')) : null,
        h('p', { class: 'empty-title', text: message.tone === 'busy' ? `${message.title}…` : message.title }),
        message.hint ? h('p', { class: 'empty-hint', text: message.hint }) : null,
        actions.length ? h('div', { class: 'empty-actions' }, ...actions) : null,
      ],
    );
    ui.empty.setAttribute('role', message.tone === 'blocking' ? 'alert' : 'status');
  }

  function stopBrowse(): Promise<void> {
    for (const off of browseOffs) off();
    browseOffs = [];
    const session = browse;
    browse = null;
    browseState = null;
    if (session) browseStopping = session.stop().catch(() => undefined);
    return browseStopping;
  }

  async function startBrowse(): Promise<void> {
    const generation = homeGeneration;
    const attempt = ++browseAttempt;
    await stopBrowse();
    if (attempt !== browseAttempt || generation !== homeGeneration || destroyed) return;
    clearRooms();
    renderListState();
    if (!micReady || micDenied || busy) return;
    let port: DiscoveryPort;
    try {
      port = await discoveryReady();
    } catch {
      if (attempt !== browseAttempt || generation !== homeGeneration || destroyed) return;
      browseState = { status: 'error', unverifiedHosts: 0, diagnostics: [] };
      renderListState();
      return;
    }
    if (destroyed || busy || generation !== homeGeneration || attempt !== browseAttempt || !ui) return;
    const session = port.browse([], gate.track());
    browse = session;
    browseState = session.state;
    browseOffs = [
      session.on('room', (room) => upsertRoom(room)),
      session.on('room-lost', ({ code, network: name }) => removeRoom(`${name}|${code}`)),
      session.on('state', (state) => {
        browseState = state;
        renderListState();
      }),
    ];
    session.setVisible(document.visibilityState === 'visible');
    renderListState();
  }

  async function checkMicrophone(): Promise<void> {
    micPermission = await gate.permission();
    if (micPermission === 'granted' && !busy && !destroyed) micReady = !isFirefox() || (await gate.allow(false)).ok;
    micDenied = micPermission === 'denied';
  }

  async function allowMicrophone(): Promise<void> {
    const result = await gate.allow(false);
    micDenied = !result.ok && result.reason === 'denied';
    micReady = result.ok;
    if (!result.ok && result.reason === 'unavailable') showNotice(MICROPHONE_TEXT.unavailable, 'microfone');
    renderListState();
    if (result.ok) void startBrowse();
  }

  function refresh(): void {
    if (!ui) return;
    announce('Atualizando a lista.');
    if (!browse || browseState?.status === 'stopped' || browseState?.status === 'error' ||
        browseState?.diagnostics.includes('signaling-failed')) {
      void startBrowse();
      return;
    }
    browse.refresh();
    setTimeout(() => {
      if (ui) sortByPing();
    }, 1500);
  }

  function startSearch(): void {
    void checkMicrophone().then(() => {
      renderListState();
      if (micReady && !micDenied) void startBrowse();
    });
  }

  async function open(request: OpenRoomRequest, label: string): Promise<void> {
    if (busy || destroyed) return;
    busy = true;
    refreshCounter();
    if (ui) ui.hostButton.disabled = true;
    homeGeneration += 1;
    const attempt = opening = new AbortController();
    const { signal } = attempt;
    const host = request.kind === 'host';
    const cancel = (): void => {
      attempt.abort();
      modal.close('cancel');
    };
    const cancelButton = (): HTMLElement => h('button', {
      type: 'button', class: 'button', text: HOME_TEXT.joining.cancel, onclick: cancel,
    });
    const progress = () => [
      h('p', { class: 'modal-room', text: label }),
      h('p', { class: 'modal-text', role: 'status', text: HOME_TEXT.joining.working }),
      h('span', { class: 'dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
      h('div', { class: 'modal-actions' }, cancelButton()),
    ];
    const modal = openModal({
      title: host ? HOME_TEXT.joining.titleHost : HOME_TEXT.joining.titleJoin,
      className: 'modal-progress',
      dismissible: false,
      body: progress(),
      initialFocus: '.button',
    });
    signal.addEventListener('abort', () => modal.close('cancel'), { once: true });
    const hooks: SessionUiHooks = { requestMicrophone: gate.hooks.requestMicrophone };
    try {
      await stopBrowse();
      signal.throwIfAborted();
      const handle = await openRoom(request, hooks, signal);
      if (signal.aborted || destroyed) {
        await handle.leave().catch(() => undefined);
        return;
      }
      const abortRoom = (): void => { void handle.leave().catch(() => undefined); };
      signal.addEventListener('abort', abortRoom, { once: true });
      try {
        await enterRoom(handle);
      } finally {
        signal.removeEventListener('abort', abortRoom);
      }
      modal.close('ok');
    } catch (error) {
      if (signal.aborted || destroyed) return;
      modal.close('failed');
      const failure = describeOpenError(error);
      showNotice(`${HOME_TEXT.failure.title} ${failure.message}`, failure.code ? helpAnchorOf(failure.code) : null);
    } finally {
      if (opening === attempt) {
        opening = null;
        busy = false;
        refreshCounter();
        if (ui && !destroyed) {
          ui.hostButton.disabled = !canHostHere();
          gate.release();
          micReady = false;
          startSearch();
        }
      }
    }
  }

  async function enterRoom(handle: RoomHandle): Promise<void> {
    const initial = handle.snapshot();
    if (initial.phase !== 'in-room') {
      await handle.leave().catch(() => undefined);
      throw { code: initial.diagnostics.at(-1)?.code ?? 'room-open-failed' };
    }
    activeRoom = handle;
    teardownHome();
    let left = false;
    const back = (reason: 'left' | 'failed' | 'kicked', diagnostic: DiagnosticCode | null): void => {
      if (left || destroyed) return;
      const last = handle.snapshot();
      left = true;
      offClosed();
      activeRoom = null;
      unmountRoom?.();
      unmountRoom = null;
      gate.release();
      micReady = false;
      if (reason === 'left') {
        showHome(null);
        if (last.room && last.diagnostics.some(entry => entry.code === 'signaling-manual-recovery' && entry.peer === last.authority?.holder)) {
          const parsed = parseInvite(last.room.inviteLink);
          if (parsed.ok && ui) {
            ui.directInvite.value = parsed.invite.code;
            ui.directPassword.value = parsed.invite.password ?? '';
            ui.directInvite.focus();
          }
        }
        return;
      }
      const base = reason === 'failed' ? HOME_TEXT.failure.closedFailed : HOME_TEXT.failure.closedKicked;
      showHome({ message: diagnostic ? `${base} ${describeOpenError({ code: diagnostic }).message}` : base, help: diagnostic ? helpAnchorOf(diagnostic) : null });
    };
    const offClosed = handle.on('closed', ({ reason, diagnostic }) => back(reason, diagnostic));
    try {
      const unmount = await roomUi.mount(root, handle);
      if (left || destroyed) unmount();
      else unmountRoom = unmount;
    } catch (error) {
      offClosed();
      activeRoom = null;
      await handle.leave().catch(() => undefined);
      showHome({ message: `${HOME_TEXT.failure.title} ${describeOpenError(error).message}`, help: null });
    }
  }

  async function joinSelected(): Promise<void> {
    const entry = selectedKey ? rooms.get(selectedKey) : undefined;
    if (!entry || busy) return;
    const room = entry.room;
    const password = room.hasPassword ? await askRoomPassword(room.roomName) : null;
    if (room.hasPassword && password === null) return;
    const who = await ensureNickname();
    if (!who) return;
    await open({ kind: 'join', invite: { code: room.code, password: password || null }, nickname: who }, room.roomName);
  }

  function askRoomPassword(roomName: string): Promise<string | null> {
    return new Promise((resolve) => {
      const input = h('input', { type: 'password', id: nextId('room-pass'), name: 'room-password', autocomplete: 'off', maxlength: ROOM_LIMITS.passwordMax });
      const error = h('p', { class: 'field-error', role: 'alert' });
      const form = h(
        'form',
        { class: 'modal-form', novalidate: true },
        h('p', { class: 'modal-room', text: roomName }),
        h('div', { class: 'field' }, h('label', { for: input.id, text: HOME_TEXT.passwordDialog.label }), input, error),
        h(
          'div',
          { class: 'modal-actions' },
          h('button', { type: 'button', class: 'button', onclick: () => modal.close(''), text: HOME_TEXT.passwordDialog.cancel }),
          h('button', { type: 'submit', class: 'button button--primary', text: HOME_TEXT.passwordDialog.join }),
        ),
      );
      let answer: string | null = null;
      const modal = openModal({ title: HOME_TEXT.passwordDialog.title, body: [form], className: 'modal-password', initialFocus: 'input' });
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!input.value) {
          error.textContent = HOME_TEXT.passwordDialog.error;
          input.setAttribute('aria-invalid', 'true');
          input.focus();
          return;
        }
        answer = input.value;
        modal.close('ok');
      });
      void modal.closed.then(() => resolve(answer));
    });
  }

  function setFieldError(input: HTMLInputElement, holder: HTMLElement, message: string | null): void {
    holder.textContent = message ?? '';
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  async function submitDirect(event: Event): Promise<void> {
    event.preventDefault();
    if (!ui || busy) return;
    const result = parseInvite(ui.directInvite.value, ui.directPassword.value || null);
    if (!result.ok) {
      setFieldError(ui.directInvite, ui.directError, INVITE_ERROR_TEXT[result.error]);
      ui.directInvite.focus();
      return;
    }
    setFieldError(ui.directInvite, ui.directError, null);
    const who = await ensureNickname();
    if (!who) return;
    await open({ kind: 'join', invite: result.invite, nickname: who }, HOME_TEXT.direct.title);
  }

  async function submitHost(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    if (!ui || busy) return;
    const data = new FormData(form);
    const nameInput = must<HTMLInputElement>(form, '[name=room-name]');
    const nameError = must(form, '[data-error=room-name]');
    const listedInput = must<HTMLInputElement>(form, '[name=listed]');
    const lowerQualityOnFailure = must<HTMLInputElement>(form, '[name=lower-quality]').checked;
    const roomName = cleanLabel(String(data.get('room-name') ?? ''), ROOM_LIMITS.roomNameMax);
    const listed = listedInput.checked;
    setFieldError(nameInput, nameError, roomName ? null : HOME_TEXT.host.nameError);
    if (!roomName) {
      nameInput.focus();
      return;
    }
    const who = await ensureNickname();
    if (!who) return;
    const maxQuality = QUALITIES.find(quality => quality === data.get('quality')) ?? '1080p';
    const password = String(data.get('room-password') ?? '').slice(0, ROOM_LIMITS.passwordMax);
    saveHostDefaults({ roomName, listed, maxQuality, lowerQualityOnFailure });
    const options: RoomOptions = {
      roomName,
      password: password || null,
      listed,
      networks: [],
      maxQuality,
      nickname: who,
      lowerQualityOnFailure,
    };
    await open({ kind: 'host', options }, roomName);
  }

  function buildHostPanel(): { readonly panel: HTMLElement; readonly button: HTMLButtonElement } {
    const defaults = loadHostDefaults();
    const canHost = canHostHere();
    const nameId = nextId('host-name');
    const passId = nextId('host-pass');
    const nameInput = h('input', { type: 'text', id: nameId, name: 'room-name', autocomplete: 'off', maxlength: ROOM_LIMITS.roomNameMax, placeholder: HOME_TEXT.host.namePlaceholder, value: defaults.roomName, 'aria-describedby': `${nameId}-error` });
    const passInput = h('input', { type: 'password', id: passId, name: 'room-password', autocomplete: 'new-password', maxlength: ROOM_LIMITS.passwordMax });
    const toggle = h('button', {
      type: 'button',
      class: 'field-toggle',
      'aria-pressed': 'false',
      'aria-controls': passId,
      text: HOME_TEXT.host.showPassword,
      onclick: () => {
        const shown = passInput.type === 'password';
        passInput.type = shown ? 'text' : 'password';
        toggle.setAttribute('aria-pressed', String(shown));
        toggle.textContent = shown ? HOME_TEXT.host.hidePassword : HOME_TEXT.host.showPassword;
      },
    });
    const button = h('button', { type: 'submit', class: 'button button--primary button--wide', text: HOME_TEXT.host.submit, disabled: !canHost });
    const qualityId = nextId('quality');
    const qualitySelect = h('select', { id: qualityId, name: 'quality' },
      ...QUALITIES.map(quality => h('option', {
        value: quality, text: HOME_TEXT.host.qualities[quality], selected: quality === defaults.maxQuality,
      })));
    const listedId = nextId('listed');
    const lowerId = nextId('lower-quality');
    const form = h(
      'form',
      { class: 'panel-form', novalidate: true, 'aria-labelledby': 'host-title' },
      h('div', { class: 'field' }, h('label', { for: nameId, text: HOME_TEXT.host.nameLabel }), nameInput, h('p', { class: 'field-error', id: `${nameId}-error`, 'data-error': 'room-name' })),
      h('div', { class: 'field' }, h('label', { for: passId, text: HOME_TEXT.host.passwordLabel }), h('div', { class: 'field-row' }, passInput, toggle)),
      h(
        'div',
        { class: 'field' },
        h('label', { class: 'check', for: listedId }, h('input', { type: 'checkbox', id: listedId, name: 'listed', checked: defaults.listed, 'aria-describedby': `${listedId}-hint` }), h('span', { text: HOME_TEXT.host.listedLabel })),
        h('p', { class: 'field-hint', id: `${listedId}-hint`, text: HOME_TEXT.host.listedHint }),
      ),
      h('div', { class: 'field' }, h('label', { for: qualityId, text: HOME_TEXT.host.qualityLegend }), qualitySelect),
      h(
        'div',
        { class: 'field' },
        h('label', { class: 'check', for: lowerId }, h('input', { type: 'checkbox', role: 'switch', id: lowerId, name: 'lower-quality', checked: defaults.lowerQualityOnFailure, 'aria-describedby': `${lowerId}-hint` }), h('span', { text: HOME_TEXT.host.lowerQualityLabel })),
        h('p', { class: 'field-hint', id: `${lowerId}-hint`, text: HOME_TEXT.host.lowerQualityHint }),
      ),
      canHost
        ? null
        : h('div', { class: 'callout', role: 'note' }, h('p', { class: 'callout-title', text: HOME_TEXT.host.cannotHostTitle }), h('p', { text: HOME_TEXT.host.cannotHostBody }), helpLink('navegadores', HOME_TEXT.host.cannotHostHelp)),
      button,
    );
    form.addEventListener('submit', (event) => void submitHost(event, form));
    return { panel: h('section', { class: 'panel panel--host', 'aria-labelledby': 'host-title' }, h('h2', { class: 'panel-title', id: 'host-title', text: HOME_TEXT.host.title }), form), button };
  }

  function buildDirectPanel(): { readonly panel: HTMLElement; readonly invite: HTMLInputElement; readonly password: HTMLInputElement; readonly error: HTMLElement } {
    const inviteId = nextId('invite');
    const passId = nextId('invite-pass');
    const invite = h('input', { type: 'password', id: inviteId, name: 'invite', autocomplete: 'off', spellcheck: 'false', placeholder: HOME_TEXT.direct.invitePlaceholder, 'aria-describedby': `${inviteId}-error` });
    const password = h('input', { type: 'password', id: passId, name: 'invite-password', autocomplete: 'off', maxlength: ROOM_LIMITS.passwordMax });
    const error = h('p', { class: 'field-error', id: `${inviteId}-error` });
    const form = h(
      'form',
      { class: 'panel-form', novalidate: true, 'aria-labelledby': 'direct-title' },
      h('div', { class: 'field' }, h('label', { for: inviteId, text: HOME_TEXT.direct.inviteLabel }), invite, error),
      h('div', { class: 'field' }, h('label', { for: passId, text: HOME_TEXT.direct.passwordLabel }), password),
      h('button', { type: 'submit', class: 'button button--wide', text: HOME_TEXT.direct.submit }),
    );
    form.addEventListener('submit', (event) => void submitDirect(event));
    return { panel: h('section', { class: 'panel panel--direct', 'aria-labelledby': 'direct-title' }, h('h2', { class: 'panel-title', id: 'direct-title', text: HOME_TEXT.direct.title }), form), invite, password, error };
  }

  function buildHome(): HomeRefs {
    const nickName = h('span', { class: 'nick-name', text: nickname || HOME_TEXT.nickname.none });
    const changeNick = h('button', { type: 'button', class: 'nick-change', text: HOME_TEXT.nickname.change, onclick: () => void askNickname() });
    const counter = h('p', { class: 'counter mono', 'aria-hidden': 'true' });
    const live = h('p', { class: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
    const notices = h('div', { class: 'notices' });
    const list = h('div', { class: 'room-list', role: 'listbox', tabindex: '0', id: 'room-list', 'aria-label': HOME_TEXT.list.listLabel, onkeydown: (event: Event) => onListKey(event as KeyboardEvent) });
    list.hidden = true;
    const empty = h('div', { class: 'list-empty' });
    const joinButton = h('button', { type: 'button', class: 'button button--primary', text: HOME_TEXT.list.join, disabled: true, onclick: () => void joinSelected() });
    const refreshButton = h('button', { type: 'button', class: 'button', text: HOME_TEXT.list.refresh, onclick: () => refresh() });
    const host = buildHostPanel();
    const direct = buildDirectPanel();
    const container = h(
      'div',
      { class: 'home' },
      h('a', { class: 'skip-link', href: '#room-list', text: HOME_TEXT.skipToList, onclick: (event: Event) => {
          event.preventDefault();
          (list.hidden ? empty : list).focus();
        },
      }),
      h(
        'header',
        { class: 'topbar' },
        brand(),
      h('p', { class: 'nick' }, h('span', { class: 'nick-label', text: `${HOME_TEXT.nickname.label}:` }), nickName, changeNick),
      ),
      h(
        'main',
        { class: 'home-main', id: 'main' },
        notices,
        h(
          'section',
          { class: 'board', 'aria-labelledby': 'board-title' },
          h('div', { class: 'board-head' }, h('h1', { class: 'board-title', id: 'board-title', text: HOME_TEXT.list.title }), counter),
          h('div', { class: 'list-frame' }, list, empty),
          h('div', { class: 'board-actions' }, joinButton, refreshButton),
          live,
        ),
        h('div', { class: 'side' }, host.panel, direct.panel),
      ),
      h(
        'footer',
        { class: 'footer' },
        h('nav', { 'aria-label': 'Ajuda e configurações' },
          helpLink('baixar-radmin', HOME_TEXT.footer.radmin), helpLink('hamachi', HOME_TEXT.footer.hamachi),
          helpLink('navegadores', HOME_TEXT.footer.browsers), helpLink('', HOME_TEXT.footer.help),
          h('button', { type: 'button', class: 'link', text: HOME_TEXT.footer.relays, onclick: () => void configureRelays() }),
        ),
      ),
    );
    empty.setAttribute('tabindex', '-1');
    if (roomUi.onIntent) {
      for (const control of [host.button, direct.panel.querySelector('button[type=submit]'), joinButton]) {
        control?.addEventListener('pointerenter', roomUi.onIntent, { once: true });
        control?.addEventListener('focus', roomUi.onIntent, { once: true });
      }
    }
    return { container, nickName, counter, live, notices, list, empty, joinButton, refreshButton, hostButton: host.button, directInvite: direct.invite, directPassword: direct.password, directError: direct.error };
  }

  function teardownHome(): void {
    for (const off of listenersOff) off();
    listenersOff = [];
    ui = null;
    rooms.clear();
    selectedKey = null;
    root.replaceChildren();
    delete root.dataset['view'];
  }

  function handleHash(): boolean {
    const anchor = helpAnchorFromHash(location.hash);
    if (anchor !== null) {
      if (!ui || busy) return false;
      void openHelpAt(anchor);
      return true;
    }
    const result = takeInviteFromLocation();
    if (!result) return false;
    if (!ui) return true;
    if (!result.ok) {
      showNotice(`O convite do link não abriu. ${INVITE_ERROR_TEXT[result.error]}`, 'sala-nao-encontrada');
      return true;
    }
    ui.directInvite.value = result.invite.code;
    ui.directPassword.value = result.invite.password ?? '';
    if (!busy) void ensureNickname().then((who) => {
      if (who && !destroyed && ui) void open({ kind: 'join', invite: result.invite, nickname: who }, HOME_TEXT.direct.title);
    });
    return true;
  }

  function showHome(notice: { readonly message: string; readonly help: string | null } | null): void {
    if (destroyed) return;
    homeGeneration += 1;
    root.dataset['view'] = 'home';
    delete root.dataset['playing'];
    const refs = buildHome();
    ui = refs;
    root.replaceChildren(refs.container);
    if (notice) showNotice(notice.message, notice.help);
    refreshCounter();
    renderListState();
    const onVisibility = (): void => browse?.setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    listenersOff = [() => document.removeEventListener('visibilitychange', onVisibility)];
    const generation = homeGeneration;
    handleHash();
    if (!nickname) void askNickname();
    idle(() => {
      if (destroyed || !ui || generation !== homeGeneration) return;
      if (!busy) startSearch();
    });
  }

  const onHash = (): void => void handleHash();
  window.addEventListener('hashchange', onHash);
  showHome(null);

  return () => {
    destroyed = true;
    window.removeEventListener('hashchange', onHash);
    homeGeneration += 1;
    opening?.abort();
    void activeRoom?.leave().catch(() => undefined);
    activeRoom = null;
    void stopBrowse();
    unmountRoom?.();
    unmountRoom = null;
    gate.release();
    teardownHome();
  };
}
