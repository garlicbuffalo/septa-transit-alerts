import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { faviconFile, ICON_SEASONS, iconSetAt } from '../lib/seasonalIcons.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const shell = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');

// The inline <script> in index.html that swaps in the seasonal icons.
const swapScript = [...shell.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1])
  .find((src) => src.includes('SEASONS'));

const ICON_LINKS = `
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png" />
  <link rel="icon" type="image/png" sizes="16x16" href="/favicon-16.png" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
`;

const TOWER = ['/favicon-32.png', '/favicon-16.png', '/favicon.svg', '/apple-touch-icon.png'];
const iconSet = (set) => [
  `/favicon-${set}-32.png`,
  `/favicon-${set}-16.png`,
  `/favicon-${set}.svg`,
  `/apple-touch-icon-${set}.png`,
];

const SETS = [
  'love',
  'mummers',
  'water-ice',
  'pretzel',
  'pride',
  'liberty-bell',
  'eastern-state',
  'boathouse-row',
];

function iconsAt(isoInstant) {
  vi.setSystemTime(new Date(isoInstant));
  document.head.innerHTML = ICON_LINKS;
  new Function(swapScript)();
  return [...document.head.querySelectorAll('link')].map((l) => l.getAttribute('href'));
}

describe('seasonal icons', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    document.head.innerHTML = '';
  });

  it('finds the swap script in index.html', () => {
    expect(swapScript).toBeTruthy();
  });

  it.each([
    ['mummers', '2027-12-31T12:00:00-05:00'],
    ['mummers', '2027-01-01T00:30:00-05:00'],
    ['mummers', '2027-01-06T23:30:00-05:00'],
    ['love', '2027-02-01T12:00:00-05:00'],
    ['love', '2027-02-16T23:30:00-05:00'],
    ['water-ice', '2027-03-19T00:30:00-04:00'],
    ['water-ice', '2027-03-31T23:30:00-04:00'],
    ['pretzel', '2027-04-25T00:30:00-04:00'],
    ['pretzel', '2027-04-30T23:30:00-04:00'],
    ['pride', '2027-06-01T00:30:00-04:00'],
    ['pride', '2027-06-18T23:30:00-04:00'],
    ['liberty-bell', '2027-06-19T12:00:00-04:00'],
    ['liberty-bell', '2027-07-04T21:00:00-04:00'],
    ['eastern-state', '2027-10-24T12:00:00-04:00'],
    ['eastern-state', '2027-10-31T23:30:00-04:00'],
    ['boathouse-row', '2027-12-01T12:00:00-05:00'],
    ['boathouse-row', '2027-12-30T23:30:00-05:00'],
  ])('shows the %s set at %s', (set, instant) => {
    expect(iconsAt(instant)).toEqual(iconSet(set));
  });

  it.each([
    '2027-01-07T00:30:00-05:00',
    '2027-01-31T23:30:00-05:00',
    '2027-02-17T00:30:00-05:00',
    '2027-03-18T23:30:00-04:00',
    '2027-04-01T00:30:00-04:00',
    '2027-04-24T23:30:00-04:00',
    '2027-05-01T00:30:00-04:00',
    '2027-05-31T23:30:00-04:00',
    '2027-07-05T00:30:00-04:00',
    '2027-10-23T23:30:00-04:00',
    '2027-11-01T00:30:00-04:00',
    '2027-11-30T23:30:00-05:00',
  ])('keeps the City Hall icons at %s', (instant) => {
    expect(iconsAt(instant)).toEqual(TOWER);
  });

  it('uses Philadelphia time, not UTC', () => {
    // 03:00 UTC on Feb 17 is still 10pm Feb 16 in Philadelphia.
    expect(iconsAt('2027-02-17T03:00:00Z')).toEqual(iconSet('love'));
    // 02:00 UTC on Feb 1 is still Jan 31 in Philadelphia.
    expect(iconsAt('2027-02-01T02:00:00Z')).toEqual(TOWER);
    // 03:00 UTC on Jan 1 is still New Year's Eve in Philadelphia.
    expect(iconsAt('2028-01-01T03:00:00Z')).toEqual(iconSet('mummers'));
  });

  it.each(SETS)('ships every asset of the %s set', (set) => {
    for (const href of iconSet(set)) {
      expect(() => readFileSync(resolve(__dirname, '../../public', href.slice(1)))).not.toThrow();
    }
  });

  it('names only sets that ship', () => {
    const named = [...swapScript.matchAll(/\[\d+, \d+, \d+, \d+, '([\w-]+)'\]/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    expect(new Set(named)).toEqual(new Set(SETS));
  });
});

describe('the shared season table', () => {
  it('matches the copy inlined in index.html', () => {
    const inline = swapScript.match(/const SEASONS = (\[[\s\S]*?\]);/)[1];
    expect(new Function(`return ${inline}`)()).toEqual(ICON_SEASONS);
  });

  it('picks the set in season by Philadelphia date', () => {
    expect(iconSetAt(Date.parse('2026-12-12T00:14:00Z'))).toBe('boathouse-row');
    expect(iconSetAt(Date.parse('2027-01-01T03:00:00Z'))).toBe('mummers');
    expect(iconSetAt(Date.parse('2027-02-17T03:00:00Z'))).toBe('love');
    expect(iconSetAt(Date.parse('2027-11-15T12:00:00Z'))).toBeNull();
  });

  it('names the favicon of each set', () => {
    expect(faviconFile('love')).toBe('favicon-love.svg');
    expect(faviconFile(null)).toBe('favicon.svg');
  });
});
