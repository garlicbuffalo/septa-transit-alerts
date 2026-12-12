# SEPTA Transit Alerts bots

The always-on half of the project. It runs on a small server and:

- **Collects.** It polls SEPTA's vehicle positions every minute (TransitView, and the GTFS-realtime vehicle feed for the L1's trains) and runs the collector (`../collector/`) every two minutes, a 5× tighter loop than the GitHub Actions schedule.
- **Posts to Bluesky.** It uses four accounts, one per stream:

  | Account | Posts |
  |---|---|
  | `alerts` (titled "insights") | SEPTA's significant alerts, with a map when the alert names a stretch of line, and a threaded ✅ reply when SEPTA clears them; a morning briefing; a Friday weekend preview; a heads-up before a holiday timetable; a post when new schedules are coming; a daily, a weekly, and a monthly system digest, and a year in review; rough-hour callouts; reposts of the other accounts' standout posts |
  | `metro` | SEPTA Metro gaps, bunching, stuck vehicles, and silent routes, each with a map; an hourly roundup of routes with vehicles missing from the tracker; cancelled-trip roundups; timelapse videos; speed maps; weekly and monthly bunching and gap recaps; a weekly Hall of Fame and Wall of Shame; the week's slowest stretches; a post when the L1's trains slow in the tunnel; PCC trolley posts when SEPTA's vintage cars run on the G1 |
  | `bus` | The same for buses (but for the tunnel and the PCCs), plus clusters of several routes' buses stopped together |
  | `rail` | An hourly roundup of Regional Rail cancellations and 15+ min delays; speed maps; weekly and monthly on-time recaps with a chart by line; a weekly Hall of Fame and Wall of Shame; the trains late most often over four weeks |

- **Publishes the site's data.** It pushes the `data` branch and triggers deploys, and links every incident to its Bluesky post. Hourly it adds the files only it can make: the week's speeds, the slow zones for the system map, and the scorecards and train-by-train record for the site's scorecards page. While the server publishes, the [collect workflow](../.github/workflows/collect.yml) stands down. If the server goes quiet for 20 minutes, the workflow's next scheduled run takes over again by itself (GitHub's cron can be slow to fire; *Actions → Collect SEPTA data → Run workflow* takes over at once).

Everything defaults to **dry run**. The service collects and renders every post (text, alt text, map) into `/var/lib/septa-bots/assets`, but posts and publishes nothing until you say so.

## Set up a server

You need:

- an Ubuntu 22.04 or 24.04 server (1 vCPU and 2 GB of RAM is plenty, e.g. Hetzner CX22 or a DigitalOcean $6 droplet);
- the four Bluesky accounts, each with an app password and a verified email address (Bluesky only takes videos from verified accounts);
- a CARTO API key for the maps (free), or the address of the [septa-tracker](https://github.com/garlicbuffalo/septa-tracker) relay's `/api/tiles` — see [Maps](#maps). A Mapbox public token still works as a fallback;
- a fine-grained GitHub token for this repository with **Contents: read and write** and **Actions: read and write**.

1. **Install.** SSH in and run:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/garlicbuffalo/septa-transit-alerts/main/bot/deploy/setup.sh | sudo bash
   ```

   This installs Node.js, ffmpeg (for the timelapses), SQLite and fonts, and clones the repo to `/opt/septa-transit-alerts`. It creates the `septa-bots` user and the systemd service, then starts the service in dry-run mode.

2. **Configure.** Fill in the credentials:

   ```sh
   sudo nano /etc/septa-bots.env
   ```

   Every setting is explained in [`septa-bots.env.example`](deploy/septa-bots.env.example).

3. **Check.** `sudo septa-bots check` logs in to each Bluesky account and tests the map tiles (it fetches one) and the GitHub token.

4. **Apply and watch.**

   ```sh
   sudo systemctl restart septa-bots
   sudo septa-bots logs
   ```

   Each collector tick logs one line, e.g. `collect: 48 active, 0 changed`.

5. **Review dry-run posts.** Would-be posts collect in `/var/lib/septa-bots/assets/<date>/`: a `.json` with the text, plus the image or video. Alerts that were already up when posting started are never posted, so expect only new ones. `sudo septa-bots snapshot 3` records a 3-minute system timelapse right away, to check videos render.

6. **Go live.** Set `BOT_MODE=live` and `PUBLISH=1` in `/etc/septa-bots.env`, then restart.

## Maps

The maps in the posts are the CARTO dark map the site uses. CARTO wants an API key, and the bots can get tiles one of two ways:

- **`CARTO_KEY`**: a CARTO key, to fetch from CARTO directly. It can be the same key as the site's `CARTO_KEY` repository variable, or a key of its own for this server (get one free at [carto.com/basemaps/apikey](https://carto.com/basemaps/apikey/); one limited to the server's IP never has to leave it). A key limited to a domain is sent the Referer a browser on that domain would send: the site's `SITE_URL`, or `CARTO_REFERER` if you set it.
- **`TILES_URL`**: instead of a key, the septa-tracker's tile relay, `https://<the tracker's domain>/api/tiles`, which holds a key as a Cloudflare secret.

Each map's tiles are fetched (@2x), stitched to the map's own projection with sharp, and cropped to the image; a credit is drawn in the corner. If CARTO can't be reached and `MAPBOX_TOKEN` is set, that map comes from Mapbox instead; a map that can't get a basemap at all is posted without its image, as before. With none of the three settings, maps render on a plain background. `sudo septa-bots check` fetches one tile, and the service logs which source it's using when it starts. CARTO answers a key it doesn't accept with an ordinary image stamped "API KEY REQUIRED", which `check` can't tell from a good tile: look at a map (`sudo septa-bots map alert-136615`) after setting a key.

**The tint back to Dark Matter.** On 2026-10-14 CARTO restyled its dark map in blue-grey: lavender roads, grey buildings lighter than the land. The bots tint it back to the classic Dark Matter look (`retintBase` and `overlayLabels` in `map/basemap.js`). To do that they fetch each tile twice, from CARTO or through the relay: the map without labels (`dark_nolabels`) and the labels alone (`dark_only_labels`). Each is re-coloured, then the labels are laid over the map. The relay serves those two layers from the septa-tracker version that added them. Deploy that first, or maps through `TILES_URL` fail (and fall back to Mapbox, or are posted without an image) until it is.

The tint is made for the colours CARTO used in October 2026, so every map checks its tiles first. Today 63–90% of a map tile's pixels are one of the style's flat colours, and every label halo is a dark neutral grey (#1c–#44). If CARTO restyles again, those shares drop. Below 40% (map) or 50% (labels), that layer is drawn as CARTO draws it. The log then says `basemap: CARTO's style has changed (…)` once, and again when the tint is back. `sudo septa-bots check` says which it is. To turn the tint off by hand, set `CARTO_RETINT=off`: the bots then take `dark_all` as it comes, one request a tile. CARTO's published list of raster styles names `dark_nolabels` but not `dark_only_labels`, so the labels layer could go without notice: if it can't be had, maps are drawn without street and place names, the log says so once, and the layer is tried again an hour later.

## Operating it

| | |
|---|---|
| Follow the log | `sudo septa-bots logs` |
| Service status | `sudo septa-bots status` |
| Update to the latest `main` | `sudo septa-bots update` |
| One manual tick | `sudo septa-bots once` |
| Re-render an alert's map | `sudo septa-bots map alert-136615` |
| Record and post the system timelapses now | `sudo septa-bots snapshot` (15 minutes; `snapshot 3` for 3) |
| Post a speed map now | `sudo septa-bots speedmap bus` (or `metro`, `rail`); add a route to map that one, e.g. `speedmap metro m1` (nothing is posted if it has too little data in the past hour) |
| Post a recap now | `sudo septa-bots recap rail week` (`bus`, `metro`, `rail`; `week` or `month`: the last full Sunday–Saturday week or calendar month, whatever day it's run) |
| Post a Hall of Fame thread now | `sudo septa-bots halloffame bus` (`bus`, `metro`, `rail`; the last full Sunday–Saturday week, so one missed on Sunday can be posted later in the week) |
| Post the insights digest now | `sudo septa-bots digest day` (or `week`, `month`) |
| Post the year in review now | `sudo septa-bots year` (the calendar year before this one; nothing if the archive covers under 60 days of it) |
| Post an outlook post now | `sudo septa-bots outlook briefing` (or `weekend`, `headsup`, `schedulechange`; each posts once, and only when it has something to say) |
| Post the slowest stretches now | `sudo septa-bots slowzones bus` (or `metro`; the last full Sunday–Saturday week) |
| Post the most-often-late trains now | `sudo septa-bots latetrains` (the last four full weeks) |
| Set the insights avatar now | `sudo septa-bots avatar` (the seasonal icon; or name one, `avatar love`, or `avatar default` for City Hall; the hourly check puts the seasonal one back) |
| Leave the insights avatar alone | set `SEASONAL_AVATAR=0`, restart |
| Turn videos off | set `VIDEOS=0`, restart |
| Stop posting at once | set `BOT_MODE=dry-run`, restart |
| Hand collecting back to GitHub Actions | set `PUBLISH=0`, restart, then run *Actions → Collect SEPTA data → Run workflow* (or wait 20+ minutes for its schedule) |

**State** lives in `/var/lib/septa-bots`:

| Path | What it holds |
|---|---|
| `bots.sqlite` | Every post (so restarts never double-post and threads continue), recent vehicle positions, cooldowns, timelapse recordings, a year of Regional Rail train tallies, two months of daily on-time tallies by route, speed map history, every detection seen (for the recaps), each week's scorecards (two years), a month of the L1's tunnel running times |
| `data/` | The checkout of the `data` branch: only the latest snapshot, since older ones are pruned hourly |
| `cache/` | The daily GTFS schedule index |
| `bluesky-sessions/` | Cached logins, so the accounts stay under Bluesky's login limits |
| `assets/` | Dry-run output, kept 7 days |
| `backups/` | A nightly copy of the database, last 7 kept; skipped (and logged) when the disk couldn't take another with 1 GB to spare |

**Memory and traffic.** The service runs with Node's heap capped at 400 MB (`--max-old-space-size` in the systemd unit), which keeps it at about 450 MB on a 1 GB server; uncapped, the garbage from reading and rewriting the archive each tick reached 750 MB and the server swapped. If the log says `heap out of memory`, the archive has outgrown the cap: raise it in `bot/deploy/septa-bots.service`, and the server's memory with it. Each data push sends only what changed since the last one (about 20 KB for a quiet tick), because a snapshot is committed on top of the one before; once a day the branch is reset to a single commit, which sends the whole archive once (about 8 MB in November 2026). Before that every push sent all of it, hundreds of times a day.

**If an account goes quiet,** look at the disk first: `df -h /var/lib/septa-bots`. A full disk stops the collector (the site's data then comes from the GitHub Actions fallback), the timelapses, and writes to the database. Then `sudo septa-bots logs`: a session Bluesky has ended logs `the <account> session has ended; logging in again`, and a post that couldn't be recorded is deleted again (`couldn't record …; deleting …`) rather than repeated on the next try.

**Rebuilding a server:** run the setup command on a new one and copy `/etc/septa-bots.env` and `/var/lib/septa-bots/bots.sqlite` across. The post history keeps the new server from posting anything twice. Without the database it still won't flood the feed, because it never posts anything first seen before it started.

## How it works

```
main.js            scheduler: observe (1 min), collect (2 min), timelapse sample (15 s) and
                   render (30 s), snapshots, housekeeping, backup
lib/pipeline.js    observe → collect (../collector) → post + link (beforePublish hook) → publish
lib/bluesky.js     Bluesky client: cached sessions (logging in again when one ends), images/video/link
                   cards/quotes, threading, retries
                   + the dry-run client with the same interface
lib/poster.js      posts recorded in SQLite under (subject, kind): never twice, threads continue; one
                   that can't be recorded is deleted again
lib/publish.js     pushes the data branch ("· server"), each snapshot on top of the last so only
                   what changed is sent, reset to one commit daily; debounced deploy dispatch,
                   old snapshots pruned from the checkout
features/alerts.js which SEPTA alerts post, their text, ✅ cleared replies, links into the data
features/detections.js  gap / bunching / stuck / silent-route posts, caps, follow-ups, quotes
features/ghosts.js      hourly missing-vehicle roundups
features/crossBunching.js  several routes' vehicles stopped together
features/history.js     detection history: daily caps and "📊" callouts
features/rail.js        Regional Rail roundups, the TrainView tally, and on-time recaps
features/timelapse.js   timelapse recordings: start, sample, render, post
features/speedmaps.js   past-hour speeds binned along a route, round-robin
features/speedhistory.js past week's speeds per route, for the site's pages
features/recaps.js      weekly and monthly bunching hotspots and gap charts
features/halloffame.js  weekly Hall of Fame and Wall of Shame: each account's best and worst five routes by an overall score
features/cancellations.js  twice-daily cancelled-trip roundups
features/insights.js    the insights account: reposts, rough hours, daily, weekly and monthly digests,
                        the year in review
features/outlook.js     the insights account's look ahead: morning briefing, weekend preview,
                        holiday heads-up, schedule-change posts
features/scorecards.js  each week's scores kept, and the site's scorecards and train-by-train files
features/latetrains.js  the Regional Rail trains late most often
features/slowzones.js   the slowest stretches: the site's map layer and the weekly post
features/tunnel.js      posts when the L1's trains slow in the tunnel
features/pcc.js         posts when the G1's vintage PCC trolleys come out
features/avatar.js      the insights account's avatar, kept to the site's seasonal favicon
map/               CARTO basemap (tiles stitched in basemap.js) + SVG overlay rendering (projection, drawing, line, route,
                   speed and hotspot maps, bar charts)
video/             timelapses: vehicle tracks, scenes, frame rendering, ffmpeg encoding
lib/shapes.js      route shapes from GTFS (built with the collector's daily schedule)
```

Each feature decides what to post from the collector's incidents. It records what it posted under the incident's id, and writes the post's URL back into the incident (`official_alert.post_url`, `resolved_reply_url`) before the data is published, so the site links each incident to its post. Posts made in dry-run mode are kept separately and never linked.

**Detection posts** (metro and bus accounts) follow the collector's vehicle detections:

| Detection | Post |
|---|---|
| Gap | The last vehicle seen (L) and the next one up (N) on the route map, the empty stretch between them dashed |
| Bunching | The vehicles numbered from the lead one, with how late or early each is running |
| Stuck vehicles | The stopped vehicles, then hourly "still stopped" replies and a ✅ when they move |
| Silent route | How long the route has had nothing on the tracker, then hourly replies and a ✅ |
| Missing vehicles | One roundup per account at 7 past each hour, listing the routes that opened in the last hour |
| Cross-route cluster | 4+ vehicles from 2+ routes stopped together (bot-only, not a site incident) |

**Vehicle outlines.** On the still maps (detections, cross-route clusters, PCC posts) and the detection timelapses, each vehicle is a small side-view outline of what it is: a bus (boxy, two big wheels; every bus route, and the G1's buses), a PCC trolley (long and low, a streamlined body whose roof sweeps down into a rounded nose with a headlight, skirting over the trucks, a trolley pole at the rear; the G1's PCC cars), a Kawasaki trolley (two articulated sections with angled cabs, a pole, and a third truck under the joint; T1–T5, D1, D2), a subway car (flat ends with couplers, no pole; the L1), an M1 car (a squared-off body with a raked cab and roof equipment, no pole), or a Regional Rail train (two cars, a sloped nose, a pantograph). A map that shows more than one kind gets a legend. The timelapses that follow a detection draw the same outlines (with a legend once more than one kind is on screen, like a PCC among the G1's buses); the 15-minute system snapshots draw every vehicle as a dot.

**Timelapses.** After a gap, bunching, or cluster post, the bot follows the vehicles in it for 10 minutes, polling their route every 15 seconds, and replies with a 10-second video: the vehicles numbered (or L and N) as on the map, with trails, the route's other vehicles as dots, and a live readout. The reply says what happened: "Still bunched: 3 buses within 520 ft (was 370 ft)", "The buses spread out: 370 ft → 0.42 mi from first to last", "The gap between #3787 (L) and #3314 (N) went from 2.40 mi to 2.10 mi", or "3 of the 4 buses had moved on". At 8 and 11 AM and 2, 5, and 8 PM, each account also posts a 15-minute system timelapse: every tracked bus, or every Metro trolley and M1 car, colored by how late it's running. Bluesky caps video uploads per account per day, so each account gets at most one timelapse reply per kind per hour and 20 videos a day in all (`VIDEO_DAILY_CAP`), 5 of them kept for the snapshots.

Each route gets at most one post per kind per hour, and a few per day: 3 gaps, 3 bunches, 4 stuck-vehicle posts and 3 silent stretches. A detection 25% worse than everything already posted for the route that day posts anyway. Posts carry history callouts ("📊 2nd Route 23 gap reported today · biggest gap vs schedule on this route in 30 days"). When a detection is attached to a SEPTA alert, the alerts account quotes it into that alert's thread, up to 3 per thread.

**Speed maps.** Every two hours from morning to evening, each account maps how fast its vehicles moved along one route or line over the past hour: buses (bus account), trolleys and the M1 (metro), Regional Rail lines (rail). Speeds come from each vehicle's consecutive positions, binned along the route (40 stretches, or half-mile stretches for Regional Rail) and colored like traffic: red is slow, green is moving well, gray had no data. Layovers at the ends of a route don't count. Routes take turns, least recently mapped first, and a map with data for under 30% of its route is skipped. A route's slowest or fastest map in 14 days gets a "📊" callout.

**Speed history for the site.** Every 10 minutes the server folds the new positions into per-day tallies (distance and time per stretch of each bus, trolley, and M1 route shape, and each Regional Rail line's main alignment in half-mile stretches, in the `speed_bins` table), since observations are kept only 3 days. Hourly, with the data snapshot, it writes the past 7 Philadelphia days' averages to `speeds/<route>.json` (`speeds/rail/<line>.json` for Regional Rail) for the site's route and line pages (a stretch needs 3 readings to show; a direction with data for under 20% of its route is left out). The collector publishes bus route shapes to `shapes/<route>.json` for the route maps, and all bus routes together to `system-map.json` for the site's system map.

**Cancelled trips.** SEPTA publishes each day's cancelled bus and trolley trips ahead of time. At 6:45 AM and 2:45 PM, the bus and metro accounts post the day's count by route ("Route 16: 14 of 120 trips"). The 12 worst routes are listed and the rest summed in one line ("…and 33 more routes, 107 trips"), since SEPTA can cancel 250+ bus trips on 45 routes in a day. A day with fewer than 3 cancelled trips gets no post, and each route's incident on the site links to the roundup.

**Recaps.** Sunday mornings (the past week) and on the 1st (the past month), the bus and metro accounts post a map of the places vehicles bunched most often, with bubbles sized by count, and a reply charting the routes with the most long gaps. They count every bunching and gap detection the bot saw, posted or not.

**Hall of Fame and Wall of Shame.** Sundays from noon, after the recaps (tried every half hour until 3 pm, so a restart or outage at noon doesn't lose the week), each of the bus, metro, and rail accounts posts a thread about the week just ended (Sunday through Saturday): the five best routes or lines with a scorecard, then a reply with the five worst. Each list gives every route an overall score out of 100 and the measure it did best (or worst) on, e.g. "1. Route 23 — 12 · bunched 31 times"; the scorecard shows all the measures, with the one that stood out in bold.

The score weighs several measures of the week:

| | Bus and Metro | Regional Rail |
|---|---|---|
| On time | 30%: the share of vehicle reports between 1 min early and 5 min late, by SEPTA's TransitView lateness | 35%: the share of trains that ran that were never more than 5 min late (as in the recap) |
| Cancellations | 20%: cancelled trips in SEPTA's trip feed | 25%: the share of trains SEPTA cancelled |
| Speed | 20%: average speed, from the speed tallies behind the site's speed maps (time at stops counts, layovers at the ends of a route don't) | 20%: the same |
| Bunching | 15%: bunching detections, posted or not | — |
| Gaps | 15%: gaps of more than twice the scheduled spacing | — |
| Delays | — | 20%: the average of each train's worst lateness, over the trains that ran |

Each measure is ranked among the week's routes (worst 0, best 1, ties sharing the middle), and the score is the weighted average of those ranks. Ranks rather than raw figures, so no one measure's scale swamps the others: a route 2 mph faster and one 20 points more on time are simply each ahead. Scores are relative to the week's other routes, so a route at the bottom of a good week can still have run well. Cancellations, bunching, and gaps are counted per minute of service seen (the speed tallies' readings), so a route running twice the buses isn't marked down for having twice the chances to bunch; the posts and scorecard show the counts as seen. A route with no figure for a measure is scored on the rest if they carry at least 60% of the weight; the bus and Metro on-time shares come from a daily tally the bot started keeping with this version (`route_days`, from the observations before they're pruned), so the first week's are short.

A bus or Metro route needs 300 speed readings on 3 days of the week to be ranked, and a Regional Rail line 30+ trains. Ten routes or lines are needed to fill both lists; with fewer (Metro has about nine that report positions) the ranking splits evenly, so nothing is in both, and with fewer than six there's no thread. A week the bot saw too little of (speeds on fewer than 5 days, or under 200 trains) gets no thread. The weights are `WEIGHTS` in `features/halloffame.js`. The posts aren't highlighted, so the insights account doesn't repost them.

**Scorecards for the site.** The scores behind the Hall of Fame are worked out once for each week, in the first hours of Sunday (the speed tallies behind them are kept nine days), and kept in the database (`scorecard_weeks`), so the site's `/scorecards` can show every ranked route, not just the ends, and each one's score week by week. `scorecards.json` and `rail-trains.json` (each Regional Rail train number's record over the past 28 service days, from the TrainView tally) go out hourly with the speed files.

**Slow zones** (bus and metro accounts). A slow zone is the slowest two stretches in a row (about half a mile) of one direction of a route, timed over the week with stops included, from the speed tallies behind the site's speed maps. It needs 40 readings, and the layovers at the ends of a route don't count. Sundays at 11:10 (bus) and 11:15 (metro) each account posts the week's five slowest, one per route, named for the stops at their ends ("Chestnut St, 17th St to 12th St"), with a map of the ten slowest in the speed maps' colours. A reply lists the routes whose average speed moved most from the week before (at least 0.5 mph and 5%), from that week's stored scorecard. The past seven days' zones (40 bus, 12 Metro) are published hourly as `slow-zones.json` for the site's system map.

**Most-often-late trains** (rail account). Sundays at 11:20: the Regional Rail trains that were late on at least half the days they ran over the four weeks just ended (and ran at least 8), worst first, with a chart. A train is late on a day when it was more than 5 minutes behind at its worst, as in the recap. Each is named by number, where it runs, and about when it first shows on TrainView (TrainView has no scheduled times). Silent with fewer than three such trains.

**Tunnel slowdowns** (metro account). The L1's trains have no GPS between Front St and 45th St, so nothing SEPTA publishes shows a slow tunnel. The collector learns how much longer than scheduled trains take through it, from each train seen going in at one portal and coming out at the other (about 13% on an ordinary day), to place the trains underground. The bot keeps that figure each time it moves and posts when a direction reaches 30% over schedule and 12 points over its own usual (the median of the past two weeks' readings, at least 20 of them), on a reading under 25 minutes old. The collector's figure moves 30% of the way to each new train's time, so one slow train doesn't reach the bar and two in a row do. A ✅ reply follows when it's back within 6 points of usual. At most one post every 3 hours and 2 a day. The collector caps the figure at 50% over schedule, so a post never says more than that.

**PCC trolleys** (metro account). Most G1 trips run with buses, but on some days SEPTA runs its vintage PCC trolleys. The collector picks them out of TransitView's G1 positions each tick by fleet number (four digits starting with 23; see [`src/lib/pcc.js`](../src/lib/pcc.js)) and hands them to the bot. When the day's first PCC comes out, the metro account posts it with a map of the G1 and the car marked, where it's headed, and how many of the G1's other vehicles are buses. Each car that comes out later that day gets a reply in the same thread listing every PCC out now. Each car is posted once a day, and only after it's been out for 3 minutes, so a one-poll blip never posts. Every post links to the [G Trolley Tracker](https://septa-g-trolley-tracker.netlify.app/) to follow the cars live. `PCC_POSTS=0` turns these posts off. The site's `/line/g1` banner reads the same data from `pcc.json`. The PCC posts' maps show the line's buses too, and a G1 detection's text calls its vehicles buses, trolleys, or, for a mix, vehicles.

**Regional Rail** (rail account). At 14 past each hour, the bot posts a roundup of the trains SEPTA cancelled and the trains running 15+ minutes late that the collector picked up in the hour before, worst delays first, threaded when it runs long. It's silent when there were none, and each train's incident on the site links to the roundup. Every Sunday (the past week) and on the 1st (the past month), a recap gives the share of trains on time (never more than 5 minutes late, and not cancelled), the three least reliable lines, cancellations, and the worst delay, with a bar chart of every line. The recaps count every train on SEPTA's TrainView as the server polls it, not just the ones that were posted.

**Insights** (alerts account, titled "insights" on Bluesky). Besides SEPTA's alerts, the account posts the system-wide picture:

| Post | When |
|---|---|
| Reposts | The other accounts' standout posts: weekly and monthly recaps, cross-route clusters, detections that are a route's worst in 30 days, a route's slowest speed map in 14 days, and the 5 PM system timelapses. One per tick, at most 3 an hour and 10 a day; a post not reposted within 3 hours is let go. Nothing from before the feature first ran is reposted. |
| Rough hour | 10 past the hour, when the hour that just ended brought at least 12 new disruptions across SEPTA (unplanned alerts, gaps, bunching, stuck or missing vehicles, late or cancelled trains), at least 1.5× the usual for that hour, and more than at that hour on any comparable day (weekday, Saturday, or Sunday) in the past 4 weeks. Needs 8 comparable weekdays (3 Saturdays or Sundays) of history; at most one every 3 hours and 2 a day. |
| Daily digest | 9:30 PM: the day's unplanned SEPTA alerts, cancelled bus and Metro trips, long gaps and bunching, Regional Rail's on-time share, elevators out, and the hardest-hit routes, linking to the site's day page. A 📈 line names what stood out against the past 30 days ("Most cancelled trips in 30 days, 3× a usual weekday"), or 📉 a calmer day than usual. |
| Weekly digest | Sunday at 11 AM: the same for the Sunday–Saturday week just ended, against the 8 weeks before, linking to the site's week page. |
| Monthly digest | The 1st at 11:30 AM: the same for the calendar month just ended, against the 6 months before, with the month's roughest day, linking to the site's calendar. |
| Year in review | New Year's Day at 12:30 PM, as two posts: the year's totals, then its roughest day, hardest-hit routes, the route with the most cancelled trips, and the longest train delay. It needs the archive to cover 60 days of the year, and says "since Oct 5" when it doesn't cover all of it. |
| Morning briefing | 6:30 AM on weekdays, 8 AM at weekends: the unplanned alerts in effect and the lines they're on, the planned changes riders must work around today, the bus and Metro trips cancelled so far, Regional Rail trains cancelled, elevators out, and a holiday timetable when there is one. "No unplanned SEPTA alerts in effect" on a clear morning. Not posted after noon, if the bot was down in the morning. |
| Weekend preview | Friday at 3:30 PM: the planned work covering Saturday and Sunday that the account would post about (shuttle buses, closures, suspensions), the changes that start this weekend first and the long-running ones counted, linking to the site's `/planned`. Silent when nothing covers the weekend. |
| Holiday heads-up | 4 PM the day before a *special day*: one whose bus and Metro timetable isn't the usual for its weekday. It says which timetable runs ("a Sunday timetable: 8,437 trips, 57% of a usual Thursday") and how many routes don't. A day that only has routes off (the school routes, when schools are closed) is announced once, at the start of a run of such days. |
| Schedule change | Once, from 10 days before a change in the bus and Metro timetable takes effect to 2 days after: how many routes change, the biggest changes by name, and a typical weekday's trips before and after, linking to the site's `/schedule-changes`. |

Each feature marks its standout posts (`highlight` in the posts table) and the insights account reposts them. The digests and rough hours count from the site's archive, the same incidents the site shows, so their comparisons work from the archive's first day: an alert counts when the account would post it and it isn't planned work, and an earlier day or week counts only once the source behind a figure was running and the collector recorded something every day of it.

**Seasonal avatar.** The insights account's profile picture follows the site's seasonal favicon ([`src/lib/seasonalIcons.js`](../src/lib/seasonalIcons.js)): Boathouse Row in December, the Mummers at New Year's, LOVE for Valentine's Day, and so on, and the site's City Hall icon between seasons. The bot checks at startup and every hour, in Philadelphia time, and uploads only when the icon changes (or its SVG is edited); the name, bio, and banner are left as they are. The favicon's tile is drawn full-bleed and its picture scaled in so Bluesky's round crop doesn't clip it.

The heads-up and the schedule-change post read the collector's `schedule-changes.json` (see [What's tracked](../README.md#whats-tracked)): from SEPTA's published timetable, for buses and Metro. Regional Rail's timetable is a separate feed the collector doesn't read, and the heads-up says so.

**Which alerts post:**

| Kind | Posts? |
|---|---|
| SEPTA real-time alerts | Always |
| Planned advisories | Only when riders must plan around them (shuttle buses, closed stations, suspensions, delays), never platform-boarding or bus-stop notices |
| Detours | Only for unplanned causes (police activity, fire, crashes), not construction |

An alert must be missing from SEPTA's feed for two polls spanning at least 4 minutes before it counts as cleared, so a feed blip doesn't produce a premature ✅.

## Development

```sh
npm ci --prefix bot
npm run test:bot                                    # from the repo root
STATE_DIR=bot-state node bot/cli.js once            # one dry-run tick against live SEPTA data
FIXTURES_DIR=collector/test/fixtures STATE_DIR=bot-state node bot/cli.js once   # offline
```

A dry run never publishes. Publishing needs both `PUBLISH=1` and `BOT_GITHUB_TOKEN`; a stray `GITHUB_TOKEN` in your shell is ignored.

## Credits

The bots are a port of [cta-insights](https://github.com/cailinpitt/cta-insights) by Cailin Pitt, the Bluesky bots behind [Chicago Transit Alerts](https://chicagotransitalerts.app). Its design and much of its approach are adapted here for SEPTA:

- cached Bluesky sessions;
- linear reply threads;
- posting that's recorded so it never repeats;
- segment maps for alerts;
- cleared replies with a `/resolved` link card;
- timelapse videos (frame interpolation, dropout bridging, comet trails, and the ffmpeg settings).

cta-insights is licensed under the ISC license:

> Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.
>
> THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

Map tiles: © OpenStreetMap contributors © CARTO (each map carries the credit); Mapbox's maps, if used as the fallback, carry theirs.
