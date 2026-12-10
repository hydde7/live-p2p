import { QUALITIES, ROOM_LIMITS, STORAGE_KEYS, type Quality } from '../contracts';
import { cleanLabel } from './format';

const HOST_DEFAULTS_KEY = 'live-p2p.ui.host';
const NICKNAME_COOKIE = '__Host-live-p2p-nickname=';
const NICKNAME_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function readNicknameCookie(): string {
  try {
    const entry = document.cookie.split(';').find(part => part.trimStart().startsWith(NICKNAME_COOKIE));
    return entry ? decodeURIComponent(entry.trimStart().slice(NICKNAME_COOKIE.length)) : '';
  } catch {
    return '';
  }
}

function writeNicknameCookie(nickname: string): void {
  try {
    const maxAge = nickname ? NICKNAME_MAX_AGE_SECONDS : 0;
    document.cookie = `${NICKNAME_COOKIE}${encodeURIComponent(nickname)}; Max-Age=${maxAge}; Path=/; Secure; SameSite=Lax`;
  } catch {}
}

export function loadNickname(): string {
  const nickname = cleanLabel(readNicknameCookie(), ROOM_LIMITS.nicknameMax);
  if (nickname) return nickname;
  const saved = cleanLabel(read(STORAGE_KEYS.nickname) ?? '', ROOM_LIMITS.nicknameMax);
  if (saved) writeNicknameCookie(saved);
  return saved;
}

export function saveNickname(nickname: string): string {
  const clean = cleanLabel(nickname, ROOM_LIMITS.nicknameMax);
  writeNicknameCookie(clean);
  write(STORAGE_KEYS.nickname, clean);
  return clean;
}

export interface HostDefaults {
  readonly roomName: string;
  readonly listed: boolean;
  readonly maxQuality: Quality;
  readonly lowerQualityOnFailure: boolean;
}

export function loadHostDefaults(): HostDefaults {
  const fallback: HostDefaults = { roomName: '', listed: true, maxQuality: '1080p', lowerQualityOnFailure: true };
  const raw = read(HOST_DEFAULTS_KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof HostDefaults, unknown>>;
    return {
      roomName: typeof parsed.roomName === 'string' ? cleanLabel(parsed.roomName, ROOM_LIMITS.roomNameMax) : '',
      listed: typeof parsed.listed === 'boolean' ? parsed.listed : true,
      maxQuality: QUALITIES.find(quality => quality === parsed.maxQuality) ?? fallback.maxQuality,
      lowerQualityOnFailure: typeof parsed.lowerQualityOnFailure === 'boolean' ? parsed.lowerQualityOnFailure : fallback.lowerQualityOnFailure,
    };
  } catch {
    return fallback;
  }
}

export function saveHostDefaults(defaults: HostDefaults): void {
  write(HOST_DEFAULTS_KEY, JSON.stringify(defaults));
}

export function loadVolume(): number {
  const value = Number(read(STORAGE_KEYS.volume));
  return Number.isFinite(value) && value >= 0 && value <= 1 && read(STORAGE_KEYS.volume) !== null ? value : 1;
}

export function saveVolume(volume: number): void {
  write(STORAGE_KEYS.volume, String(Math.min(1, Math.max(0, volume))));
}
