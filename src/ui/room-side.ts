// Lists are keyed and patched in place. Re-rendering them would drop the keyboard focus of whoever is
// standing on a "Passar host" or help link when a snapshot arrives, which happens several times per second.
import { DIAGNOSTICS, ROOM_LIMITS, type ChatItem, type MemberView, type PlaybackView, type RoomSnapshot, type SystemItem } from '../contracts';
import { SOCIAL_HISTORY, compareSocialItems, socialItemId } from '../social/items';
import { h, must, nextId } from './dom';
import { formatMs, formatSeconds, maskInvite } from './format';
import { helpLink } from './help-link';
import { icon } from './icons';
import { pingLabel } from './ping';
import { ROOM_TEXT } from './room-text';
import { describeRoute, recentDiagnostics, roleLabel, systemText } from './status';
import { DIAGNOSTIC_TEXT, helpAnchorOf } from './text';

const setText = (node: Node, value: string): void => {
  if (node.textContent !== value) node.textContent = value;
};

function syncKeyed<T>(
  container: HTMLElement,
  cache: Map<string, HTMLElement>,
  items: readonly T[],
  keyOf: (item: T) => string,
  create: (item: T) => HTMLElement,
  patch: (element: HTMLElement, item: T) => void,
): void {
  const wanted = new Set<string>();
  let cursor: Element | null = container.firstElementChild;
  for (const item of items) {
    const key = keyOf(item);
    wanted.add(key);
    let element = cache.get(key);
    if (!element) {
      element = create(item);
      cache.set(key, element);
    }
    patch(element, item);
    if (element === cursor) cursor = cursor.nextElementSibling;
    else container.insertBefore(element, cursor);
  }
  for (const [key, element] of cache) {
    if (wanted.has(key)) continue;
    element.remove();
    cache.delete(key);
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = h('textarea', { 'aria-hidden': 'true', tabindex: '-1', class: 'copy-scratch', readonly: true, value: text });
    document.body.appendChild(area);
    area.select();
    let done = false;
    try {
      done = document.execCommand('copy');
    } catch {
      done = false;
    }
    area.remove();
    return done;
  }
}

export function copyButton(label: string, getText: () => string, announce: (message: string) => void, className = 'button'): HTMLButtonElement {
  const text = h('span', { class: 'copy-label', text: label });
  const rule = h('span', { class: 'copy-rule', 'aria-hidden': 'true' });
  const button = h('button', { type: 'button', class: `${className} copy` }, icon('copy', 18), text, rule);
  let timer = 0;
  button.addEventListener('click', () => {
    void copyText(getText()).then((ok) => {
      clearTimeout(timer);
      button.classList.remove('is-copied', 'is-failed');
      void button.offsetWidth; // restart the rule animation when clicked again within 2 s
      button.classList.add(ok ? 'is-copied' : 'is-failed');
      text.textContent = ok ? ROOM_TEXT.bar.copied : label;
      announce(ok ? `${ROOM_TEXT.bar.copied}.` : ROOM_TEXT.bar.copyFailed);
      timer = window.setTimeout(() => {
        button.classList.remove('is-copied', 'is-failed');
        text.textContent = label;
      }, 2000);
    });
  });
  return button;
}

export interface ChatPanel {
  readonly element: HTMLElement;
  addChat(item: ChatItem, options: { readonly isSelf: boolean; readonly isHolder: boolean }): void;
  addSystem(item: SystemItem): void;
  focusInput(): void;
}

export function createChatPanel(send: (text: string) => void): ChatPanel {
  const seen = new Set<string>();
  const lines: { readonly id: string; readonly item: ChatItem | SystemItem; readonly node: HTMLElement }[] = [];
  const inputId = nextId('chat-input');
  const log = h('div', { class: 'chat-log', role: 'log', 'aria-label': ROOM_TEXT.chat.log, 'aria-live': 'polite', tabindex: '0' });
  const empty = h('p', { class: 'chat-empty', text: ROOM_TEXT.chat.empty });
  log.appendChild(empty);
  const jump = h('button', { type: 'button', class: 'chat-jump', text: ROOM_TEXT.chat.jump, hidden: true });
  const input = h('input', { type: 'text', id: inputId, class: 'chat-input', maxlength: ROOM_LIMITS.chatTextMax, autocomplete: 'off', placeholder: ROOM_TEXT.chat.placeholder, 'aria-label': ROOM_TEXT.chat.input });
  const form = h('form', { class: 'chat-form' }, input, h('button', { type: 'submit', class: 'button button--primary', text: ROOM_TEXT.chat.send }));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    send(text.slice(0, ROOM_LIMITS.chatTextMax));
    input.value = '';
  });

  const atBottom = (): boolean => log.scrollHeight - log.scrollTop - log.clientHeight < 32;
  const toBottom = (): void => {
    log.scrollTop = log.scrollHeight;
    jump.hidden = true;
  };
  jump.addEventListener('click', () => {
    toBottom();
    input.focus();
  });
  log.addEventListener('scroll', () => {
    if (atBottom()) jump.hidden = true;
  });

  const insert = (item: ChatItem | SystemItem, node: HTMLElement): void => {
    const id = socialItemId(item);
    if (seen.has(id)) return;
    const next = lines.findIndex((line) => compareSocialItems(item, line.item) < 0);
    if (next === 0 && lines.length === SOCIAL_HISTORY.transcript) return;
    const index = next === -1 ? lines.length : next;
    const stick = atBottom();
    empty.remove();
    log.insertBefore(node, lines[index]?.node ?? null);
    lines.splice(index, 0, { id, item, node });
    seen.add(id);
    if (lines.length > SOCIAL_HISTORY.transcript) {
      const oldest = lines.shift();
      if (oldest) {
        seen.delete(oldest.id);
        oldest.node.remove();
      }
    }
    if (stick) toBottom();
    else jump.hidden = false;
  };

  return {
    element: h('div', { class: 'chat' }, log, jump, form),
    addChat(item, { isSelf, isHolder }) {
      insert(item,
        h(
          'p',
          { class: `chat-item${isSelf ? ' is-self' : ''}` },
          h('strong', { class: `chat-nick${isHolder ? ' is-holder' : ''}`, text: item.nick }),
          ' ',
          h('span', { class: 'chat-text', text: item.text }),
        ),
      );
    },
    addSystem(item) {
      insert(item, h('p', { class: 'chat-item chat-system', text: systemText(item) }));
    },
    focusInput: () => input.focus(),
  };
}

export interface PeopleHandlers {
  readonly announce: (message: string) => void;
  readonly onPass: (member: MemberView) => void;
}

export interface PeoplePanel {
  readonly element: HTMLElement;
  update(snapshot: RoomSnapshot, busyHandoff: boolean, speakers?: readonly string[]): void;
}

export function createPeoplePanel(handlers: PeopleHandlers): PeoplePanel {
  const code = h('p', { class: 'invite-code mono', text: '••••-••••-••••' });
  const link = h('p', { class: 'invite-link mono' });
  let inviteLink = '';
  let inviteCode = '';
  const copyLinkButton = copyButton(ROOM_TEXT.people.copyLink, () => inviteLink, handlers.announce);
  const copyCodeButton = copyButton(ROOM_TEXT.people.copyCode, () => inviteCode, handlers.announce);
  const passwordNote = h('p', { class: 'field-hint', text: ROOM_TEXT.people.withPassword, hidden: true });
  const invite = h(
    'section',
    { class: 'invite', 'aria-labelledby': 'invite-title' },
    h('h3', { class: 'side-title', id: 'invite-title', text: ROOM_TEXT.people.invite }),
    h('p', { class: 'invite-label', text: ROOM_TEXT.people.code }),
    code,
    link,
    h('div', { class: 'invite-actions' }, copyCodeButton, copyLinkButton),
    passwordNote,
  );

  const list = h('ul', { class: 'people', 'aria-label': ROOM_TEXT.people.list });
  const cache = new Map<string, HTMLElement>();
  const succession = h('p', { class: 'field-hint', text: ROOM_TEXT.people.successionHint });
  const noSuccessor = h('p', { class: 'callout', role: 'note', text: ROOM_TEXT.people.noSuccessor, hidden: true });
  const element = h(
    'div',
    { class: 'people-panel' },
    invite,
    h('section', { class: 'people-section', 'aria-labelledby': 'people-title' }, h('h3', { class: 'side-title', id: 'people-title', text: ROOM_TEXT.people.successionTitle }), succession, noSuccessor, list),
  );

  const latest = new Map<string, MemberView>();
  const create = (member: MemberView): HTMLElement => {
    const nick = h('span', { class: 'person-nick' });
    const role = h('span', { class: 'tag' });
    const detail = h('span', { class: 'person-detail mono' });
    const pass = h('button', { type: 'button', class: 'button button--small', hidden: true, text: ROOM_TEXT.host.pass });
    pass.addEventListener('click', () => {
      const current = latest.get(member.id);
      if (current) handlers.onPass(current);
    });
    return h('li', { class: 'person', 'data-id': member.id }, h('span', { class: 'person-head' }, nick, role), detail, pass);
  };

  return {
    element,
    update(snapshot, busyHandoff, speakers = []) {
      const room = snapshot.room;
      if (room && (room.inviteLink !== inviteLink || room.code !== inviteCode)) {
        inviteLink = room.inviteLink;
        inviteCode = room.code;
        setText(link, maskInvite(room.inviteLink));
        passwordNote.hidden = !room.hasPassword;
      }
      const selfIsHolder = snapshot.members.some((member) => member.isSelf && member.isHolder);
      latest.clear();
      for (const member of snapshot.members) latest.set(member.id, member);
      const ordered = [...snapshot.members].sort((a, b) => {
        if (a.isHolder !== b.isHolder) return a.isHolder ? -1 : 1;
        const ra = a.successionRank ?? Infinity;
        const rb = b.successionRank ?? Infinity;
        if (ra !== rb) return ra - rb;
        return a.nick.localeCompare(b.nick, 'pt-BR');
      });
      noSuccessor.hidden = !(selfIsHolder && snapshot.members.length > 1 && !snapshot.members.some((member) => !member.isSelf && member.canHost));
      syncKeyed(
        list,
        cache,
        ordered,
        (member) => member.id,
        create,
        (li, member) => {
          const nick = li.querySelector<HTMLElement>('.person-nick');
          const role = li.querySelector<HTMLElement>('.tag');
          const detail = li.querySelector<HTMLElement>('.person-detail');
          const pass = li.querySelector<HTMLButtonElement>('.button');
          if (!nick || !role || !detail || !pass) return;
          setText(nick, member.isSelf ? `${member.nick} (${ROOM_TEXT.people.self})` : member.nick);
          nick.classList.toggle('is-holder', member.isHolder);
          setText(role, roleLabel(member));
          role.classList.toggle('tag--reserve', member.reserveReady && !member.isHolder);
          const bits: string[] = [];
          if (member.successionRank !== null) bits.push(ROOM_TEXT.people.successor(member.successionRank + 1));
          if (member.quality) bits.push(member.quality);
          if (member.rttMs !== null && !member.isSelf) bits.push(formatMs(member.rttMs));
          if (speakers.includes(member.id)) bits.push(ROOM_TEXT.people.inVoice);
          setText(detail, bits.join(' · '));
          const canPass = selfIsHolder && !member.isSelf && member.canHost;
          pass.hidden = !canPass;
          pass.disabled = busyHandoff;
          pass.setAttribute('aria-label', ROOM_TEXT.people.passButton(member.nick));
        },
      );
    },
  };
}

export interface DiagnosticsPanel {
  readonly element: HTMLElement;
  update(snapshot: RoomSnapshot): void;
  readonly warningCount: () => number;
}

const metric = (label: string): { readonly item: HTMLElement; readonly value: HTMLElement } => {
  const value = h('dd', { class: 'metric-value mono' });
  return { item: h('div', { class: 'metric' }, h('dt', { class: 'metric-label', text: label }), value), value };
};

export function describePlayback(playback: PlaybackView): { readonly state: string; readonly buffer: string; readonly drift: string; readonly rate: string; readonly quality: string; readonly delay: string; readonly clock: string } {
  const D = ROOM_TEXT.diagnostics;
  const health = playback.health;
  const live = playback.status === 'live' || playback.status === 'switching';
  return {
    state: D.playerStates[health.state],
    buffer: live ? formatSeconds(health.bufferAheadMs) : '0,0 s',
    drift: live ? formatMs(health.driftMs) : '0 ms',
    rate: `${health.playbackRate.toFixed(3).replace('.', ',')}×`,
    quality: playback.quality ? (playback.preference === 'auto' ? `${playback.quality} auto` : playback.quality) : playback.preference === 'auto' ? 'auto' : playback.preference,
    delay: formatSeconds(playback.playoutDelayMs),
    clock: playback.clockErrorBoundMs === null ? ROOM_TEXT.controls.debugNoClock : `±${playback.clockErrorBoundMs.toFixed(1).replace('.', ',')} ms`,
  };
}

export function createDiagnosticsPanel(): DiagnosticsPanel {
  const S = ROOM_TEXT.diagnostics.summary;
  const state = metric(S.state);
  const buffer = metric(S.buffer);
  const drift = metric(S.drift);
  const rate = metric(S.rate);
  const quality = metric(S.quality);
  const delay = metric(S.delay);
  const clock = metric(S.clock);
  const tree = metric(S.tree);
  const grid = h('dl', { class: 'metrics' }, state.item, buffer.item, drift.item, rate.item, quality.item, delay.item, clock.item, tree.item);

  const C = ROOM_TEXT.diagnostics.columns;
  const rows = h('tbody');
  const rowCache = new Map<string, HTMLElement>();
  const table = h(
    'table',
    { class: 'peers' },
    h('caption', { class: 'visually-hidden', text: ROOM_TEXT.diagnostics.peers }),
    h('thead', null, h('tr', null, ...[C.peer, C.address, C.rtt, C.quality, C.level].map((name) => h('th', { scope: 'col', text: name })))),
    rows,
  );
  const peerNotes = h('ul', { class: 'diag-list' });
  const noteCache = new Map<string, HTMLElement>();
  const warnings = h('ul', { class: 'diag-list' });
  const warningCache = new Map<string, HTMLElement>();
  const noWarnings = h('p', { class: 'field-hint', text: ROOM_TEXT.diagnostics.noWarnings });
  let shown = 0;

  const element = h(
    'div',
    { class: 'diag-panel' },
    h('section', { 'aria-labelledby': 'diag-sum' }, h('h3', { class: 'side-title', id: 'diag-sum', text: ROOM_TEXT.diagnostics.title }), grid),
    h('section', { 'aria-labelledby': 'diag-peers' }, h('h3', { class: 'side-title', id: 'diag-peers', text: ROOM_TEXT.diagnostics.peers }),
      h('div', { class: 'peers-scroll', tabindex: '0', 'aria-labelledby': 'diag-peers' }, table), peerNotes),
    h('section', { 'aria-labelledby': 'diag-warn' }, h('h3', { class: 'side-title', id: 'diag-warn', text: ROOM_TEXT.diagnostics.warnings }), warnings, noWarnings),
  );

  const noteFor = (key: string, text: string, tone: 'warning' | 'blocking' | 'info', anchor: string, label: string): HTMLElement => {
    const li = h('li', { class: `diag-item diag-${tone}`, 'data-key': key }, icon(tone === 'blocking' ? 'blocking' : tone === 'warning' ? 'warning' : 'info', 18), h('span', { class: 'diag-body' }, h('span', { class: 'diag-text' }), ' ', helpLink(anchor, label, 'link diag-link')));
    setText(must(li, '.diag-text'), text);
    return li;
  };
  return {
    element,
    warningCount: () => shown,
    update(snapshot) {
      const text = describePlayback(snapshot.playback);
      setText(state.value, text.state);
      setText(buffer.value, text.buffer);
      setText(drift.value, text.drift);
      setText(rate.value, text.rate);
      setText(quality.value, text.quality);
      setText(delay.value, text.delay);
      setText(clock.value, text.clock);
      const self = snapshot.members.find((member) => member.isSelf);
      setText(tree.value, !self ? '-' : self.isHolder ? ROOM_TEXT.diagnostics.rootLevel : self.depth === null ? ROOM_TEXT.diagnostics.notPlaced : ROOM_TEXT.diagnostics.level(self.depth));

      const others = snapshot.members.filter((member) => !member.isSelf);
      syncKeyed(
        rows,
        rowCache,
        others,
        (member) => member.id,
        () => {
          const tr = h('tr', { class: 'peer-row' });
          for (const name of ['peer', 'address', 'rtt', 'quality', 'level']) tr.appendChild(h('td', { 'data-col': name }));
          return tr;
        },
        (tr, member) => {
          const route = describeRoute(member);
          const cell = (name: string): HTMLElement => must(tr, `[data-col=${name}]`);
          const peer = cell('peer');
          if (peer.dataset['nick'] !== member.nick || peer.dataset['role'] !== roleLabel(member)) {
            peer.dataset['nick'] = member.nick;
            peer.dataset['role'] = roleLabel(member);
            peer.replaceChildren(h('span', { class: 'peer-nick', text: member.nick }), h('span', { class: 'peer-role', text: roleLabel(member) }));
          }
          const address = cell('address');
          address.dataset['tone'] = route.tone;
          const addressText = route.address ?? ROOM_TEXT.diagnostics.noAddress;
          if (address.dataset['value'] !== `${route.label}|${addressText}`) {
            address.dataset['value'] = `${route.label}|${addressText}`;
            address.replaceChildren(h('span', { class: 'peer-address', title: addressText, text: addressText }), h('span', { class: 'peer-route', text: route.label }));
          }
          const rtt = cell('rtt');
          setText(rtt, member.rttMs === null ? '-' : formatMs(member.rttMs));
          rtt.setAttribute('aria-label', pingLabel(member.rttMs));
          setText(cell('quality'), member.quality ?? '-');
          setText(cell('level'), member.depth === null ? '-' : String(member.depth));
        },
      );

      const peerNoteItems: { readonly key: string; readonly text: string; readonly tone: 'warning'; readonly anchor: string; readonly label: string }[] = [];
      for (const member of others) {
        const route = describeRoute(member);
        if (route.outsideVpn) peerNoteItems.push({ key: `route-${member.id}`, text: ROOM_TEXT.diagnostics.notVpn(member.nick), tone: 'warning', anchor: route.help ?? 'rota-fora-da-vpn', label: ROOM_TEXT.diagnostics.notVpnHelp });
        else if (route.help === 'radmin-relay') peerNoteItems.push({ key: `rtt-${member.id}`, text: ROOM_TEXT.diagnostics.highRtt(member.nick), tone: 'warning', anchor: 'radmin-relay', label: ROOM_TEXT.diagnostics.highRttHelp });
      }
      syncKeyed(
        peerNotes,
        noteCache,
        peerNoteItems,
        (note) => note.key,
        (note) => noteFor(note.key, note.text, note.tone, note.anchor, note.label),
        (li, note) => setText(must(li, '.diag-text'), note.text),
      );

      const entries = recentDiagnostics(snapshot);
      syncKeyed(
        warnings,
        warningCache,
        entries,
        (entry) => `${entry.code}|${entry.peer ?? ''}`,
        (entry) => {
          const li = noteFor(`${entry.code}|${entry.peer ?? ''}`, DIAGNOSTIC_TEXT[entry.code], DIAGNOSTICS[entry.code].severity, helpAnchorOf(entry.code), ROOM_TEXT.alerts.help);
          must(li, '.diag-body').append(h('code', { class: 'diag-detail' }));
          return li;
        },
        (li, entry) => {
          setText(must(li, '.diag-text'), DIAGNOSTIC_TEXT[entry.code]);
          const detail = must(li, '.diag-detail');
          setText(detail, entry.detail ?? '');
          detail.hidden = !entry.detail;
        },
      );
      shown = entries.filter((entry) => DIAGNOSTICS[entry.code].severity !== 'info').length + peerNoteItems.length;
      noWarnings.hidden = entries.length + peerNoteItems.length > 0;
    },
  };
}
