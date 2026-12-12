// The insights account's avatar follows the site's seasonal favicon: Boathouse
// Row in December, the Mummers at New Year's, LOVE for Valentine's Day, and the
// City Hall icon between seasons (src/lib/seasonalIcons.js).
//
// The favicon is drawn as a rounded tile; Bluesky crops avatars to a circle.
// So the tile's background is drawn full-bleed and its picture scaled in a
// little, which keeps the whole picture inside the circle.
//
// syncAvatar runs at startup and hourly. It renders the icon in season and
// uploads it only when it differs from the one last set (by a hash of the
// rendered picture), so most runs do nothing and editing a favicon's SVG
// updates the avatar on the next run.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { faviconFile, iconSetAt } from '../../src/lib/seasonalIcons.js';
import { getMeta, setMeta } from '../lib/db.js';
import { ALERTS_ACCOUNT } from './alerts.js';

export const AVATAR_ACCOUNT = ALERTS_ACCOUNT;
export const AVATAR_SIZE = 1000;
// How far the picture is scaled in from the tile's edge.
const AVATAR_SCALE = 0.8;
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../public');

/**
 * Rewrite a 64×64 favicon tile as a full-bleed avatar: the tile's first rect
 * (its background) fills the square without rounded corners, a clip to the
 * rounded tile is widened to the whole square, and the rest is scaled in.
 * @param {string} svg
 */
export function avatarSvg(svg) {
  const open = /<svg\b[^>]*>/.exec(svg);
  const close = svg.lastIndexOf('</svg>');
  if (!open || close < 0) throw new Error('not an SVG');
  let body = svg.slice(open.index + open[0].length, close);
  const defs = /<defs>[\s\S]*?<\/defs>/.exec(body);
  body = body.replace(/<defs>[\s\S]*?<\/defs>/, '');
  const bg = /<rect width="64" height="64"[^>]*\/>/.exec(body);
  if (!bg) throw new Error('no 64×64 background rect');
  body = body.replace(bg[0], '');
  const fill = /fill="([^"]*)"/.exec(bg[0])?.[1] ?? '#000';
  // Clips to the rounded tile would cut the scaled picture at a rounded square.
  const widened = (defs?.[0] ?? '').replace(
    /(<clipPath\b[^>]*>\s*)<rect width="64" height="64"[^>]*\/>/g,
    '$1<rect x="-16" y="-16" width="96" height="96"/>',
  );
  const t = (32 * (1 - AVATAR_SCALE)).toFixed(3);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${AVATAR_SIZE}" height="${AVATAR_SIZE}">` +
    `${widened}<rect width="64" height="64" fill="${fill}"/>` +
    `<g transform="translate(${t} ${t}) scale(${AVATAR_SCALE})">${body}</g></svg>`
  );
}

/**
 * The avatar for a moment: { set, file, png }, where set is the icon set in
 * season (null between seasons).
 */
export async function renderAvatar(ts, { publicDir = PUBLIC_DIR, set = iconSetAt(ts) } = {}) {
  const file = faviconFile(set);
  const svg = await readFile(join(publicDir, file), 'utf8');
  const png = await sharp(Buffer.from(avatarSvg(svg)), { density: 72 })
    .resize(AVATAR_SIZE, AVATAR_SIZE)
    .flatten({ background: '#0d1117' })
    .png()
    .toBuffer();
  return { set, file, png };
}

const metaKey = (client) => `avatar_hash${client.dryRun ? '_dry' : ''}`;

/**
 * Set the insights account's avatar to the icon in season, if it isn't already.
 * `force` sets it even when it matches the one last set; `set` picks an icon
 * set instead of the one in season ('default' for the City Hall icon).
 * @param {{ db: import('better-sqlite3').Database, client: object, now: number,
 *   assetsDir?: string, log?: (m: string) => void, force?: boolean, set?: string,
 *   publicDir?: string }} opts
 */
export async function syncAvatar({
  db,
  client,
  now,
  assetsDir,
  log = () => {},
  force = false,
  set,
  publicDir,
}) {
  if (!client.hasAccount(AVATAR_ACCOUNT)) return { skipped: 'no account' };
  const chosen = set === undefined ? iconSetAt(now) : set === 'default' ? null : set;
  const avatar = await renderAvatar(now, { publicDir, set: chosen });
  const label = avatar.set ?? 'City Hall';
  const hash = createHash('sha256').update(avatar.png).digest('hex').slice(0, 16);
  if (!force && getMeta(db, metaKey(client)) === hash) return { unchanged: label };
  if (client.dryRun) {
    if (assetsDir) {
      const dir = join(assetsDir, new Date(now).toISOString().slice(0, 10));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `avatar-${avatar.set ?? 'default'}.png`), avatar.png);
    }
    log(`[dry run] ${AVATAR_ACCOUNT}: avatar would be the ${label} icon`);
  } else {
    await client.setAvatar(AVATAR_ACCOUNT, avatar.png);
    log(`avatar: ${AVATAR_ACCOUNT} now shows the ${label} icon`);
  }
  setMeta(db, metaKey(client), hash);
  return { set: label };
}
