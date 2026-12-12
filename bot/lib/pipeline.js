// The server's main loop, one job per concern:
//
//   observe      every minute: poll TransitView (buses, trolleys, M1), the
//                GTFS-realtime vehicle feed (the L1's trains), and TrainView
//                (Regional Rail), record every position
//   collect      every 2 minutes: run the collector on the latest positions,
//                post to Bluesky from its beforePublish hook (the insights
//                account's reposts, rough hours, and digests too, and posts
//                when the G1's vintage PCC trolleys come out), link the
//                posts into the data, and publish the data branch
//   sample       every 15 seconds while a timelapse is recording: poll the
//                routes it follows (or the whole feed, for a snapshot)
//   render       every 30 seconds: render a finished timelapse and post it
//   snapshot     5 times a day: start the bus and Metro system snapshots
//   recaps       Sundays and the 1st: bunching hotspots and gaps (bus,
//                metro), the Regional Rail on-time recap
//   hall of fame Sundays: each mode account's best and worst five routes of
//                the week, by a score weighing on-time running, cancellations,
//                speed, and bunching and gaps (Regional Rail: delays)
//   speed maps   every 2 hours by day: one route's speeds per account
//   speed rollup every 10 minutes: fold new positions into the per-day speed
//                tallies; the past week's speeds are published hourly with the
//                data, for the site's route and line pages, and with them the
//                slow zones for its system map and the scorecards (each week
//                scored once, soon after it ends)
//   outlook      from the collect tick: the insights account's morning
//                briefing, Friday's weekend preview, the heads-up before a
//                holiday timetable, and a post when new schedules are coming
//   tunnel       from the collect tick: a post when the L1's trains slow in
//                the tunnel
//   slow zones   Sundays: the week's slowest stretches (bus, metro), and the
//                Regional Rail trains late most often
//   housekeeping hourly: tally the day just ended's on-time running, then
//                prune old observations and dry-run assets
//   backup       nightly: a consistent copy of the database
import { mkdir, readdir, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { collect } from '../../collector/collect.js';
import { loadArchive } from '../../collector/lib/archive.js';
import { decodeVehiclePositions } from '../../collector/lib/gtfsRealtime.js';
import { createSources } from '../../collector/lib/sources.js';
import { subwayLine, trackSubway } from '../../collector/lib/subwayTrains.js';
import { placeTunnelTrolleys, tunnelTrouble } from '../../collector/lib/trolleyTunnel.js';
import { screenVehicles } from '../../collector/lib/vehicleScreen.js';
import { normalizeTransitView } from '../../collector/lib/vehicles.js';
import { linkAlertPosts, postAlerts } from '../features/alerts.js';
import { syncAvatar } from '../features/avatar.js';
import { maybePostCancellationRoundups } from '../features/cancellations.js';
import { postCrossBunching } from '../features/crossBunching.js';
import { linkDetectionPosts, postDetections } from '../features/detections.js';
import { maybePostGhostRollups } from '../features/ghosts.js';
import { postHallOfFame, rollupRouteDays } from '../features/halloffame.js';
import {
  maybePostDigests,
  maybePostRoughHour,
  maybePostYearInReview,
  postDigest,
  postYearInReview,
  repostHighlights,
} from '../features/insights.js';
import { postLateTrains } from '../features/latetrains.js';
import {
  maybePostOutlook,
  postBriefing,
  postHeadsUp,
  postScheduleChange,
  postWeekend,
  readScheduleChanges,
} from '../features/outlook.js';
import { maybePostPcc } from '../features/pcc.js';
import { maybePostRailRollup, postRailRecap, recordTrains } from '../features/rail.js';
import { postRecap } from '../features/recaps.js';
import { maybePublishScorecards } from '../features/scorecards.js';
import { postSlowZones, publishSlowZones } from '../features/slowzones.js';
import { maybePublishSpeeds, rollupSpeeds } from '../features/speedhistory.js';
import { postSpeedMap } from '../features/speedmaps.js';
import {
  renderDueCapture,
  sampleCaptures,
  startDetectionCapture,
  startSnapshots,
  VIDEO_LIMITS,
} from '../features/timelapse.js';
import { maybePostTunnel } from '../features/tunnel.js';
import { renderAlertMap } from '../map/lineMap.js';
import { ffmpegAvailable } from '../video/encode.js';
import { pruneDb } from './db.js';
import { recordObservations } from './observations.js';
import { ensureRouteShapes, shapesFileStamp } from './shapes.js';

const ASSET_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const BACKUPS_KEPT = 7;
// A backup is a whole copy of the database; one isn't started unless the disk
// would still have this much free after it.
const BACKUP_HEADROOM_BYTES = 1024 ** 3;

/** Bytes free to this process on the filesystem holding `dir`. */
async function freeBytes(dir) {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
}

/**
 * @param {{ config: ReturnType<typeof import('./config.js').loadConfig>,
 *   db: import('better-sqlite3').Database, poster: object, basemap: Function,
 *   publisher: ReturnType<typeof import('./publish.js').createPublisher>,
 *   log?: (m: string) => void, now?: () => number, sources?: object, fetchFn?: typeof fetch,
 *   freeSpace?: (dir: string) => Promise<number> }} opts
 */
export function createPipeline({
  config,
  db,
  poster,
  basemap,
  publisher,
  log = console.log,
  now = () => Date.now(),
  sources = createSources({ fixturesDir: config.fixturesDir }),
  fetchFn = fetch,
  freeSpace = freeBytes,
}) {
  const latest = { transitView: null, trainView: null, vehiclePositions: null };
  let shapes = null;
  // The schedule the collector last loaded, for placing the L1's trains between its ticks.
  let schedule = null;
  // The L1's trains are tracked here as well as in the collector (subwayTrains.js), so the
  // minute-by-minute observations and the timelapses follow them too.
  let subwayState = {};
  let subwayAt = 0;
  let subway = null; // { shapes, line }: the L1's line, from the shapes it was built from
  // When the shapes were last read from the cache file, to read them again once the collector
  // has rebuilt it (a day's GTFS update, or a release that changes what the cache holds).
  let shapesStamp = null;
  // The last position kept for each vehicle (see screenVehicles), for observe().
  let screenState = {};
  // The subway-surface trolleys underground (trolleyTunnel.js), shared by observe() and the
  // timelapse samples, and the lines with a SEPTA alert about the tunnel (from the last tick).
  let tunnelState = {};
  let tunnelAt = 0;
  let tunnelTroubleRoutes = new Set();
  // The incidents of the last tick, for the scorecards' cancelled trips.
  let lastIncidents = null;
  // Timelapses need ffmpeg; checkVideo() confirms it's there.
  let videoReady = false;
  const limits = { ...VIDEO_LIMITS, dailyPerAccount: config.videoDailyCap };
  const timelapse = () =>
    videoReady ? (opts) => startDetectionCapture(db, opts, { limits }) : null;

  // Each feature runs on its own: one failing never stops the others (or
  // the data from publishing).
  async function step(name, fn) {
    try {
      return await fn();
    } catch (err) {
      log(`${name}: ${err.stack ?? err.message}`);
      return { error: err.message };
    }
  }

  async function loadShapes() {
    shapes = await ensureRouteShapes({
      cacheDir: config.cacheDir,
      fixturesDir: config.fixturesDir,
      log,
    });
    shapesStamp = await shapesFileStamp(config);
    return shapes;
  }

  async function refreshShapes() {
    const stamp = await shapesFileStamp(config);
    if (stamp != null && stamp !== shapesStamp) await loadShapes();
    return shapes;
  }

  /** The L1's trains in a VehiclePositions feed (raw bytes) at t; [] until there's a schedule. */
  function subwayTrains(buffer, t) {
    if (!schedule || !buffer) return [];
    if (!subway || subway.shapes !== shapes) subway = { shapes, line: subwayLine(shapes) };
    if (!subway.line) return [];
    // The 15-second timelapse polls and the minute's observe can finish out of order.
    subwayAt = Math.max(subwayAt, t);
    const tracked = trackSubway(decodeVehiclePositions(buffer), {
      schedule,
      line: subway.line,
      state: subwayState,
      now: subwayAt,
    });
    subwayState = tracked.state;
    return tracked.trains;
  }

  /** Place the trolleys underground by the schedule; [] in, [] out until there's a schedule. */
  function tunnelTrolleys(vehicles, t) {
    if (!schedule) return vehicles;
    // The 15-second timelapse polls and the minute's observe can finish out of order.
    tunnelAt = Math.max(tunnelAt, t);
    const placed = placeTunnelTrolleys(vehicles, {
      schedule,
      shapes,
      state: tunnelState,
      trouble: tunnelTroubleRoutes,
      now: tunnelAt,
    });
    tunnelState = placed.state;
    return placed.vehicles;
  }

  async function ping(suffix = '') {
    if (!config.healthcheckUrl) return;
    try {
      await fetchFn(`${config.healthcheckUrl}${suffix}`, { signal: AbortSignal.timeout(10000) });
    } catch {}
  }

  return {
    latest,

    /** Load (or build) the route shapes the detection maps draw on. */
    loadShapes,

    /** Read the shapes again if the collector has rebuilt the cache since they were loaded. */
    refreshShapes,

    /** Turn timelapses on if they're enabled and ffmpeg runs. */
    async checkVideo() {
      videoReady = config.videos && (await ffmpegAvailable(config.ffmpegPath));
      return videoReady;
    },

    /** Poll positions for running timelapse captures (every 15 seconds). */
    sampleCaptures() {
      const t = now();
      return sampleCaptures({
        db,
        sources,
        shapes,
        subway: async () => subwayTrains(await sources.vehiclePositions(), t),
        tunnel: (vehicles) => tunnelTrolleys(vehicles, t),
        now: t,
        log,
      });
    },

    /** Render and post the next finished timelapse, if any. */
    renderCaptures() {
      if (!videoReady) return null;
      return renderDueCapture({
        db,
        poster,
        shapes,
        basemap,
        now: now(),
        ffmpeg: config.ffmpegPath,
        limits,
        log,
      });
    },

    /** Start the bus and Metro system snapshots. */
    startSnapshots(opts = {}) {
      if (!videoReady) return [];
      return startSnapshots(db, { now: now(), hasAccount: poster.client.hasAccount, ...opts });
    },

    /** Post the bus or metro account's weekly or monthly recap. */
    recap(account, period) {
      return postRecap({ db, poster, basemap, account, period, now: now(), log });
    },

    /** Post an account's weekly Hall of Fame and Wall of Shame thread. */
    async hallOfFame(account) {
      // The week's cancelled trips are in the collector's incidents.
      const { incidents } =
        account === 'rail' ? { incidents: new Map() } : await loadArchive(config.dataDir);
      return postHallOfFame({ db, poster, account, incidents, now: now(), log });
    },

    /** Map and post a route's past-hour speeds for an account (`only`: that route, else the next in turn). */
    speedMap(account, only = null) {
      return postSpeedMap({ db, poster, shapes, basemap, account, now: now(), only, log });
    },

    /** Fold the positions since the last run into the per-day speed tallies. */
    speedRollup() {
      return rollupSpeeds(db, { shapes, now: now() });
    },

    /** Post the weekly or monthly Regional Rail recap. */
    railRecap(period) {
      return postRailRecap({ db, poster, now: now(), period, log });
    },

    /** Post the insights account's daily, weekly, or monthly digest from the data directory. */
    async digest(period) {
      const { incidents, outages, dataStartTs } = await loadArchive(config.dataDir);
      return postDigest({ period, incidents, outages, db, poster, now: now(), dataStartTs, log });
    },

    /** Post the insights account's review of the year before this one. */
    async yearInReview() {
      const { incidents, dataStartTs } = await loadArchive(config.dataDir);
      return postYearInReview({ incidents, db, poster, now: now(), dataStartTs, log });
    },

    /** Post one of the insights account's outlook posts now, from the data directory. */
    async outlook(kind) {
      const { incidents, outages } = await loadArchive(config.dataDir);
      const scheduleChanges = await readScheduleChanges(config.dataDir);
      const opts = { incidents, outages, scheduleChanges, poster, now: now() };
      if (kind === 'briefing') return postBriefing(opts);
      if (kind === 'weekend') return postWeekend(opts);
      if (kind === 'headsup') return postHeadsUp(opts);
      if (kind === 'schedulechange') return postScheduleChange(opts);
      throw new Error(`no outlook post called ${kind}`);
    },

    /** Post the bus or metro account's slowest stretches of the week just ended. */
    slowZones(account) {
      return postSlowZones({ db, poster, shapes, basemap, account, now: now(), log });
    },

    /** Post the rail account's most-often-late trains of the past four weeks. */
    lateTrains() {
      return postLateTrains({ db, poster, now: now(), log });
    },

    /** Set the insights account's avatar to the seasonal icon, if it isn't already. */
    avatar(opts = {}) {
      const { client } = poster;
      return syncAvatar({ db, client, now: now(), assetsDir: config.assetsDir, log, ...opts });
    },

    async observe() {
      const t = now();
      const [tv, rr, vp] = await Promise.allSettled([
        sources.transitView(),
        sources.trainView(),
        sources.vehiclePositions(),
      ]);
      let vehicles = [];
      if (tv.status === 'fulfilled') {
        latest.transitView = { ts: t, payload: tv.value };
        // Positions that can't be right stay out of the observations, so they can't skew the
        // speed maps or the timelapses, and neither can a trolley's repeated last fix from inside
        // the tunnel (it would read as a stop at the portal).
        const screened = screenVehicles(normalizeTransitView(tv.value, t).vehicles, {
          shapes,
          prev: screenState,
          now: t,
        });
        screenState = screened.state;
        // A trolley underground is placed by the schedule (`estimated`); one whose position
        // isn't known (`frozen`) isn't recorded.
        vehicles = tunnelTrolleys(screened.vehicles, t).filter((v) => !v.frozen);
      } else {
        log(`observe: TransitView failed: ${tv.reason?.message ?? tv.reason}`);
      }
      if (vp.status === 'fulfilled') {
        latest.vehiclePositions = { ts: t, payload: vp.value };
        try {
          // A train overdue out of the tunnel (`frozen`) is somewhere unknown: not recorded.
          vehicles.push(...subwayTrains(vp.value, t).filter((v) => !v.frozen));
        } catch (err) {
          log(`observe: L1 trains failed: ${err.message}`);
        }
      } else {
        log(`observe: vehicle feed failed: ${vp.reason?.message ?? vp.reason}`);
      }
      let trains = [];
      if (rr.status === 'fulfilled' && Array.isArray(rr.value)) {
        latest.trainView = { ts: t, payload: rr.value };
        trains = rr.value;
      } else if (rr.status === 'rejected') {
        log(`observe: TrainView failed: ${rr.reason?.message ?? rr.reason}`);
      }
      const rows = recordObservations(db, t, { vehicles, trains });
      recordTrains(db, t, trains);
      return { vehicles: vehicles.length, trains: trains.length, rows };
    },

    async collectTick() {
      await step('shapes', refreshShapes);
      const t = now();
      const maxAge = config.intervals.observeMs * 1.5;
      const fresh = (x) => (x && t - x.ts <= maxAge ? x.payload : null);
      const { ok, summary } = await collect({
        dataDir: config.dataDir,
        cacheDir: config.cacheDir,
        fixturesDir: config.fixturesDir,
        now: t,
        log: () => {},
        warn: log,
        sources: {
          transitView: async () => fresh(latest.transitView) ?? sources.transitView(),
          trainView: async () => fresh(latest.trainView) ?? sources.trainView(),
          vehiclePositions: async () =>
            fresh(latest.vehiclePositions) ?? sources.vehiclePositions(),
        },
        beforePublish: async ({
          incidents,
          outages,
          state,
          schedule: tickSchedule,
          now: tickNow,
          vehicles: vehicleList,
          pcc: pccStatus,
          summary: { dataStartTs },
        }) => {
          if (tickSchedule) schedule = tickSchedule;
          lastIncidents = incidents;
          tunnelTroubleRoutes = tunnelTrouble(incidents);
          // After a restart, pick up where the collector's tracking of the L1 is (the cars in
          // the tunnel, how long trains are taking through it).
          if (!subwayState.cars && state?.subway) subwayState = state.subway;
          // The positions the detectors used, screened the same way, so a post's map shows the
          // vehicles where the detection saw them.
          const vehicles = new Map();
          for (const v of vehicleList) {
            vehicles.set(String(v.label), v);
            vehicles.set(String(v.id), v);
          }
          const alerts = await step('alerts', () =>
            postAlerts({
              incidents,
              poster,
              now: tickNow,
              maxAgeMs: config.postMaxAgeMs,
              renderMap: (inc) => renderAlertMap(inc, { basemap }),
              log,
            }),
          );
          const detections = await step('detections', () =>
            postDetections({
              incidents,
              poster,
              db,
              vehicles,
              shapes,
              basemap,
              timelapse: timelapse(),
              now: tickNow,
              maxAgeMs: config.postMaxAgeMs,
              log,
            }),
          );
          const ghosts = await step('ghosts', () =>
            maybePostGhostRollups({ incidents, poster, db, now: tickNow, log }),
          );
          const rail = await step('rail', () =>
            maybePostRailRollup({ incidents, poster, db, now: tickNow, log }),
          );
          const cancellations = await step('cancellations', () =>
            maybePostCancellationRoundups({ incidents, poster, db, now: tickNow, log }),
          );
          const pcc = config.pccPosts
            ? await step('pcc', () =>
                maybePostPcc({
                  poster,
                  pcc: pccStatus,
                  vehicles: vehicleList,
                  shapes,
                  basemap,
                  now: tickNow,
                  log,
                }),
              )
            : null;
          const crossRoute = await step('cross-bunching', () =>
            postCrossBunching({
              vehicles: vehicleList,
              schedule: tickSchedule,
              db,
              poster,
              shapes,
              basemap,
              timelapse: timelapse(),
              now: tickNow,
              log,
            }),
          );
          const reposts = await step('reposts', () =>
            repostHighlights({ db, poster, now: tickNow, log }),
          );
          const roughHour = await step('rough-hour', () =>
            maybePostRoughHour({ incidents, db, poster, now: tickNow, dataStartTs, log }),
          );
          const digests = await step('digests', () =>
            maybePostDigests({ incidents, outages, db, poster, now: tickNow, dataStartTs, log }),
          );
          const yearInReview = await step('year-in-review', () =>
            maybePostYearInReview({ incidents, db, poster, now: tickNow, dataStartTs, log }),
          );
          const outlook = await step('outlook', () =>
            maybePostOutlook({
              incidents,
              outages,
              dataDir: config.dataDir,
              db,
              poster,
              now: tickNow,
            }),
          );
          const tunnel = await step('tunnel', () =>
            maybePostTunnel({
              stretch: state?.subway?.stretch ?? null,
              db,
              poster,
              now: tickNow,
              log,
            }),
          );
          const linked = linkAlertPosts(incidents, poster) + linkDetectionPosts(incidents, poster);
          return {
            alerts,
            detections,
            ghosts,
            rail,
            cancellations,
            pcc,
            crossRoute,
            reposts,
            roughHour,
            digests,
            yearInReview,
            outlook,
            tunnel,
            linked,
          };
        },
      });
      let published = null;
      if (ok) {
        // The week's speeds ride along with the data (hourly, and with the
        // bot's other files, never on their own).
        const speeds = await step('speed-files', () =>
          maybePublishSpeeds(db, { dataDir: config.dataDir, shapes, now: t }),
        );
        // The slow zones are read off the same tallies, so they go out with them.
        if (speeds?.routes != null) {
          await step('slow-zones', () =>
            publishSlowZones(db, { dataDir: config.dataDir, shapes, now: t }),
          );
        }
        await step('scorecards', () =>
          maybePublishScorecards(db, { dataDir: config.dataDir, incidents: lastIncidents, now: t }),
        );
        try {
          published = await publisher.publish(summary);
        } catch (err) {
          log(`publish failed: ${err.message}`);
          published = { error: err.message };
        }
      }
      const errors = Object.entries(summary.sources)
        .filter(([, s]) => s.error)
        .map(([name, s]) => `${name}: ${s.error}`);
      log(
        `collect: ${summary.active} active, ${summary.changed} changed` +
          (summary.hook?.alerts
            ? `, alerts posted ${summary.hook.alerts.posted ?? 0} cleared ${summary.hook.alerts.cleared ?? 0}`
            : '') +
          (summary.hook?.detections?.posted
            ? `, detections posted ${summary.hook.detections.posted}`
            : '') +
          (summary.hook?.ghosts?.posts
            ? `, ghost rollup ${summary.hook.ghosts.routes} routes`
            : '') +
          (summary.hook?.rail?.posts ? `, rail roundup ${summary.hook.rail.trains} trains` : '') +
          (summary.hook?.cancellations?.posts
            ? `, cancelled-trip roundup ${summary.hook.cancellations.routes} routes`
            : '') +
          (summary.hook?.pcc?.posted ? `, PCC post (${summary.hook.pcc.posted} cars)` : '') +
          (summary.hook?.crossRoute?.posted ? ', cross-route cluster posted' : '') +
          (summary.hook?.reposts?.reposted ? `, reposted ${summary.hook.reposts.reposted}` : '') +
          (summary.hook?.roughHour?.posted ? ', rough hour posted' : '') +
          Object.entries(summary.hook?.digests ?? {})
            .filter(([, r]) => r?.posted)
            .map(([period]) => `, ${period} digest posted`)
            .join('') +
          Object.entries(summary.hook?.outlook ?? {})
            .filter(([, r]) => r?.posted)
            .map(([kind]) => `, ${kind} posted`)
            .join('') +
          (summary.hook?.yearInReview?.posted ? ', year in review posted' : '') +
          (summary.hook?.tunnel?.posted ? ', tunnel slowdown posted' : '') +
          (published?.pushed ? ', pushed' : '') +
          (published?.deployed ? ', deploy triggered' : '') +
          (errors.length ? ` — ${errors.join('; ')}` : ''),
      );
      await ping(ok ? '' : '/fail');
      return { ok, summary, published };
    },

    async housekeeping() {
      // Before the observations behind them are pruned.
      const tallied = await step('route-days', () => rollupRouteDays(db, now()));
      const pruned = pruneDb(db, now(), config);
      let assets = 0;
      try {
        for (const day of await readdir(config.assetsDir)) {
          const dir = join(config.assetsDir, day);
          if (now() - (await stat(dir)).mtimeMs > ASSET_MAX_AGE_MS) {
            await rm(dir, { recursive: true, force: true });
            assets++;
          }
        }
      } catch {}
      return { ...pruned, assetDays: assets, routeDays: tallied.days ?? 0 };
    },

    async backup() {
      const stamp = new Date(now()).toISOString().slice(0, 10);
      const name = `bots-${stamp}.sqlite`;
      const path = join(config.backupDir, name);
      await mkdir(config.backupDir, { recursive: true });
      // The oldest copies go first, to make room for the new one.
      const files = (await readdir(config.backupDir))
        .filter((f) => f.endsWith('.sqlite') && f !== name)
        .sort();
      for (const old of files.slice(0, Math.max(0, files.length - (BACKUPS_KEPT - 1)))) {
        await rm(join(config.backupDir, old), { force: true });
      }
      // As big as the database, the WAL's pages included.
      const size =
        db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true });
      const free = await freeSpace(config.backupDir);
      if (free < size + BACKUP_HEADROOM_BYTES) {
        const mb = (n) => `${Math.round(n / 1024 ** 2)} MB`;
        return `skipped: ${mb(free)} free, and a copy needs ${mb(size)} with ${mb(BACKUP_HEADROOM_BYTES)} to spare`;
      }
      try {
        await db.backup(path);
      } catch (err) {
        await rm(path, { force: true });
        throw err;
      }
      return path;
    },
  };
}
