/**
 * Invite credentials stay in the fragment, which browsers never send to the server. Remove the
 * whole fragment once read, including for invalid or outdated invites.
 * Light on purpose (imports only the contract): the entry page may import it statically.
 */
import { parseInvite } from '../contracts';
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
  if (!params.has('c') && !params.has('v') && !params.has('p')) return null;
  if (scrub && history) history.replaceState(null, '', where.pathname + where.search);
  return parseInvite(`#${fragment}`);
}
