/**
 * Small DOM toolkit for the UI layer.
 *
 * The UI is real DOM rather than canvas-drawn widgets, which gives keyboard focus, screen-reader
 * semantics, text scaling and responsive layout from the platform. Every interactive element is
 * a native control with an accessible name.
 */
import { t, type Params } from '../i18n.ts';

type Child = Node | string | null | undefined | false;
type Props = Record<string, string | number | boolean | ((ev: Event) => void) | undefined>;

export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') node.addEventListener(key.replace(/^on/, '').toLowerCase(), value);
    else if (key === 'class') node.className = String(value);
    else if (key === 'text') node.textContent = String(value);
    else if (key in node && key !== 'list' && key !== 'role') (node as unknown as Record<string, unknown>)[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) if (child) node.append(child);
  return node;
};

/** A button whose label is a localization key. */
export const button = (key: string, onClick: () => void, opts: { params?: Params; variant?: 'primary' | 'danger' | 'quiet'; disabled?: boolean; id?: string } = {}): HTMLButtonElement =>
  el('button', { type: 'button', class: `btn ${opts.variant ?? ''}`.trim(), text: t(key, opts.params), onclick: onClick, disabled: opts.disabled, id: opts.id });

let fieldCounter = 0;

/**
 * Label + control + optional description, wired together for assistive technology.
 * `labelled` is the element the label refers to when the control is a wrapper (e.g. a slider row).
 */
export const field = (labelKey: string, control: HTMLElement, descriptionKey?: string, labelled: HTMLElement = control): HTMLElement => {
  const id = labelled.id || `f${++fieldCounter}`;
  labelled.id = id;
  const row = el('div', { class: 'field' }, el('label', { for: id, text: t(labelKey) }), control);
  if (descriptionKey) {
    const desc = el('p', { class: 'hint', id: `${id}-d`, text: t(descriptionKey) });
    labelled.setAttribute('aria-describedby', desc.id);
    row.append(desc);
  }
  return row;
};

export interface Slider {
  root: HTMLElement;
  input: HTMLInputElement;
}

export const slider = (value: number, range: { min: number; max: number; step: number }, onInput: (v: number) => void, format: (v: number) => string = String): Slider => {
  const out = el('output', { text: format(value) });
  const input = el('input', {
    type: 'range',
    min: range.min,
    max: range.max,
    step: range.step,
    value,
    oninput: () => {
      const v = Number(input.value);
      out.textContent = format(v);
      input.setAttribute('aria-valuetext', format(v));
      onInput(v);
    },
  });
  input.setAttribute('aria-valuetext', format(value));
  return { root: el('div', { class: 'slider' }, input, out), input };
};

export const toggle = (value: boolean, onChange: (v: boolean) => void): HTMLInputElement => {
  const input = el('input', { type: 'checkbox', checked: value, onchange: () => onChange(input.checked) });
  input.setAttribute('role', 'switch');
  return input;
};

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export const focusFirst = (root: HTMLElement): void => {
  const target = root.querySelector<HTMLElement>('[autofocus]') ?? root.querySelector<HTMLElement>(FOCUSABLE);
  target?.focus({ preventScroll: true });
};

/** Keeps Tab navigation inside `root` while it is the active screen or dialog. */
export const trapFocus = (root: HTMLElement): void => {
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.offsetParent !== null);
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
};

/** Modal confirmation for destructive actions. Resolves true only on explicit confirmation. */
export const confirmDialog = (host: HTMLElement, titleKey: string, bodyKey: string, confirmKey: string, params?: Params): Promise<boolean> =>
  new Promise((resolve) => {
    const previous = document.activeElement as HTMLElement | null;
    const close = (result: boolean): void => {
      overlay.remove();
      previous?.focus?.();
      resolve(result);
    };
    const title = el('h2', { id: 'dlg-title', text: t(titleKey, params) });
    const body = el('p', { id: 'dlg-body', text: t(bodyKey, params) });
    const dialog = el(
      'div',
      { class: 'dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'dlg-title', 'aria-describedby': 'dlg-body' },
      title,
      body,
      el('div', { class: 'row end' }, button('ui.cancel', () => close(false), { variant: 'quiet' }), button(confirmKey, () => close(true), { variant: 'danger' })),
    );
    const overlay = el('div', { class: 'overlay', onkeydown: (e: Event) => {
      if ((e as KeyboardEvent).key === 'Escape') {
        e.stopPropagation();
        close(false);
      }
    } }, dialog);
    trapFocus(dialog);
    host.append(overlay);
    // Focus lands on Cancel so a stray Enter never destroys anything.
    dialog.querySelector<HTMLElement>('button')?.focus();
  });
