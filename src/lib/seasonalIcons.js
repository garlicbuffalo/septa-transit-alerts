// The seasonal icon sets: the Philly-themed favicons the site swaps in on
// their dates (index.html), which the insights account's Bluesky avatar
// follows too (bot/features/avatar.js).
//
// index.html keeps its own inline copy of this table, because the swap has to
// run before first paint; src/test/seasonalIcons.test.js checks the two match.

/** [first month, first day, last month, last day, icon set], inclusive, Philadelphia dates. */
export const ICON_SEASONS = [
  [1, 1, 1, 6, 'mummers'],
  [2, 1, 2, 16, 'love'],
  [3, 19, 3, 31, 'water-ice'],
  [4, 25, 4, 30, 'pretzel'],
  [6, 1, 6, 18, 'pride'],
  [6, 19, 7, 4, 'liberty-bell'],
  [10, 24, 10, 31, 'eastern-state'],
  [12, 1, 12, 30, 'boathouse-row'],
  [12, 31, 12, 31, 'mummers'],
];

const EASTERN = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  month: 'numeric',
  day: 'numeric',
});

/** The icon set in season at a moment (Philadelphia date), or null for the City Hall icons. */
export function iconSetAt(ts) {
  const parts = EASTERN.formatToParts(new Date(ts));
  const part = (type) => Number(parts.find((p) => p.type === type).value);
  const today = part('month') * 100 + part('day');
  const season = ICON_SEASONS.find(
    ([m0, d0, m1, d1]) => m0 * 100 + d0 <= today && today <= m1 * 100 + d1,
  );
  return season ? season[4] : null;
}

/** The favicon source of a set: public/favicon-<set>.svg, or public/favicon.svg for none. */
export const faviconFile = (set) => (set ? `favicon-${set}.svg` : 'favicon.svg');
