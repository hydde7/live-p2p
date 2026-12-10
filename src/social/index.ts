import {
  MEDIA, REACTION_LIMITS, ROOM_LIMITS, asCommonMs, type ChatItem, type ClockPort, type LocalMs, type PeerId,
  type ReactionItem, type ReactionKind, type SocialEvents, type SocialMessage, type SocialPort, type SystemItem,
  type TimerPort, type TransportPeerInfo, type TransportPort, type Unsubscribe,
} from '../contracts';
import { createEmitter } from '../sync/emitter';
import { browserTimers } from '../sync/timers';
import {
  SOCIAL_HISTORY, compareSocialItems, createRateLimit, isReactionKind, readChatItem, readReactionItem, readSystemItem, socialItemId,
} from './items';
import { createVoiceControl, voiceTransportFor } from './voice-control';

interface SocialDeps {
  readonly transport: TransportPort;
  readonly clock: ClockPort;
  readonly timers: TimerPort;
}

type TranscriptEntry = { readonly type: 'chat'; readonly item: ChatItem; shown: boolean } |
  { readonly type: 'system'; readonly item: SystemItem; shown: boolean };
type ReactionEntry = { readonly type: 'reaction'; readonly item: ReactionItem; shown: boolean };
type Entry = TranscriptEntry | ReactionEntry;

type Draft = { readonly type: 'chat'; readonly text: string; readonly at: LocalMs } |
  { readonly type: 'reaction'; readonly kind: ReactionKind; readonly at: LocalMs };

type SyncPage = { t: 'social-sync'; chat: ChatItem[]; reactions: ReactionItem[]; system: SystemItem[] };

const SYNC_BYTES = ROOM_LIMITS.controlMessageMax - 1024;
const SYNC_PAGE_SPACING_MS = 32;
const SYNC_INTERVAL_MS = 5000;
const MAX_ITEMS = SOCIAL_HISTORY.transcript + SOCIAL_HISTORY.reactions;
const MAX_KNOWN_ID_LENGTH = 320;
// Trystero can reuse the tab's PeerId after leaving and rejoining the room.
const authorSequences = new Map<PeerId, number>();

function ready(peer: TransportPeerInfo): boolean {
  return peer.route.status === 'verified' && (!('ready' in peer) || peer.ready === true);
}

function emptyPage(): SyncPage {
  return { t: 'social-sync', chat: [], reactions: [], system: [] };
}

function insert<E extends Entry>(entries: E[], entry: E, limit: number): E | undefined {
  const index = entries.findIndex(({ item }) => compareSocialItems(entry.item, item) < 0);
  entries.splice(index === -1 ? entries.length : index, 0, entry);
  return entries.length > limit ? entries.shift() : undefined;
}

export function createSocial(transport: TransportPort, clock: ClockPort): SocialPort;
export function createSocial(deps: SocialDeps): SocialPort;
export function createSocial(input: TransportPort | SocialDeps, suppliedClock?: ClockPort): SocialPort {
  if ('transport' in input) return makeSocial(input);
  if (!suppliedClock) throw new TypeError('createSocial requires a clock');
  return makeSocial({ transport: input, clock: suppliedClock, timers: browserTimers });
}

function makeSocial({ transport, clock, timers }: SocialDeps): SocialPort {
  const events = createEmitter<SocialEvents>();
  const voice = createVoiceControl(transport, (state) => events.emit('voice', state));
  const audioTransport = voiceTransportFor(transport);
  const encoder = new TextEncoder();
  const entries = new Map<string, Entry>();
  const transcript: TranscriptEntry[] = [];
  const reactions: ReactionEntry[] = [];
  const connected = new Set<PeerId>();
  const replies = new Map<PeerId, number>();
  const subscriptions: Unsubscribe[] = [];
  const drafts: Draft[] = [];
  const sendLimit = createRateLimit(REACTION_LIMITS.perSecond, 2 * REACTION_LIMITS.perSecond);
  const receiveLimits = new Map<PeerId, (now: number) => boolean>();
  let self: PeerId | null = null;
  let nick = '';
  let previousStamp = 0;
  let playoutDelay: number = MEDIA.playoutDelayMs;
  let wake: number | null = null;
  let syncPeer = 0;

  const sizeOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).byteLength;

  function retain(entry: Entry): boolean {
    const id = socialItemId(entry.item);
    if (entries.has(id)) return false;
    entries.set(id, entry);
    const evicted = entry.type === 'reaction'
      ? insert(reactions, entry, SOCIAL_HISTORY.reactions)
      : insert(transcript, entry, SOCIAL_HISTORY.transcript);
    if (evicted) entries.delete(socialItemId(evicted.item));
    return evicted !== entry;
  }

  function orderedEntries(): Entry[] {
    return [...transcript, ...reactions].sort((a, b) => compareSocialItems(a.item, b.item));
  }

  function clearWake(): void {
    if (wake !== null) timers.clearTimeout(wake);
    wake = null;
  }

  function schedule(): void {
    clearWake();
    if (self === null || !clock.ready) return;
    const next = reactions.find((entry) => !entry.shown);
    if (!next) return;
    const now = timers.now();
    const due = next.item.commonTs + playoutDelay;
    const wait = due <= clock.toCommon(now) ? 0 : Math.max(1, Math.ceil(clock.toLocal(asCommonMs(due)) - now));
    wake = timers.setTimeout(showDue, Math.min(wait, 1000));
  }

  function showDue(): void {
    wake = null;
    if (self === null || !clock.ready) return;
    const playhead = clock.toCommon(timers.now()) - playoutDelay;
    for (const entry of reactions) {
      if (entry.item.commonTs > playhead) break;
      if (entry.shown || entries.get(socialItemId(entry.item)) !== entry) continue;
      entry.shown = true;
      if (playhead - entry.item.commonTs <= MEDIA.fragmentDurationMs) events.emit('reaction', entry.item);
    }
    schedule();
  }

  function publish(draft: Draft): void {
    if (self === null) return;
    const seq = (authorSequences.get(self) ?? 0) + 1;
    authorSequences.set(self, seq);
    // A clock correction may move the estimate backwards. Keep this author's sequence ordered.
    previousStamp = Math.max(previousStamp, clock.toCommon(draft.at));
    const identity = { id: `${self}:${seq}`, author: self, seq, commonTs: asCommonMs(previousStamp) };
    if (draft.type === 'chat') {
      const item = { ...identity, nick, text: draft.text };
      transport.sendControl('all', { t: 'chat', item });
      showChat(item);
    } else {
      const item = { ...identity, kind: draft.kind };
      retain({ type: 'reaction', item, shown: false });
      transport.sendControl('all', { t: 'reaction', item });
    }
  }

  function submit(draft: Draft): void {
    if (self === null) return;
    if (draft.type === 'reaction' && !clock.ready) {
      if (drafts.length === MAX_ITEMS) drafts.shift();
      drafts.push(draft);
      return;
    }
    publish(draft);
    schedule();
  }

  function showChat(item: ChatItem): void {
    if (retain({ type: 'chat', item, shown: true })) events.emit('chat', item);
  }

  function showSystem(item: SystemItem): boolean {
    if (!retain({ type: 'system', item, shown: true })) return false;
    events.emit('system', item);
    return true;
  }

  function whenClockReady(): void {
    for (const draft of drafts.splice(0)) publish(draft);
    schedule();
  }

  function request(to: PeerId | 'all'): void {
    const known: string[] = [];
    let bytes = sizeOf({ t: 'social-sync-request', known });
    // An exact list repairs gaps below the highest sequence observed from each author.
    for (const { item } of orderedEntries().reverse()) {
      const id = socialItemId(item);
      bytes += sizeOf(id) + 1;
      if (bytes > SYNC_BYTES) break;
      known.push(id);
    }
    transport.sendControl(to, { t: 'social-sync-request', known });
    voice.announce(to);
  }

  function cancelReply(peer: PeerId): void {
    const timer = replies.get(peer);
    if (timer !== undefined) timers.clearTimeout(timer);
    replies.delete(peer);
  }

  function reply(to: PeerId, advertised: readonly string[] | undefined): void {
    voice.announce(to);
    if (replies.has(to)) return;
    const known = new Set(Array.isArray(advertised)
      ? advertised.slice(0, MAX_ITEMS).filter((id: unknown) => typeof id === 'string' && id.length <= MAX_KNOWN_ID_LENGTH)
      : []);
    const reactionFloor = clock.ready ? clock.toCommon(timers.now()) - MEDIA.maxPlayoutDelayMs - MEDIA.fragmentDurationMs : -Infinity;
    const missing = orderedEntries().filter(({ type, item }) => !known.has(socialItemId(item)) &&
      (type !== 'reaction' || item.commonTs >= reactionFloor));
    let offset = 0;

    function sendPage(): void {
      replies.delete(to);
      if (self === null || !connected.has(to)) return;
      const page = emptyPage();
      let bytes = sizeOf(page);
      for (let entry = missing[offset]; entry; entry = missing[offset]) {
        bytes += sizeOf(entry.item) + 1;
        if (bytes > SYNC_BYTES) break;
        switch (entry.type) {
          case 'chat': page.chat.push(entry.item); break;
          case 'reaction': page.reactions.push(entry.item); break;
          case 'system': page.system.push(entry.item); break;
        }
        offset += 1;
      }
      if (page.chat.length + page.reactions.length + page.system.length === 0) return;
      if (transport.sendControl(to, page) > 0 && offset < missing.length) {
        replies.set(to, timers.setTimeout(sendPage, SYNC_PAGE_SPACING_MS));
      }
    }

    sendPage();
  }

  function merge(message: Extract<SocialMessage, { t: 'social-sync' }>): void {
    const canReplay = (item: ChatItem | ReactionItem): boolean =>
      item.author !== self || item.seq <= (authorSequences.get(item.author) ?? 0);
    if (Array.isArray(message.chat)) for (const raw of message.chat.slice(0, SOCIAL_HISTORY.transcript)) {
      const item = readChatItem(raw);
      if (item && canReplay(item)) showChat(item);
    }
    if (Array.isArray(message.reactions)) for (const raw of message.reactions.slice(0, SOCIAL_HISTORY.reactions)) {
      const item = readReactionItem(raw);
      if (item && canReplay(item)) retain({ type: 'reaction', item, shown: false });
    }
    if (Array.isArray(message.system)) for (const raw of message.system.slice(0, SOCIAL_HISTORY.transcript)) {
      const item = readSystemItem(raw);
      if (item) showSystem(item);
    }
    schedule();
  }

  function connect(peer: TransportPeerInfo): void {
    if (peer.id === self || !ready(peer) || connected.has(peer.id)) return;
    connected.add(peer.id);
    request(peer.id);
  }

  function disconnect(peer: PeerId): void {
    connected.delete(peer);
    receiveLimits.delete(peer);
    cancelReply(peer);
    voice.removePeer(peer);
  }

  function rotateSync(): void {
    const peers = transport.peers().filter(ready);
    if (peers.length === 0) return;
    const peer = peers[syncPeer % peers.length];
    if (!peer) return;
    syncPeer += 1;
    if (!connected.has(peer.id)) connect(peer);
    else request(peer.id);
  }

  return {
    on: events.on,
    start(id, nickname, microphone = null) {
      if (self !== null) return;
      self = id;
      nick = nickname.trim().slice(0, ROOM_LIMITS.nicknameMax);
      voice.start(microphone);
      subscriptions.push(
        clock.on('ready', whenClockReady),
        clock.on('step', schedule),
        transport.on('peer-join', connect),
        transport.on('peer-leave', ({ id: peer }) => disconnect(peer)),
        transport.on('route', ({ id: peer, verdict }) => {
          if (verdict.status !== 'verified') disconnect(peer);
          else {
            const info = transport.peers().find(({ id: candidate }) => candidate === peer);
            if (info) connect(info);
          }
        }),
        timers.every(SYNC_INTERVAL_MS, rotateSync),
      );
      if (audioTransport) subscriptions.push(
        audioTransport.on('peer-ready', connect),
        audioTransport.on('peer-blocked', ({ id: peer }) => disconnect(peer)),
        audioTransport.on('voice', ({ from, stream }) => {
          if (!stream || connected.has(from)) voice.receiveStream(from, stream);
        }),
      );
      for (const peer of transport.peers()) connect(peer);
    },
    stop() {
      if (self === null) return;
      self = null;
      for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
      for (const peer of replies.keys()) cancelReply(peer);
      clearWake();
      voice.stop();
      entries.clear();
      transcript.length = 0;
      reactions.length = 0;
      drafts.length = 0;
      connected.clear();
      receiveLimits.clear();
      previousStamp = 0;
      syncPeer = 0;
      playoutDelay = MEDIA.playoutDelayMs;
      events.clear();
    },
    handleControl(from, message) {
      if (self === null || from === self || !message || typeof message !== 'object') return;
      // Transport has already checked the route. Its ready event can run after the first incoming control.
      if (!connected.has(from)) {
        const peer = transport.peers().find(({ id }) => id === from);
        if (!peer || !ready(peer)) return;
        connect(peer);
      }
      switch (message.t) {
        case 'chat': {
          const item = readChatItem(message.item);
          if (item?.author === from) showChat(item);
          break;
        }
        case 'reaction': {
          let allow = receiveLimits.get(from);
          if (!allow) receiveLimits.set(from, allow = createRateLimit(2 * REACTION_LIMITS.perSecond, 4 * REACTION_LIMITS.perSecond));
          if (!allow(timers.now())) break;
          const item = readReactionItem(message.item);
          if (item?.author === from && retain({ type: 'reaction', item, shown: false })) schedule();
          break;
        }
        case 'social-sync-request': reply(from, message.known); break;
        case 'social-sync': merge(message); break;
        case 'voice-state':
          if (typeof message.enabled === 'boolean' && typeof message.muted === 'boolean') voice.receiveState(from, message.enabled, message.muted);
          break;
      }
    },
    sendChat(text) {
      const clean = text.trim().slice(0, ROOM_LIMITS.chatTextMax);
      if (clean) submit({ type: 'chat', text: clean, at: timers.now() });
    },
    sendReaction(kind) {
      const now = timers.now();
      if (isReactionKind(kind) && sendLimit(now)) submit({ type: 'reaction', kind, at: now });
    },
    postSystem(item) {
      if (self === null) return;
      const notice = readSystemItem(item);
      if (!notice || !showSystem(notice)) return;
      transport.sendControl('all', { t: 'social-sync', chat: [], system: [notice] });
    },
    setPlayoutDelay(ms) {
      if (!Number.isFinite(ms)) return;
      playoutDelay = Math.max(MEDIA.minPlayoutDelayMs, Math.min(MEDIA.maxPlayoutDelayMs, ms));
      schedule();
    },
    resync() { if (self !== null) request('all'); },
    setVoice: voice.setVoice,
    setMuted: voice.setMuted,
    setDeafened: voice.setDeafened,
    history: () => transcript.flatMap((entry) => entry.shown && entry.type === 'chat' ? [entry.item] : []),
    transcript: () => transcript.flatMap((entry) => entry.shown ? [entry.item] : []),
  };
}
