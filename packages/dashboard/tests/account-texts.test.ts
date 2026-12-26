import { expect, it } from 'bun:test';

import en from '../src/i18n/locales/en/account.json';
import es from '../src/i18n/locales/es/account.json';

interface Texts {
  [key: string]: string | Texts;
}

const keys = (texts: Texts, prefix = ''): string[] =>
  Object.entries(texts).flatMap(([key, value]) =>
    value instanceof Object ? keys(value, `${prefix}${key}.`) : [`${prefix}${key}`],
  );

it('has every account text in both languages', () => {
  expect(keys(es)).toEqual(keys(en));
});
