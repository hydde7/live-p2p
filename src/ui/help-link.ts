import { h } from './dom';

export const HELP_HASH_PREFIX = '#ajuda';

export function helpAnchorFromHash(hash: string): string | null {
  if (hash !== HELP_HASH_PREFIX && !hash.startsWith(`${HELP_HASH_PREFIX}/`)) return null;
  return decodeURIComponent(hash.slice(HELP_HASH_PREFIX.length + 1));
}

export async function openHelpAt(anchor: string): Promise<void> {
  const help = await import('./help');
  help.openHelp(anchor);
}

export function helpLink(anchor: string, label: string, className = 'link'): HTMLAnchorElement {
  const link = h('a', { href: `${HELP_HASH_PREFIX}/${encodeURIComponent(anchor)}`, class: className, text: label });
  link.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void openHelpAt(anchor);
  });
  return link;
}
