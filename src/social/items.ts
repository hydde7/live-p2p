import {
  REACTION_LIMITS, ROOM_LIMITS, asCommonMs, type ChatItem, type ReactionItem, type ReactionKind, type SystemItem,
} from '../contracts';
import { numberIn, peerId, record, uint } from '../host/validation';

export const SOCIAL_HISTORY = { transcript: 200, reactions: 256 } as const;

export type SocialItem = ChatItem | ReactionItem | SystemItem;

export function socialItemId(item: SocialItem): string {
  if ('author' in item) return item.id;
  const subject = item.subjects.at(-1);
  if (subject && item.epoch !== undefined && (item.kind === 'holder-changed' || item.kind === 'holder-waiting-capture')) {
    return `system:${item.kind}:${item.epoch}:${subject.id}`;
  }
  return `system:${item.kind}:${item.commonTs}:${item.subjects.map(({ id }) => id).join(':')}`;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSocialItems(a: SocialItem, b: SocialItem): number {
  const time = a.commonTs - b.commonTs;
  if (time !== 0) return time;
  if ('author' in a) return 'author' in b ? compareText(a.author, b.author) || a.seq - b.seq : -1;
  if ('author' in b) return 1;
  return compareText(socialItemId(a), socialItemId(b));
}

const EMOJI_PART = /\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:[\u{E0020}-\u{E007E}]+\u{E007F})?/u.source;
const EMOJI_FLAG_OR_KEYCAP = /\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3/u.source;
const EMOJI = new RegExp(`^(?:${EMOJI_FLAG_OR_KEYCAP}|${EMOJI_PART}(?:\\u200D${EMOJI_PART})*)$`, 'u');

export function isReactionKind(value: unknown): value is ReactionKind {
  return typeof value === 'string' && value.length > 0 && value.length <= REACTION_LIMITS.maxLength && EMOJI.test(value);
}

export function createRateLimit(perSecond: number, burst: number): (now: number) => boolean {
  let tokens = burst;
  let last: number | null = null;
  return (now) => {
    if (last !== null) tokens = Math.min(burst, tokens + Math.max(0, now - last) * perSecond / 1000);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

function isNick(value: unknown): value is string {
  return typeof value === 'string' && value.length <= ROOM_LIMITS.nicknameMax && value.trim().length > 0;
}

function authoredItem(value: Record<string, unknown>): Pick<ChatItem, 'id' | 'author' | 'seq' | 'commonTs'> | null {
  const { id, author, seq, commonTs } = value;
  if (!peerId(author) || author.includes(':') || !uint(seq, 1, Number.MAX_SAFE_INTEGER) ||
      !numberIn(commonTs, 0) || id !== `${author}:${seq}`) return null;
  return { id, author, seq, commonTs: asCommonMs(commonTs) };
}

export function readChatItem(value: unknown): ChatItem | null {
  if (!record(value)) return null;
  const { nick, text } = value;
  if (!isNick(nick) || typeof text !== 'string' || text.length > ROOM_LIMITS.chatTextMax || !text.trim()) return null;
  const identity = authoredItem(value);
  return identity && { ...identity, nick, text };
}

export function readReactionItem(value: unknown): ReactionItem | null {
  if (!record(value) || !isReactionKind(value['kind'])) return null;
  const identity = authoredItem(value);
  return identity && { ...identity, kind: value['kind'] };
}

const systemKinds = ['holder-changed', 'holder-waiting-capture', 'member-joined', 'member-left', 'quorum-lost', 'stream-restarted'] as const;

export function readSystemItem(value: unknown): SystemItem | null {
  if (!record(value)) return null;
  const { kind, commonTs, epoch, handoff, subjects } = value;
  const validKind = systemKinds.find((candidate) => candidate === kind);
  if (!validKind || !numberIn(commonTs, 0) || (epoch !== undefined && !uint(epoch, 1)) ||
      (handoff !== undefined && typeof handoff !== 'boolean') ||
      !Array.isArray(subjects) || subjects.length > 2) return null;
  const validSubjects: SystemItem['subjects'][number][] = [];
  for (const subject of subjects as unknown[]) {
    if (!record(subject)) return null;
    const { id, nick } = subject;
    if (!peerId(id) || id.includes(':') || !isNick(nick)) return null;
    validSubjects.push({ id, nick });
  }
  return { kind: validKind, commonTs: asCommonMs(commonTs), subjects: validSubjects,
    ...(epoch === undefined ? {} : { epoch }), ...(handoff === undefined ? {} : { handoff }) };
}
