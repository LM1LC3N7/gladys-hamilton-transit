# CLAUDE.md

Guidance for Claude Code (and any other contributor) working in this repository.

## What this project is

An **external Gladys Assistant integration** for the Hamilton Street Railway
(HSR, the City of Hamilton's buses, Ontario). It runs as a Docker container
next to a Gladys instance, talks to Gladys through the official SDK
(`@gladysassistant/integration-sdk`, v0.16), and publishes **read-only**
devices: one per watched stop, one for the express lines (B-Line Express 10,
A-Line Express 20).

Unofficial: not affiliated with nor endorsed by the City of Hamilton. Data:
the HSR static GTFS (shipped as a stop table in `gtfs/`, and read at run time
for the route table of the day), the HSR GTFS-Realtime TripUpdates and service
alerts (keyless, `opendata.hamilton.ca`), under the City of Hamilton Open Data
Licence v1.1, and Transitous (timetable,
directions, stop descriptions). **No key
anywhere. No HSR or City logo** (the licence excludes names, crests and logos;
see TODO.md "Decisions"). **The attribution statement** ("Contains public
sector Data made available under the City of Hamilton's Open Data Licence",
`NETWORK.attribution`) must stay in the docs, the README, the notices and at
the end of the "connected" status line.

**Inactive shared code.** No bike share is read (`NETWORK.bike` is null):
`src/api/bikes.js` and `src/devices/bikeStation.js` stay, unused, to keep the
code identical to the sister repositories, and so do the `stopFeed` and
`lineAlerts` paths of the TTC, the `tidyAlerts` hook of Calgary and the
`scheduleOnly` timetable path. `NETWORK.realtime.keyless` hides every key
setting, button and message.

**What differs from the sisters (HSR quirks):**

- the stop code of the sign is not the stop_id (the table maps it), and 643
  codes are given to several stops apart: those stops are keyed
  `<code>-<stop_id>` (`scripts/update-stops.mjs`, `sharedStops` in
  `src/api/stops.js`, `SHARED_STOP_MESSAGE` in `src/devices/stop.js`);
- the route_ids and trip_ids change at every service change:
  `src/api/routeTable.js` reads `routes.txt` and `trips.txt` of the archive at
  run time (daily, conditional, `/data/route-table.json`); some TripUpdates
  come without their route_id (the trip gives it); the lines are named by
  route label (`NETWORK.lines[].routes`), and an alert naming an unknown route
  makes the other lines `unknown`; the table a new version replaces is kept as
  the previous one (both orders of a service change), a filtered stop whose
  departures all have an unknown route fails its read (outage path), never
  "no departure"; the archive files are inflated as a stream, 8 MB and
  100,000 rows each; /data failing holds the archive for the first 10 minutes
  of a run;
- a TripUpdates feed older than 10 minutes, or without a header timestamp,
  fails the read (`DeadFeedError`): never a countdown from a frozen file;
- the feeds are rebuilt every 60 s: minimum interval 60 s, feed never read
  again under 54 s (`NETWORK.realtime.rebuildMs`).

**Design goal: usable by somebody who is not technical.** Nothing to type to
start: the house location (`location: true`) gives the suggested stops, there
is no key, and the connection status line (`src/status.js`) says what to do
next. Keep it that way: every new setting needs a default that works, and
every failure a message that says what to do.

**Sister integrations.** `gladys-york-region-transit` (the base of this one),
`gladys-translink`, `gladys-octranspo`, `gladys-rtc-quebec`, `gladys-ttc`,
`gladys-calgary-transit`, `gladys-edmonton-transit` share this code base,
derived from `gladys-stm` (Montréal). Everything that names the network lives
in `src/network.js`, its data in `gtfs/`, its texts in the manifest and the
docs.

## Commands

```bash
npm ci
npm test               # node --test --test-timeout=60000, no network access
npm run lint           # eslint
npm run format         # prettier --write .
npm run format:check   # what CI checks
npm run update-stops   # regenerate gtfs/ from the HSR static GTFS (network)
node scripts/mutants.mjs   # mutants of scripts/mutants.json: each must fail the suite
npx github:GladysAssistant/integration-store .   # store admission checks
```

Run `npm test`, `npm run lint` and `npm run format:check` before every commit:
CI (`.github/workflows/ci.yml`) runs the three. The CI minutes are counted:
batch the pushes (one push a day at most, unless asked otherwise).

## Layout

```
index.js                      builds the SDK object, starts src/app.js
src/app.js                    SDK wiring: handlers, lifecycle, status (tested on a fake Gladys)
src/network.js                the network: operator, feeds, key, lines, attribution
src/config.js                 defaults, type coercion, watch-list mini-syntax, request estimate
src/configLoader.js           getConfig() on `connected`, tried again until it answers
src/api/http.js               fetch with timeout, User-Agent, pause per source (/data), bounded bodies
src/api/gtfsZip.js            ZIP (bounded) and CSV readers of a static GTFS, no dependency
src/api/routeTable.js         route_id → label and trip_id → route_id of the day (archive, /data)
src/api/stops.js              the stop table (gtfs/): code → stop_ids, search, nearby, route labels
src/api/gtfsRealtime.js       minimal GTFS-Realtime decoder (watched stops only; alerts)
src/api/board.js              the board of a stop: the feed completed with the timetable
src/api/realtime.js           operator feeds (key or open): reads, caches, dead feeds, errors
src/api/lines.js              line status from the service alerts (GTFS-RT or translated JSON)
src/api/bikes.js              bike share GBFS client, per-cycle cache, station search
src/api/transitous.js         Transitous: timetable of a stop code (30 min cache), descriptions
src/status.js                 the connection status line: what the user must do next
src/devices/index.js          device registry (typed + suggested + created) + manifest actions
src/devices/suggestions.js    the stops and bike stations closest to the house
src/devices/stop.js           one device per watched stop
src/devices/lineStatus.js     the line status device
src/devices/bikeStation.js    one device per watched bike station
src/devices/pollSchedule.js   drops the poll ticks inside the configured interval
src/devices/stateCache.js     drops the states that did not move since the last read
src/devices/publish.js        publishes only to the features the created device has
src/devices/readings.js       last reading per device, shared with the widgets
src/devices/refreshLoop.js    the container's own ticker over the created devices
src/devices/outage.js         reads failing in a row: unknown states once, status line
src/scenes/triggers.js        scene events, computed between two polls of a device
src/scenes/actions.js         scene actions: a fresh read handed to the scene
src/widgets/index.js          dashboard widgets
scripts/update-stops.mjs      generates gtfs/ from the static GTFS (ZIP + CSV, no dependency)
gtfs/                         the stop table, shipped with the image
test/                         node:test suites; helpers: fake SDK, fetch stub, GTFS-RT encoder, fixtures
docs/en.md, docs/fr.md        user documentation (re-hosted by Gladys)
gladys-assistant-integration.json   the store manifest
```

Keep the separation: `index.js` holds no transit logic, `src/api/` only reads
the sources, `src/devices/` only turns a reading into features, `src/scenes/`
and `src/widgets/` only turn a blueprint's `read` into events, outputs and
cards.

## Data sources: what is known and how

- **Static GTFS**: `opendata.hamilton.ca/GTFS-Static/google_transit.zip`
  (5 MB, `Last-Modified` and `ETag` set), checked 2026-12-09: feed version
  `2026 Fall_20261001`, valid until 2026-12-26 (the next service change will
  renumber the routes). 2,353 stops, `stop_code` ≠ `stop_id`, 643 codes shared
  by 1,493 stops (also in the 2025 winter GTFS: a trait of the HSR data, not a
  one-off); terminals (MacNab, Eastgate, Limeridge) are stations without a
  code, their platforms have codes of their own. Names are street names in
  capitals with "at"/"opposite" in lower case: `tidyName` (src/network.js).
  The stop codes match the HSR timetables (route 24: Rymal opposite Sulmona
  2187, James at Bold 1303).
  Read again on 2026-12-31: it holds two services, and gives new codes, of five digits, to
  2,326 of the 2,344 stops of the table it has under the same stop_id ("1002-2318" is "71321").
  The key of a stop is the id of the devices of the users: `buildStops` keeps it, found by
  the stop_id. Six stops come twice, as `<stop_id>_merged_<n>` (one per service, at the
  same place) while the feed keeps the stop_id: the table has the three ids, and asks
  Transitous for one (it answers for both, under the id of the service of the day).
- **Route ids**: renumbered at every service change (2025 winter vs 2026
  fall: 0 of 41 kept; stop_ids: 2,261 of 2,262 kept their code). Short names
  keep their zeros ("01"): labels without zeros ("1"), "X IND", "TC230".
- **Real time**: `opendata.hamilton.ca/GTFS-RT/GTFS_TripUpdates.pb`, keyless,
  `application/octet-stream`, about 1 MB, rebuilt every 60 s. Same stop_ids
  and trip_ids as the static GTFS (2026-12-09: 24,234 of 24,234 stop time
  updates matched a trip; 4,759 came without a route_id). VehiclePositions
  exists, unused. Measured on 2026-12-30: a trip comes about 10 minutes (23 at most)
  before it starts; `start_date` and `start_time` on every trip, `delay` never; the last
  stop listed is the terminus on 223 trips of 230; a trip on a detour may come without
  a trip_id, named by its `modified_trip` selector (7 of 230).
- **Line status**: `GTFS_ServiceAlerts.pb`, standard GTFS-RT; the HSR posts
  detours and stop closures (effect 4/DETOUR) with a stop entity and a bare
  route entity: a notice for the line.
- **The decoder** (`src/api/gtfsRealtime.js`) is the sisters' one,
  cross-checked against `gtfs-realtime-bindings` 2.2.0. Re-run such a check
  if you touch the wire-format code.
- **Transitous**: ids are `ca-on-Hamilton-Street-Railway_<stop_id>`. Its trip ids hold
  the day of service, the start of the trip and the trip_id of the feed (2026-12-30: 79
  of 79 trips tracked at 7 stops found with the same trip_id, day and start). It knows no
  arrival at a terminus; an unknown stop is a 404.
  Usage policy: open-source non-commercial, User-Agent with a contact, stay
  light — keep the caches.
- **Politeness** (`src/api/http.js`): every request names the integration;
  a 429, a 5xx or no answer pauses that source (origin + path) for 1 minute
  doubling to 6 hours, never shorter than `Retry-After` (capped at 6 h);
  pauses run on the monotonic clock and are saved in `/data/pauses.json`
  dated on the wall clock; bodies are read up to 8 MB (errors 64 KB, the
  archive 24 MB in 2 minutes). Requests
  that fail together count once. All the stops share the pause of Transitous: a read it
  held back is made as soon as it ends, a stop refused waits 5, 10, 20 then 30 minutes
  and lets those refused less often go first
  (`retryAfter` in `src/api/transitous.js`), so that it does not use up every end of it.
- **Availability**: the feeds were down for several months in 2024. The
  outage path (`src/devices/outage.js`) shows it; nothing stale is published.

## The board of a stop (`src/api/board.js`)

The feed alone said "no departure" at 14.9 % of the stops where a bus was due within the
hour (2026-12-30, 30 reads in the evening). What holds the two sources together:

- **One bus, one departure.** `pairCalls` pairs each call of the feed with a call of
  the timetable: trip_id and day of service, then, for a trip_id the timetable does not
  have, the start time of the trip, the planned minute (when the feed gives `delay`), the
  nearest one of the route within 10 minutes. The calls of a loop are paired in order. A
  trip of after midnight dated by the calendar ("00:22" of the 31st for the "24:22" of the
  30th) is the same run (`sameDay`). `run` is the timetable's name of the bus,
  whichever source shows it, `planned` which of its calls: the scenes follow both.
- **A scheduled departure is hidden** when its run is cancelled, followed past the
  stop, or was given here a time that is now over (`lastSeen`).
- **The last stop a trip lists is its terminus**, unless the timetable has the trip
  leave from there.
- **What is unknown is said** (`incomplete`, or an error with a `userMessage`), never
  "no departure": timetable down, run out, not covering today
  (`NETWORK.timetableLandmark` tells it from a quiet stop; not read, it tells nothing),
  route without a number.
- **The sisters share this code.** What differs is in `src/network.js`; the HSR sets
  `realtime.routeId`, `routeLabel` and `timetableLandmark`. The keys: `realtime.routeId(stopTime)` (the route of a trip sent without it, Hamilton,
  Guelph, Halifax), `realtime.skipsStops` (stops ahead left out of the feed, Barrie),
  `realtime.deadFeedSeconds`, `routeLabel(routeId)` (a table of the day, Hamilton, Guelph),
  `keepRouteZeros` (Rome), `attributionShort` (Guelph).

## The scenes "departure approaching"

Gladys compares an event only with the fields **stored in the scene**
(`server/lib/scene/scene.triggers.js`): a field added to a trigger later matches every
value in the scenes made before, `required` or not. So `departure_approaching` never
gets a new field that splits its events: it stays "tracked live", and the choice is on
`departure_approaching_tracking`. `test/approaching.test.js` checks both against the
rule of the core.

## Conventions

- ES modules, Node >= 22, no runtime dependency besides the SDK. Do not add
  one without a strong reason (the 256 MB sandbox is why the GTFS-RT decoder is
  hand-written).
- Prettier decides formatting; ESLint decides the rest.
- Comments explain **why**, in full sentences, in English.
- Every user-visible string in the manifest, actions and widgets is bilingual
  (`{ en, fr }`); text features follow the `language` setting.
- **External ids, feature keys, manifest keys are forever**: Gladys keys the
  devices, their history, the scenes and the dashboards on them. The line ids
  of `src/network.js` (`blue`, `purple`, `orange`, `yellow`) are feature keys.
- **Features follow the core model.** Every feature has a numeric `min` and
  `max` (0/0 for text, `src/devices/featureRange.js`), `read_only` and
  `has_feedback`: Gladys answers HTTP 422 otherwise
  (`test/helpers/coreFeature.js` checks every device kind). Every device
  carries `poll_frequency` and `should_poll: true`: Gladys 5.3 polls them,
  and `src/devices/refreshLoop.js` covers the devices created before.
- **Created devices** are rebuilt from their params (`stop_code`, `routes`,
  `station_id`): never rename those params.
- **Versions belong to the Release workflow**: never edit `version` in
  `package.json` / the manifest, nor the `docker_image` tag, by hand.
- **Changelog**: every user-visible change adds a line under
  `## [Unreleased]` in `CHANGELOG.md`.
- **Never commit a personal stop**: use network landmarks in examples and
  tests (King at Sherman 2741, stop_id 1943, routes 1 and 10; King at
  Wellington 2746; Eastgate Terminal Platform 1 2390; the shared code 2186;
  King at Sherman as the house).
- Tests never touch the network: `test/helpers/stubFetch.js` routes `fetch`.
  They do read the real `gtfs/` table: a regeneration that drops a landmark
  shows there.

## Roadmap ideas

- Vehicle positions (`GTFS_VehiclePositions.pb`), if a "where is my bus"
  feature is wanted.
- The stop table read at run time from the same archive as the route table,
  so a new stop needs no new version.
- Ask the Transitous team for an explicit OK before the integration gets many
  users (their policy asks to be contacted for heavy use).
- Screenshots in the user documentation.
