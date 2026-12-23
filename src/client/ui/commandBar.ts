/**
 * Chat and commands: what was said, a line to type on, and once it starts with "/", a list of what
 * can follow. Up and Down go through the list (or through earlier lines when there is none), Tab
 * takes a suggestion, Enter sends.
 */
import type { CommandInfo } from '../../net/protocol.ts';
import { complete, type Completion, type Vocabulary } from '../completions.ts';
import { t } from '../i18n.ts';
import { el } from './dom.ts';

export interface CommandBarActions {
  commands(): readonly CommandInfo[];
  vocabulary(): Vocabulary;
  chatLines(): readonly string[];
  send(text: string): void;
}

/** Lines sent this session, oldest first. */
const history: string[] = [];

export const commandBar = (start: string, a: CommandBarActions): { root: HTMLElement; refresh(): void } => {
  let choices: Completion[] = [];
  let at = -1;
  let back = 0;
  const words = a.vocabulary();
  const list = el('div', { class: 'command-list', role: 'listbox', id: 'command-list', 'aria-label': t('command.suggestions') });
  const usage = el('p', { class: 'command-usage' });
  const input = el('input', { type: 'text', maxLength: 255, autofocus: true, autocomplete: 'off', spellcheck: false, role: 'combobox', 'aria-label': t('command.label'), 'aria-controls': 'command-list', 'aria-autocomplete': 'list', placeholder: t('chat.hint'), value: start });

  const mark = (i: number): void => {
    at = i;
    [...list.children].forEach((c, k) => c.setAttribute('aria-selected', String(k === at)));
    const chosen = list.children[at];
    chosen?.scrollIntoView({ block: 'nearest' });
    if (chosen) input.setAttribute('aria-activedescendant', chosen.id);
    else input.removeAttribute('aria-activedescendant');
  };
  const refresh = (): void => {
    const r = complete(input.value, a.commands(), words);
    choices = r.choices;
    usage.textContent = r.usage.join('   ');
    usage.hidden = r.usage.length === 0;
    list.replaceChildren(
      ...choices.map((c, i) =>
        el('button', { type: 'button', class: 'command-item', role: 'option', id: `command-${i}`, tabIndex: -1, onclick: () => take(i), onmousemove: () => at !== i && mark(i) }, el('span', { text: c.label }), c.help ? el('small', { text: t(c.help) }) : null),
      ),
    );
    list.hidden = choices.length === 0;
    input.setAttribute('aria-expanded', String(choices.length > 0));
    mark(-1);
  };
  const setText = (text: string): void => {
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    refresh();
  };
  const take = (i: number): void => {
    const c = choices[i];
    if (c) setText(c.line);
    input.focus();
  };
  input.addEventListener('input', () => {
    back = 0;
    refresh();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      take(Math.max(0, at));
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      if (choices.length > 0 && back === 0) return mark((at + step + choices.length + (at < 0 && step < 0 ? 1 : 0)) % choices.length);
      const next = Math.max(0, Math.min(history.length, back - step));
      if (next === back) return;
      setText(next === 0 ? '' : history[history.length - next]!);
      back = next;
    } else if (e.key === 'Enter' && at >= 0) {
      e.preventDefault();
      take(at);
    }
  });
  const form = el(
    'form',
    {
      class: 'command-line',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const text = input.value.trim();
        if (text && history[history.length - 1] !== text) history.push(text);
        a.send(text);
      },
    },
    input,
    el('button', { type: 'submit', class: 'btn primary', text: t('command.send') }),
  );
  const key = (name: string, does: string): HTMLElement => el('span', {}, el('kbd', { text: name }), ` ${t(does)}`);
  const lines = a.chatLines();
  const log = el('div', { class: 'chat-log', hidden: lines.length === 0 }, ...lines.map((line) => el('p', { text: line })));
  requestAnimationFrame(() => (log.scrollTop = log.scrollHeight));
  const root = el('div', { class: 'command-box' }, log, list, usage, form, el('div', { class: 'command-keys' }, key('Tab', 'command.key_complete'), key('↑ ↓', 'command.key_choose'), key('Enter', 'command.key_send'), key('Esc', 'command.key_close')));
  refresh();
  return { root, refresh };
};
