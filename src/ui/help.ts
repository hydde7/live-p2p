import '../styles/help.css';
import { h, must, type Child } from './dom';
import { HELP_GROUPS, HELP_SECTIONS, HELP_TEXT, type HelpBlock, type HelpSection } from './help-content';
import { icon } from './icons';

let open: HTMLDialogElement | null = null;

function renderBlock(block: HelpBlock, openAt: (anchor: string) => void): Child {
  switch (block.kind) {
    case 'p':
      return h('p', { text: block.text });
    case 'steps':
      return h('ol', { class: 'help-steps' }, ...block.items.map((item) => h('li', { text: item })));
    case 'list':
      return h('ul', { class: 'help-list' }, ...block.items.map((item) => h('li', { text: item })));
    case 'note':
      return h('p', { class: 'help-note', text: block.text });
    case 'external':
      return h('p', null, h('a', { class: 'link help-external', href: block.href, target: '_blank', rel: 'noopener noreferrer', text: block.label }), ' ', h('span', { class: 'help-url mono', text: block.href.replace('https://', '') }));
    case 'see':
      return h(
        'p',
        { class: 'help-see' },
        HELP_TEXT.seeAlso,
        h('a', {
          class: 'link',
          href: `#ajuda/${encodeURIComponent(block.anchor)}`,
          text: block.label,
          onclick: (event: Event) => {
            event.preventDefault();
            openAt(block.anchor);
          },
        }),
      );
  }
}

function renderSection(section: HelpSection, openAt: (anchor: string) => void): HTMLElement {
  return h(
    'section',
    { class: 'help-section', id: `ajuda-${section.id}`, 'aria-labelledby': `ajuda-${section.id}-title` },
    h('h3', { class: 'help-section-title', id: `ajuda-${section.id}-title`, tabindex: '-1', text: section.title }),
    ...section.blocks.map((block) => renderBlock(block, openAt)),
  );
}

export function openHelp(anchor = ''): void {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (open?.isConnected) {
    scrollToSection(open, anchor);
    return;
  }
  const dialog = h('dialog', { class: 'help', 'aria-labelledby': 'help-title' });
  const openAt = (next: string): void => scrollToSection(dialog, next);
  const close = h('button', { type: 'button', class: 'help-close', 'aria-label': HELP_TEXT.close, onclick: () => dialog.close() }, icon('close', 22));

  const navGroup = (group: HelpSection['group']): HTMLElement =>
    h(
      'div',
      { class: 'help-nav-group' },
      h('p', { class: 'help-nav-title', text: HELP_GROUPS[group] }),
      h(
        'ul',
        null,
        ...HELP_SECTIONS.filter((section) => section.group === group).map((section) =>
          h(
            'li',
            null,
            h('a', {
              href: `#ajuda/${encodeURIComponent(section.id)}`,
              class: 'help-nav-link',
              text: section.title,
              onclick: (event: Event) => {
                event.preventDefault();
                openAt(section.id);
              },
            }),
          ),
        ),
      ),
    );

  const article = h(
    'div',
    { class: 'help-article' },
    h('p', { class: 'help-intro', text: HELP_TEXT.intro }),
    h('h3', { class: 'help-group-title', text: HELP_GROUPS.tutorial }),
    ...HELP_SECTIONS.filter((section) => section.group === 'tutorial').map((section) => renderSection(section, openAt)),
    h('h3', { class: 'help-group-title', text: HELP_GROUPS.problems }),
    ...HELP_SECTIONS.filter((section) => section.group === 'problems').map((section) => renderSection(section, openAt)),
  );

  dialog.append(
    h('header', { class: 'help-head' }, h('h2', { class: 'help-title', id: 'help-title', text: HELP_TEXT.title }), close),
    h('div', { class: 'help-body' }, h('nav', { class: 'help-nav', 'aria-label': HELP_TEXT.contents }, navGroup('tutorial'), navGroup('problems')), article),
  );
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (open === dialog) open = null;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  });
  document.body.appendChild(dialog);
  dialog.showModal();
  open = dialog;
  scrollToSection(dialog, anchor);
}

function scrollToSection(dialog: HTMLDialogElement, anchor: string): void {
  const body = must(dialog, '.help-article');
  if (!anchor) {
    body.scrollTo({ top: 0 });
    must(dialog, '.help-close').focus({ preventScroll: true });
    return;
  }
  const section = dialog.querySelector<HTMLElement>(`#ajuda-${CSS.escape(anchor)}`);
  if (!section) return;
  section.scrollIntoView({ block: 'start' });
  must<HTMLElement>(section, '.help-section-title').focus({ preventScroll: true });
}
