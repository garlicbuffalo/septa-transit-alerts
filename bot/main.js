#!/usr/bin/env node
// SEPTA Transit Alerts bot service: the always-on collector and Bluesky
// poster. Runs under systemd on the project's server (see bot/README.md);
// configuration comes from the environment (see bot/lib/config.js and
// bot/deploy/septa-bots.env.example).
import { loadConfig } from './lib/config.js';
import { createRuntime, log } from './lib/runtime.js';
import { createScheduler } from './lib/scheduler.js';

const config = loadConfig();
const { db, publisher, pipeline } = createRuntime(config);

log(
  `septa-bots starting: ${config.live ? 'LIVE posting' : 'dry run (BOT_MODE=live to post)'}, ` +
    `publishing ${config.publish ? `to ${config.github.repo}@${config.github.dataBranch}` : 'off'}, ` +
    `state in ${config.stateDir}`,
);
const prepared = await publisher.prepare();
log(`data: ${prepared.fetched ? 'resumed from the published branch' : 'local only'}`);
const shapes = await pipeline.loadShapes();
log(
  `maps: ${shapes ? 'route shapes loaded' : 'no route shapes; detection posts will be text-only'}`,
);
const video = await pipeline.checkVideo();
log(
  `video: ${video ? 'timelapses on' : config.videos ? `no ffmpeg at "${config.ffmpegPath}"; timelapses off` : 'timelapses off (VIDEOS=0)'}`,
);

const scheduler = createScheduler({ log });
scheduler.every('observe', config.intervals.observeMs, () => pipeline.observe());
scheduler.every('collect', config.intervals.collectMs, () => pipeline.collectTick(), {
  delayMs: 15_000,
});
scheduler.every('sample', 15_000, () => pipeline.sampleCaptures());
scheduler.every('render', 30_000, () => pipeline.renderCaptures(), { delayMs: 20_000 });
scheduler.every(
  'speed-rollup',
  10 * 60_000,
  async () => {
    const r = await pipeline.speedRollup();
    if (r.pairs) log(`speed rollup: ${r.pairs} readings`);
  },
  { delayMs: 45_000 },
);
scheduler.cron('snapshot', '0 8,11,14,17,20 * * *', () => pipeline.startSnapshots());
// Speed maps: every two hours by day, staggered across the accounts.
for (const [account, spec] of [
  ['bus', '35 7-21/2 * * *'],
  ['metro', '50 8-20/2 * * *'],
  ['rail', '20 7-21/2 * * *'],
]) {
  scheduler.cron(`speedmap-${account}`, spec, async () =>
    log(`speedmap ${account}: ${JSON.stringify(await pipeline.speedMap(account))}`),
  );
}
// Recaps: Sunday mornings (the past week) and the 1st (the past month).
for (const [account, week, month] of [
  ['bus', '20 10 * * 0', '30 10 1 * *'],
  ['metro', '25 10 * * 0', '35 10 1 * *'],
]) {
  scheduler.cron(`recap-${account}-week`, week, async () =>
    log(`recap ${account}: ${JSON.stringify(await pipeline.recap(account, 'week'))}`),
  );
  scheduler.cron(`recap-${account}-month`, month, async () =>
    log(`recap ${account}: ${JSON.stringify(await pipeline.recap(account, 'month'))}`),
  );
}
scheduler.cron('rail-recap-week', '40 10 * * 0', async () =>
  log(`rail recap: ${JSON.stringify(await pipeline.railRecap('week'))}`),
);
scheduler.cron('rail-recap-month', '50 10 1 * *', async () =>
  log(`rail recap: ${JSON.stringify(await pipeline.railRecap('month'))}`),
);
// Hall of Fame and Wall of Shame: Sunday at noon, after the recaps, for the
// week just ended. Tried every half hour until 3 pm: a thread already posted is
// skipped, and one that failed after its first post continues with the reply, so
// a restart or an outage at noon doesn't lose the week.
for (const [account, spec] of [
  ['bus', '5,35 12-14 * * 0'],
  ['metro', '10,40 12-14 * * 0'],
  ['rail', '15,45 12-14 * * 0'],
]) {
  scheduler.cron(`halloffame-${account}`, spec, async () =>
    log(`hall of fame ${account}: ${JSON.stringify(await pipeline.hallOfFame(account))}`),
  );
}
// Sundays after the recaps: the week's slowest stretches (bus, metro), and the
// Regional Rail trains late most often over the past four weeks.
for (const [account, spec] of [
  ['bus', '10 11 * * 0'],
  ['metro', '15 11 * * 0'],
]) {
  scheduler.cron(`slowzones-${account}`, spec, async () =>
    log(`slow zones ${account}: ${JSON.stringify(await pipeline.slowZones(account))}`),
  );
}
scheduler.cron('late-trains', '20 11 * * 0', async () =>
  log(`late trains: ${JSON.stringify(await pipeline.lateTrains())}`),
);
scheduler.cron('housekeeping', '7 * * * *', async () => {
  const r = await pipeline.housekeeping();
  log(
    `housekeeping: pruned ${r.observations} observations, ${r.samples} timelapse samples, ${r.assetDays} asset days`,
  );
});
// The insights account's avatar follows the site's seasonal favicon: checked at
// startup and hourly, uploaded only when the season's icon changes.
if (config.seasonalAvatar) {
  const avatar = async () => {
    const r = await pipeline.avatar();
    if (!r.unchanged) log(`avatar: ${JSON.stringify(r)}`);
  };
  scheduler.every('avatar', 60 * 60_000, avatar, { delayMs: 60_000 });
}
scheduler.cron('backup', '17 4 * * *', async () => log(`backup: ${await pipeline.backup()}`));
// The collector rebuilds the shapes with its daily schedule; pick them up.
scheduler.cron('shapes', '40 4 * * *', () => pipeline.loadShapes());
scheduler.start();

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`septa-bots: ${signal}, finishing running jobs…`);
  await scheduler.stop();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
