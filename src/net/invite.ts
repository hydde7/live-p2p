/**
 * The password travels only in the URL fragment, which browsers never send to the server. It is then
 * removed from the address bar and from this history entry, so it does not show up in screenshots,
 * screen shares or the history list.
 * Light on purpose (imports only the contract): the entry page may import it statically.
 */
import { INVITE_VERSION, parseInvite } from '../contracts';
import type { InviteResult } from '../contracts';

export interface InviteLocation {
  readonly hash: string;
  readonly pathname: string;
  readonly search: string;
}

export interface InviteHistory {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export function takeInviteFromLocation(
  where: InviteLocation = location,
  history: InviteHistory | null = typeof window === 'undefined' ? null : window.history,
  scrub = true,
): InviteResult | null {
  const fragment = where.hash.startsWith('#') ? where.hash.slice(1) : where.hash;
  if (!fragment) return null;
  const params = new URLSearchParams(fragment);
  if (!params.has('c')) return null;
  const result = parseInvite(`#${fragment}`);
  if (scrub && params.has('p') && history) {
    const kept = new URLSearchParams({ v: params.get('v') ?? INVITE_VERSION });
    const code = params.get('c');
    if (code) kept.set('c', result.ok ? result.invite.code : code);
    history.replaceState(null, '', `${where.pathname}${where.search}#${kept.toString()}`);
  }
  return result;
}
