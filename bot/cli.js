#!/usr/bin/env node
// Operator commands for the bot service (same configuration as main.js):
//
//   node bot/cli.js check          verify credentials: each Bluesky account,
//                                  the map tiles, the GitHub token
//   node bot/cli.js once           one observe + collect tick, then exit
//   node bot/cli.js map <id>       render the alert map for an incident in
//                                  the data directory to the assets folder
//   node bot/cli.js snapshot [min] record and post the bus and Metro system
//                                  snapshots now (default 15 minutes)
//   node bot/cli.js speedmap <account> [route]  post a speed map now (bus, metro, rail),
//                                  of that route if given, else the next in turn
//   node bot/cli.js recap <account> <week|month>  post a recap now
//   node bot/cli.js halloffame <account>    post the Hall of Fame and Wall of Shame thread now
//   node bot/cli.js digest <day|week|month> post the insights account's digest now
//   node bot/cli.js year                    post the insights account's review of last year now
//   node bot/cli.js outlook <briefing|weekend|headsup|schedulechange>
//                                  post one of the insights account's outlook posts now
//   node bot/cli.js slowzones <bus|metro>   post the week's slowest stretches now
//   node bot/cli.js latetrains              post the rail account's most-often-late trains now
//   node bot/cli.js avatar [set|default]    set the insights account's avatar to the
//                                  seasonal icon now (or the one named)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ICON_SEASONS } from '../src/lib/seasonalIcons.js';
import { createBlueskyClient } from './lib/bluesky.js';
import { loadConfig } from './lib/config.js';
import { createRuntime, log } from './lib/runtime.js';
import { checkCarto, staticMapUrl } from './map/basemap.js';
import { renderAlertMap } from './map/lineMap.js';

const config = loadConfig();
const [command, ...args] = process.argv.slice(2);

async function check() {
  let ok = true;
  const say = (good, msg) => {
    if (!good) ok = false;
    log(`${good ? '✓' : '✗'} ${msg}`);
  };
  log(`mode: ${config.live ? 'live' : 'dry run'} · state: ${config.stateDir}`);
  const client = createBlueskyClient({
    service: config.blueskyService,
    accounts: config.accounts,
    sessionDir: config.sessionDir,
  });
  for (const [name, creds] of Object.entries(config.accounts)) {
    if (!creds) {
      say(
        !config.live,
        `Bluesky ${name}: no credentials${config.live ? '' : ' (fine for a dry run)'}`,
      );
      continue;
    }
    try {
      const me = await client.whoami(name);
      say(true, `Bluesky ${name}: logged in as @${me.handle} (${me.did})`);
    } catch (err) {
      say(false, `Bluesky ${name}: ${err.message}`);
    }
  }
  if (config.tilesUrl || config.cartoKey) {
    const res = await checkCarto(config);
    const via = config.tilesUrl ? `relay ${config.tilesUrl}` : 'CARTO key';
    say(res.ok, `CARTO map tiles (${via}): ${res.ok ? `works (${res.detail})` : res.detail}`);
  } else {
    say(true, 'CARTO map tiles: not set (TILES_URL or CARTO_KEY)');
  }
  if (config.mapboxToken) {
    const url = staticMapUrl(
      { lat: 39.9526, lon: -75.1652, zoom: 12, width: 64, height: 64 },
      config.mapboxToken,
    );
    const res = await fetch(url).catch((err) => ({ ok: false, status: err.message }));
    say(res.ok, `Mapbox token: ${res.ok ? 'works' : `HTTP ${res.status}`}`);
  } else {
    say(
      true,
      'Mapbox token: not set (fine with CARTO tiles; otherwise maps use a plain background)',
    );
  }
  if (config.github.token) {
    const res = await fetch(`https://api.github.com/repos/${config.github.repo}`, {
      headers: {
        authorization: `Bearer ${config.github.token}`,
        'user-agent': 'septa-transit-bots',
      },
    }).catch((err) => ({ ok: false, status: err.message }));
    const body = res.ok ? await res.json() : null;
    say(
      res.ok && body?.permissions?.push !== false,
      `GitHub token for ${config.github.repo}: ${res.ok ? 'works' : `HTTP ${res.status}`}`,
    );
  } else {
    say(!config.publish, 'GitHub token: not set (publishing off)');
  }
  process.exit(ok ? 0 : 1);
}

async function once() {
  const { pipeline, publisher, db } = createRuntime(config);
  await publisher.prepare();
  await pipeline.loadShapes();
  log(`observe: ${JSON.stringify(await pipeline.observe())}`);
  const { summary } = await pipeline.collectTick();
  log(JSON.stringify(summary.hook ?? {}, null, 2));
  db.close();
}

async function map(id) {
  const { basemap, db } = createRuntime(config);
  const recent = JSON.parse(await readFile(join(config.dataDir, 'alerts-recent.json'), 'utf8'));
  const incident = recent.incidents.find((i) => i.id === id);
  if (!incident) throw new Error(`no incident ${id} in ${config.dataDir}`);
  const jpg = await renderAlertMap(incident, { basemap });
  if (!jpg) {
    log(`${id}: nothing to map (no named stations on a Metro or Regional Rail line)`);
  } else {
    await mkdir(config.assetsDir, { recursive: true });
    const path = join(config.assetsDir, `map-${id}.jpg`);
    await writeFile(path, jpg);
    log(`wrote ${path}`);
  }
  db.close();
}

async function snapshot(minutes) {
  const { pipeline, db } = createRuntime(config);
  await pipeline.loadShapes();
  if (!(await pipeline.checkVideo())) {
    throw new Error(`timelapses are off (VIDEOS=0, or no ffmpeg at "${config.ffmpegPath}")`);
  }
  const durationMs = minutes * 60_000;
  const started = pipeline.startSnapshots({ durationMs, slot: `manual-${Date.now()}` });
  if (!started.length) throw new Error('no snapshot started');
  log(`recording ${started.join(' and ')} for ${minutes} min…`);
  const until = Date.now() + durationMs + 25_000;
  while (Date.now() < until) {
    const tick = Date.now();
    const r = await pipeline.sampleCaptures();
    log(`sample: ${r.samples} positions`);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, tick + 15_000 - Date.now())));
  }
  for (let r = await pipeline.renderCaptures(); r; r = await pipeline.renderCaptures()) {
    log(`render: ${JSON.stringify(r)}`);
  }
  db.close();
}

async function runOnce(fn) {
  const { pipeline, db } = createRuntime(config);
  await pipeline.loadShapes();
  log(JSON.stringify(await fn(pipeline)));
  db.close();
}

const ACCOUNT_NAMES = ['bus', 'metro', 'rail'];
const ICON_SETS = new Set(ICON_SEASONS.map((s) => s[4]));

if (command === 'check') await check();
else if (command === 'once') await once();
else if (command === 'map' && args[0]) await map(args[0]);
else if (command === 'snapshot') await snapshot(Number(args[0]) || 15);
else if (command === 'speedmap' && ACCOUNT_NAMES.includes(args[0]))
  await runOnce((p) => p.speedMap(args[0], args[1]));
else if (command === 'recap' && ACCOUNT_NAMES.includes(args[0]) && /^(week|month)$/.test(args[1]))
  await runOnce((p) => (args[0] === 'rail' ? p.railRecap(args[1]) : p.recap(args[0], args[1])));
else if (command === 'halloffame' && ACCOUNT_NAMES.includes(args[0]))
  await runOnce((p) => p.hallOfFame(args[0]));
else if (command === 'digest' && /^(day|week|month)$/.test(args[0]))
  await runOnce((p) => p.digest(args[0]));
else if (command === 'year') await runOnce((p) => p.yearInReview());
else if (command === 'outlook' && /^(briefing|weekend|headsup|schedulechange)$/.test(args[0]))
  await runOnce((p) => p.outlook(args[0]));
else if (command === 'slowzones' && /^(bus|metro)$/.test(args[0]))
  await runOnce((p) => p.slowZones(args[0]));
else if (command === 'latetrains') await runOnce((p) => p.lateTrains());
else if (command === 'avatar' && (!args[0] || args[0] === 'default' || ICON_SETS.has(args[0])))
  await runOnce((p) => p.avatar({ force: true, ...(args[0] && { set: args[0] }) }));
else {
  log(
    'usage: node bot/cli.js check | once | map <incident-id> | snapshot [minutes] | ' +
      'speedmap <bus|metro|rail> [route] | recap <bus|metro|rail> <week|month> | ' +
      'halloffame <bus|metro|rail> | digest <day|week|month> | year | ' +
      'outlook <briefing|weekend|headsup|schedulechange> | slowzones <bus|metro> | latetrains | ' +
      `avatar [${[...ICON_SETS, 'default'].join('|')}]`,
  );
  process.exit(2);
}
