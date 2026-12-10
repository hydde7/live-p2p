import { h, nextId, type Child } from './dom';

export interface Modal {
  readonly element: HTMLDialogElement;
  readonly closed: Promise<string>;
  close(value?: string): void;
  setBody(children: readonly Child[]): void;
  setTitle(title: string): void;
}

export interface ModalOptions {
  readonly title: string;
  readonly body: readonly Child[];
  readonly dismissible?: boolean;
  readonly className?: string;
  readonly initialFocus?: string;
}

export function openModal(options: ModalOptions): Modal {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = nextId('modal-title');
  const heading = h('h2', { id: titleId, class: 'modal-title', text: options.title });
  const content = h('div', { class: 'modal-body' }, ...options.body);
  const dialog = h('dialog', { class: ['modal', options.className].filter(Boolean).join(' '), 'aria-labelledby': titleId }, heading, content);
  const dismissible = options.dismissible !== false;

  let resolve: (value: string) => void = () => undefined;
  const closed = new Promise<string>((done) => {
    resolve = done;
  });

  dialog.addEventListener('cancel', (event) => {
    if (!dismissible) event.preventDefault();
  });
  dialog.addEventListener('click', (event) => {
    if (dismissible && event.target === dialog) dialog.close('');
  });
  dialog.addEventListener('close', () => {
    const value = dialog.returnValue;
    dialog.remove();
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    resolve(value);
  });

  document.body.appendChild(dialog);
  dialog.showModal();
  const first =
    (options.initialFocus ? dialog.querySelector<HTMLElement>(options.initialFocus) : null) ??
    dialog.querySelector<HTMLElement>('input, select, textarea, button, a[href]');
  first?.focus({ preventScroll: true });

  return {
    element: dialog,
    closed,
    close: (value = '') => {
      if (dialog.open) dialog.close(value);
    },
    setBody: (children) => {
      content.replaceChildren(...children.map((child) => (typeof child === 'string' ? document.createTextNode(child) : child)).filter((node): node is Node => node instanceof Node));
      (dialog.querySelector<HTMLElement>('input, select, textarea, button, a[href]'))?.focus({ preventScroll: true });
    },
    setTitle: (title) => {
      heading.textContent = title;
    },
  };
}

export async function confirmModal(options: {
  readonly title: string;
  readonly message: string;
  readonly confirm: string;
  readonly cancel: string;
  readonly danger?: boolean;
}): Promise<boolean> {
  const modal = openModal({
    title: options.title,
    className: 'modal-confirm',
    body: [
      h('p', { class: 'modal-text', text: options.message }),
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { type: 'button', class: 'button', onclick: () => modal.close('no'), text: options.cancel }),
        h('button', { type: 'button', class: options.danger ? 'button button--danger' : 'button button--primary', onclick: () => modal.close('yes'), text: options.confirm }),
      ),
    ],
    initialFocus: '.button',
  });
  return (await modal.closed) === 'yes';
}
