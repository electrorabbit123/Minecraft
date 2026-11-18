/**
 * Localization. Every player-visible string goes through `t(key, params)`.
 *
 * Message format:
 *   "Hello {name}"                                   parameter substitution
 *   "{count, plural, one {# chunk} other {# chunks}}" plural selection via Intl.PluralRules
 *
 * A missing key renders as the key itself (so it is visible, never blank) and is recorded so the
 * tooling can report it.
 */
import en from '../../data/lang/en.json' with { type: 'json' };

export type Messages = Record<string, string>;
export type Params = Record<string, string | number>;

const catalogs: Record<string, Messages> = { en: en as Messages };
let active: Messages = catalogs.en!;
let rules = new Intl.PluralRules('en');
let locale = 'en';
const missing = new Set<string>();

export const availableLanguages = (): string[] => Object.keys(catalogs);

export const setLanguage = (language: string): void => {
  locale = catalogs[language] ? language : 'en';
  active = catalogs[locale]!;
  rules = new Intl.PluralRules(locale);
};

export const hasMessage = (key: string): boolean => key in active || key in catalogs.en!;
export const missingKeys = (): string[] => [...missing].sort();

const PLURAL = /\{(\w+),\s*plural,\s*((?:=?\w+\s*\{[^{}]*\}\s*)+)\}/g;
const BRANCH = /(=?\w+)\s*\{([^{}]*)\}/g;

export const formatMessage = (template: string, params: Params = {}, pluralRules: Intl.PluralRules = rules): string => {
  const withPlurals = template.replace(PLURAL, (_m, name: string, branches: string) => {
    const value = Number(params[name] ?? 0);
    const options: Record<string, string> = {};
    for (const b of branches.matchAll(BRANCH)) options[b[1]!] = b[2]!;
    const chosen = options[`=${value}`] ?? options[pluralRules.select(value)] ?? options.other ?? '';
    return chosen.replace(/#/g, String(value));
  });
  return withPlurals.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
};

export const t = (key: string, params?: Params): string => {
  const template = active[key] ?? catalogs.en![key];
  if (template === undefined) {
    missing.add(key);
    return key;
  }
  return formatMessage(template, params);
};
