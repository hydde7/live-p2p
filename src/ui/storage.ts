import { QUALITIES, ROOM_LIMITS, STORAGE_KEYS, type Quality, type WindowAudio } from '../contracts';
import { cleanLabel } from './format';

const HOST_DEFAULTS_KEY = 'live-p2p.ui.host';
const NICKNAME_COOKIE = '__Host-live-p2p-nickname=';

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

export function loadNickname(): string {
  try {
    // Versions up to 1.0.0 kept the nickname in a cookie, which was sent to the server on every request.
    const entry = document.cookie.split(';').map(part => part.trimStart()).find(part => part.startsWith(NICKNAME_COOKIE));
    if (entry) {
      document.cookie = `${NICKNAME_COOKIE}; Max-Age=0; Path=/; Secure; SameSite=Lax`;
      const nickname = cleanLabel(decodeURIComponent(entry.slice(NICKNAME_COOKIE.length)), ROOM_LIMITS.nicknameMax);
      if (nickname) return saveNickname(nickname);
    }
  } catch {}
  return cleanLabel(read(STORAGE_KEYS.nickname) ?? '', ROOM_LIMITS.nicknameMax);
}

export function saveNickname(nickname: string): string {
  const clean = cleanLabel(nickname, ROOM_LIMITS.nicknameMax);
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

const EMOTES_KEY = 'live-p2p.ui.emotes';

export function loadEmotes(): string[] {
  try {
    const parsed: unknown = JSON.parse(read(EMOTES_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string').slice(0, 16) : [];
  } catch {
    return [];
  }
}

export function saveEmotes(emotes: readonly string[]): void {
  write(EMOTES_KEY, JSON.stringify(emotes.slice(0, 16)));
}

const WINDOW_AUDIO_KEY = 'live-p2p.ui.window-audio';

export function loadWindowAudio(): WindowAudio {
  return read(WINDOW_AUDIO_KEY) === 'system' ? 'system' : 'window';
}

export function saveWindowAudio(scope: WindowAudio): void {
  write(WINDOW_AUDIO_KEY, scope);
}

export function loadVolume(): number {
  const value = Number(read(STORAGE_KEYS.volume));
  return Number.isFinite(value) && value >= 0 && value <= 1 && read(STORAGE_KEYS.volume) !== null ? value : 1;
}

export function saveVolume(volume: number): void {
  write(STORAGE_KEYS.volume, String(Math.min(1, Math.max(0, volume))));
}
