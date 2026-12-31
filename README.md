# Hamilton Street Railway for Gladys

External integration for [Gladys Assistant](https://gladysassistant.com) that
brings the Hamilton Street Railway (HSR, Hamilton, Ontario) into your smart
home:

- **next HSR bus departures in real time** for every stop, completed with the
  timetable for the buses the HSR does not announce yet;
- **status of the B-Line Express (10) and A-Line Express (20)**, from the HSR
  service alerts.

**Nothing to configure, no key, no account:** the integration reads the
location of the house from Gladys and offers the closest stops in the
Discover tab, named the way people know them ("HSR – King at Sherman
(1 → University)").

**Unofficial**: not affiliated with, nor endorsed by, the City of Hamilton or
the Hamilton Street Railway. Hamilton Street Railway, HSR, B-Line and A-Line
are names of the City of Hamilton; no HSR or City logo is used (the City of
Hamilton Open Data Licence excludes its names, crests and logos).

Contains public sector Data made available under the City of Hamilton's Open
Data Licence.

User documentation: [français](docs/fr.md) · [English](docs/en.md).

## What you get in Gladys

| Kind                  | Content                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| Devices               | one per stop (minutes to wait, route, summary), one for the express lines (status + message each)    |
| Dashboard widgets     | departures board, express line status                                                                |
| Scene triggers        | departure approaching (1–15 min), tracked live or also scheduled, line disrupted / restored / notice |
| Scene actions         | read the next departures of a stop, read the status of a line                                        |
| Configuration buttons | find a stop by name or number                                                                        |

Requires Gladys **5.3.0** or later.

## How it works

- **The stop table** (`gtfs/stops.json`, `gtfs/routes.json`) is generated
  from the HSR static GTFS
  (`opendata.hamilton.ca/GTFS-Static/google_transit.zip`) by
  `npm run update-stops` and ships with the image. It answers the stop search
  and the "near my home" suggestions without any request. The stop code of
  the sign is not the GTFS stop_id, and 643 codes are given to several stops
  apart (GTFS of 2026-10): those stops are keyed `<code>-<stop_id>`
  ("2186-2772") and the code typed alone gets an answer listing them.
- **The route table of the day**: the HSR renumbers its route_ids and
  trip_ids at every service change, so the integration reads `routes.txt`
  and `trips.txt` out of the same archive at run time, at most once a day,
  conditionally (`If-None-Match`, `If-Modified-Since`), an hour after a
  failure or after a feed named an unknown route, and keeps it in
  `/data/route-table.json`. The shipped `gtfs/routes.json` stands in until
  then.
- **Departures**: the HSR GTFS-Realtime TripUpdates
  (`opendata.hamilton.ca/GTFS-RT/GTFS_TripUpdates.pb`, open, no key, rebuilt
  every 60 s), read once a minute for every watched stop at once, never under
  54 s. It only holds the trips under way or about to start
  (about 10 to 20 minutes before).
- **The timetable** completes them (`src/api/board.js`), marked "~": one bus is one
  departure, paired by trip_id. It comes from
  [Transitous](https://transitous.org/sources/), one request per watched stop every
  half hour (48 a day; up to four times that for a rare route filtered at a busy
  terminal). Not answering, or not covering today: the list is said incomplete, and
  an empty one unknown, never "no departure". 999 means no departure, neither
  tracked nor scheduled, in the next 999 minutes.
- **Line status**: the HSR GTFS-Realtime service alerts
  (`GTFS_ServiceAlerts.pb`), every 2 minutes. An alert naming a route no table
  knows makes the lines it does not mark `unknown`, never `normal`.
- **Directions and stop descriptions**: the same timetable, kept for a day.
- **Politeness**: a User-Agent naming the integration, one read of each feed
  per interval whatever the number of stops, bodies bounded (8 MB, 24 MB for
  the archive, whose files are inflated as a stream: 8 MB and 100,000 rows
  each), and a pause per source after a 429,
  a 5xx or no answer (1 minute doubling up to 6 hours, `Retry-After` kept),
  saved in `/data/pauses.json`.

## Development

```bash
npm install
npm test               # node --test, no network access
npm run lint           # ESLint
npm run format:check   # Prettier, as the CI runs it
npm run update-stops   # regenerate gtfs/ from the HSR static GTFS
node scripts/mutants.mjs   # the mutants of scripts/mutants.json, each must fail a test
npx github:GladysAssistant/integration-store .   # store admission checks
```

The project follows the official
[integration template](https://github.com/GladysAssistant/integration-template-js):
Node 22+, ES modules, the Gladys SDK as the only runtime dependency, a Docker
image published to GHCR by the Release workflow. It shares its code with
[gladys-stm](https://github.com/LM1LC3N7/gladys-stm),
[gladys-translink](https://github.com/LM1LC3N7/gladys-translink),
[gladys-octranspo](https://github.com/LM1LC3N7/gladys-octranspo),
[gladys-rtc-quebec](https://github.com/LM1LC3N7/gladys-rtc-quebec),
[gladys-ttc](https://github.com/LM1LC3N7/gladys-ttc),
[gladys-calgary-transit](https://github.com/LM1LC3N7/gladys-calgary-transit),
[gladys-edmonton-transit](https://github.com/LM1LC3N7/gladys-edmonton-transit) and
[gladys-york-region-transit](https://github.com/LM1LC3N7/gladys-york-region-transit):
the network lives in `src/network.js`. See [CLAUDE.md](CLAUDE.md) for the
architecture and the conventions.

### Publishing a version

1. In GitHub: **Actions → Release → Run workflow**. It bumps the version
   everywhere, rolls the changelog, tags, builds the multi-arch image
   (`linux/amd64`, `linux/arm64`) and creates the GitHub Release.
2. The first time only: make the GHCR package **public**
   (`github.com/LM1LC3N7/gladys-hamilton-transit/pkgs/container/gladys-hamilton-transit`
   → Package settings → Change visibility). The store refuses an image it
   cannot pull.
3. Add the topic `gladys-assistant-integration` to the repository: the store
   indexer picks the integration up within the hour.

## Data and licences

- Stop list, route table, real time and alerts: City of Hamilton data, under
  the [City of Hamilton Open Data Licence v1.1](https://www.hamilton.ca/city-council/data-maps/open-data/open-data-licence-terms-and-conditions)
  (use, adaptation and redistribution allowed, commercial use included; the
  attribution statement above is required; no endorsement implied; names,
  crests and logos excluded; provided "as is"). The statement also closes the
  status line of the integration.
- Timetable, directions and stop descriptions:
  [Transitous](https://transitous.org/sources/) (free community service; the
  integration sends a User-Agent naming it, keeps a timetable half an hour and a
  description a day).
- Code: Apache License 2.0. Parts of `src/devices/` are adapted from
  [prohand/gladys-transport-commun-lyonnais](https://github.com/prohand/gladys-transport-commun-lyonnais)
  (Apache-2.0), see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
