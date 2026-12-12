import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { AVATAR_SIZE, avatarSvg, renderAvatar, syncAvatar } from '../features/avatar.js';
import { createBlueskyClient } from '../lib/bluesky.js';
import { openDb } from '../lib/db.js';

const DEC = Date.parse('2026-12-12T12:00:00Z'); // Boathouse Row
const NOV = Date.parse('2026-11-15T12:00:00Z'); // between seasons
const NEW_YEAR = Date.parse('2027-01-01T03:00:00Z'); // still Dec 31 in Philadelphia: Mummers

function liveClient() {
  const set = [];
  return {
    dryRun: false,
    set,
    hasAccount: (a) => a === 'alerts',
    async setAvatar(account, png) {
      set.push({ account, png });
    },
  };
}

describe('seasonal avatar', () => {
  it('draws the tile full-bleed and scales the picture in', () => {
    const svg = avatarSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><clipPath id="tile"><rect width="64" height="64" rx="14"/></clipPath></defs>' +
        '<rect width="64" height="64" rx="14" fill="url(#bg)"/><circle cx="32" cy="32" r="10"/></svg>',
    );
    expect(svg).toContain('<rect width="64" height="64" fill="url(#bg)"/>');
    expect(svg).not.toContain('rx="14"');
    expect(svg).toMatch(/<g transform="translate\([\d.]+ [\d.]+\) scale\([\d.]+\)"><circle/);
  });

  it.each([
    [DEC, 'boathouse-row', 'favicon-boathouse-row.svg'],
    [NEW_YEAR, 'mummers', 'favicon-mummers.svg'],
    [NOV, null, 'favicon.svg'],
  ])('renders the icon in season at %s', async (ts, set, file) => {
    const avatar = await renderAvatar(ts);
    expect(avatar.set).toBe(set);
    expect(avatar.file).toBe(file);
    const meta = await sharp(avatar.png).metadata();
    expect([meta.width, meta.height, meta.format]).toEqual([AVATAR_SIZE, AVATAR_SIZE, 'png']);
    expect(avatar.png.length).toBeLessThan(1_000_000);
  });

  it('uploads once a season and again when the season changes', async () => {
    const db = openDb(':memory:');
    const client = liveClient();
    expect(await syncAvatar({ db, client, now: DEC })).toEqual({ set: 'boathouse-row' });
    expect(await syncAvatar({ db, client, now: DEC + 3_600_000 })).toEqual({
      unchanged: 'boathouse-row',
    });
    expect(client.set).toHaveLength(1);
    expect(client.set[0].account).toBe('alerts');
    expect(await syncAvatar({ db, client, now: NEW_YEAR })).toEqual({ set: 'mummers' });
    expect(client.set).toHaveLength(2);
  });

  it('sets a named icon, or the same one again, when forced', async () => {
    const db = openDb(':memory:');
    const client = liveClient();
    await syncAvatar({ db, client, now: DEC });
    expect(await syncAvatar({ db, client, now: DEC, force: true, set: 'default' })).toEqual({
      set: 'City Hall',
    });
    expect(await syncAvatar({ db, client, now: DEC, force: true })).toEqual({
      set: 'boathouse-row',
    });
    expect(client.set).toHaveLength(3);
  });

  it('writes the picture to the assets folder in a dry run', async () => {
    const db = openDb(':memory:');
    const assetsDir = mkdtempSync(join(tmpdir(), 'avatar-'));
    const client = { dryRun: true, hasAccount: () => true };
    expect(await syncAvatar({ db, client, now: DEC, assetsDir })).toEqual({
      set: 'boathouse-row',
    });
    expect(readdirSync(join(assetsDir, '2026-12-12'))).toEqual(['avatar-boathouse-row.png']);
  });

  it('does nothing without the insights account', async () => {
    const db = openDb(':memory:');
    const client = { ...liveClient(), hasAccount: () => false };
    expect(await syncAvatar({ db, client, now: DEC })).toEqual({ skipped: 'no account' });
  });

  it('keeps the profile and swaps only the avatar on Bluesky', async () => {
    let profile = { displayName: 'SEPTA Insights', description: 'bio', banner: { ref: 'b' } };
    const agent = {
      session: null,
      async login() {
        agent.session = { did: 'did:plc:a', handle: 'a', accessJwt: 'j', refreshJwt: 'r' };
      },
      async uploadBlob(_data, { encoding }) {
        return { data: { blob: { ref: 'new', mimeType: encoding } } };
      },
      async upsertProfile(fn) {
        profile = await fn(profile);
      },
    };
    const client = createBlueskyClient({
      service: 'https://example.invalid',
      accounts: { alerts: { identifier: 'a', password: 'pw' } },
      sessionDir: mkdtempSync(join(tmpdir(), 'bsky-')),
      agentFactory: () => agent,
    });
    await client.setAvatar('alerts', Buffer.from('png'));
    expect(profile).toEqual({
      displayName: 'SEPTA Insights',
      description: 'bio',
      banner: { ref: 'b' },
      avatar: { ref: 'new', mimeType: 'image/png' },
    });
  });
});
