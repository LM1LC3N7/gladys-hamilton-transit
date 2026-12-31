# TODO

## Decisions

- **Version 0.1.0** set by hand in package.json, the lock, the manifest and
  `docker_image` (first release; the Release workflow takes over after).
- **Base**: gladys-york-region-transit (lot 29, reviewed APPROVED), the
  neighbour named by the lot: same code base (open GTFS-Realtime TripUpdates
  and alerts, no key, no bike share). Copied whole, then `src/network.js`,
  `gtfs/`, the texts and the HSR quirks below. `.github/` is the template's,
  unchanged.
- **Licence of the data**: City of Hamilton Open Data Licence v1.1 (January
  2017), re-read on 2026-12-09: worldwide, royalty-free, perpetual, commercial
  use allowed; the attribution statement "Contains public sector Data made
  available under the City of Hamilton's Open Data Licence" is required; names,
  crests, logos, marks and official symbols excluded; no endorsement. The
  statement is in the README, docs/en.md, docs/fr.md, THIRD_PARTY_NOTICES.md,
  the manifest setup text, and closes the "connected" status line (quoted in
  English in both languages: it is the licence's wording). It is not on the
  widgets: 90 characters, over the 80 a widget text keeps (Gladys would cut
  it), and a third text is dropped by the content budget.
- **No logo, no cover logo**: the licence excludes the City's logos (and the
  HSR is a City service); per Louis's rule of 2026-12-05 the logo is used
  unless the terms forbid it — they do. Generated cover (dusk, generic bus,
  departures board), generic colours, not the HSR livery. Brand mention
  ("unofficial, not affiliated nor endorsed by the City of Hamilton") in the
  README, the docs and the notices.
- **Name**: "Hamilton Street Railway" in the store (23 characters),
  descriptive; device prefix "HSR – ". The licence does not grant the names
  as marks, it is used nominatively (what the integration reads), never as a
  logo.
- **Source still open**: `opendata.hamilton.ca/GTFS-RT/GTFS_TripUpdates.pb`,
  `GTFS_ServiceAlerts.pb` and `GTFS-Static/google_transit.zip` answer 200
  without key on 2026-12-09 (TripUpdates 1 MB, rebuilt every 60 s; static
  feed `2026 Fall_20261001`, valid until 2026-12-26). No terms beyond the open
  data licence, no registration.
- **Stop codes shared by several stops** (643 codes, 1,493 stops in the GTFS
  of 2026-10, 656 in the 2025 winter one): a group that is not a station nor
  the platforms of one parent is split, each stop keyed `<code>-<stop_id>`
  ("2186-2772"); the code typed alone is answered with the list of keys and
  names (status line, "Find a stop"). Merging them would have shown the
  buses of stops hundreds of metres apart as one stop. The codes match the
  HSR timetables (checked on route 24).
- **Route table of the day** (`src/api/routeTable.js`): the HSR renumbers its
  route_ids and trip_ids at every service change (0 of 41 route_ids kept
  between the 2025 winter and the 2026 fall GTFS), and 4,759 of 24,234 stop
  time updates come without a route_id. The archive (5 MB) is read at run
  time: once a day at most, with `If-None-Match` / `If-Modified-Since`, an
  hour after a failure, an hour after the last try when a feed names an
  unknown route_id; the attempt is dated in `/data/route-table.json` before
  the request (a restart loop never asks more than once an hour); body bounded
  at 24 MB in 2 minutes, each file read inflated as a stream (8 MB, 100,000
  rows), ZIP offsets checked; a saved table is validated field by field, a
  future date ignored; /data unreadable is read again after 10 s, doubling to
  5 minutes, nothing waits on it (see the r1 corrections below). Until a table is
  read, the shipped `gtfs/routes.json` stands in.
- **Review r1 corrections** (2026-12-09):
  - I2: the archive files are inflated as a stream (`readCsvColumns`), only
    the columns read kept, 8 MB and 100,000 rows each (the 2026-10 files:
    0.7 MB, 14,245 trips); past them the archive is refused, the shipped
    table stands in, an hour later again. The ZIP itself stays bounded at
    24 MB in memory (`readBody`).
  - I3: a TripUpdates feed older than 10 minutes, or without a header timestamp,
    fails the read (`DeadFeedError`, its own message): the outage path after 3
    reads and 3 minutes. A feed dated in the future is not refused (the clock of
    the host may be behind).
  - I4: the table a new version replaces stays as the previous one (in
    memory and /data), looked up after the table of the day; the same
    version served again keeps it. Risk accepted: a route_id or trip_id of
    the old service reused by the new one for another route reads the new
    one (ids looked up in the table of the day first). A filtered stop whose
    departures all have an unknown route fails its read
    (`UNKNOWN_ROUTES_MESSAGE`); when a departure of a known route matches,
    the board is published (a few `ADDED` trips without a route would
    otherwise keep a filtered stop in outage for good).
  - m1: /data unreadable (any file system error but ENOENT) or not writable
    (the attempt cannot be dated): no archive in the first 10 minutes of a
    run, then a timer asks it; a restart loop never downloads. m3: a file
    read but invalid is not read again (the download rewrites it); an
    unreadable one is read again after 10 s, doubling up to 5 minutes. m4:
    /data/route-table.json never written past 4 MB (the previous table left
    out first, then the table; the attempt times always kept).
  - Mutants added to `scripts/mutants.json` (r1 …), all killed.
- **Lines** "HSR – Express lines": `b_line` (route 10, B-Line Express) and
  `a_line` (route 20, A-Line Express), ids forever, named by route label (the
  route_ids change). An active alert naming a route_id no table knows makes
  every line it does not mark `unknown`, never `normal` (it may be about one
  of them). Detours (effect 4) are notices, as in the sisters.
- **Interval floor 60 s** (the feeds are rebuilt every 60 s), the feed never
  read again under 54 s (`FEED_REBUILD_MS`, the 0.9 tolerance of the poll
  schedule: one read per rebuild, never a tick late).
- **Stop names**: `tidyName` writes the capitals of the feed in mixed case,
  keeps "at"/"opposite", GO, HSR…, "MacNab", "McMaster", "O'Neil".
- **Search example** "King at Sherman": MacNab Transit Terminal is a station
  without a code in the GTFS, the search would not find it.
- **No `keywords`** in the manifest; category `transport`; `countries`
  `["CA"]` with `gladys_version` `>=5.3.0` (as the neighbour).
- **Tests**: real feeds read from the VM on 2026-12-09 for the checks above
  (decoded with the module's decoder, nothing captured kept); the suite uses
  synthetic feeds and archives only (`test/helpers/zip.js`).

- **The timetable completes the feed** (2026-12-31, ported from gladys-mississauga-transit):
  `src/api/board.js`. What the feed does not say: the planned time comes from the timetable, by trip_id
  (`delay` is never set); the last stop a trip lists is its terminus only when the
  timetable has no departure of that trip there; a renamed trip is paired by the time
  it starts, so its scene starts once.
- **Two triggers for one event**, not a new field on the first one: Gladys only
  compares the fields a scene holds, so a scene made before `tracking` would have
  matched both kinds of event, run twice per bus, and for scheduled ones
  (CLAUDE.md, "The scenes").
- **"Read the next departures" may now give a scheduled departure**, in the scenes made
  before too: it is the next bus. Those that want a tracked one test the output
  "Tracked live (yes/no)". The same for scenes on the minutes of a stop device.
- **Age of the feed at night**: not measured yet. If the HSR freezes its feed when few buses run,
  raise `NETWORK.realtime.deadFeedSeconds` (10 minutes by default).
- **`start_date`** of the trips of after midnight: not seen here yet (the day of service at
  MiWay and Guelph). The calendar day is handled too.
- **The stop Transitous refused the least goes first at the end of a pause**
  (`letsOthersGo`, src/api/transitous.js): after a failure of Transitous of 20 minutes or
  more, a stop refused for good, first in the list, took the end of every pause and left
  the others without a timetable. Simulated over 36 hours with 10 stops (2026-12-31), minutes
  without a timetable for the others: 1 to 7 with 1 to 3 such stops and a failure of up to
  40 minutes; after 240 minutes, 1 with one such stop, 181 with two, 901 with three; after
  600 minutes, 542 to 901 (605 with none: the pause itself).
- **A trip sent in two updates, minutes apart**, keeps its planned time and direction on
  both (`pairCalls`, src/api/board.js), and is remembered until the later one has gone by.
- **A stop listed twice in a row in one update** (arrival, then departure, of a stop where
  the bus waits, every timing point at Guelph) is one passage,
  at the time the bus leaves (`readTripUpdate`, src/api/gtfsRealtime.js).
- **Direction not compared** when pairing: five of the seven networks read on
  2026-12-30 number it their own way in the feed.

- **One trip, one trip_id**: Transitous and the feed name the trips alike (2026-12-30: 79 of
  79 at 7 stops, same day, same start), so the pairing by start time or by the nearest
  bus is only used around a service change.
- **`UNKNOWN_ROUTES_MESSAGE` gone**: `ROUTES_MISSING` (src/api/board.js) says the same,
  and also when some departures only have no known route: "(incomplete list)".

## Known limits

- A restart loses what the scenes were sent and which bus has gone by: a mark may fire
  again, and a bus gone early may come back as "~" until its scheduled time.
- A day without any service at all would read "unknown", not "no
  departure": it cannot be told from a timetable not renewed.
- A bus over 30 minutes late when the integration starts has no planned time (the first
  read of the timetable starts 30 minutes back).
- A loop of less than 20 minutes back at its first stop: its arrival is taken for its
  departure when the feed does not list the first one any more.
- A route filter at a stop with more than 400 departures in the next 999 minutes: a
  first departure after them reads "no departure". The busiest stops have about 1,100
  a day (400 departures are 8 hours).
- A loop when the timetable does not answer: the scene starts for the first passage only
  (nothing tells the second one from a late first one).
- After a long failure of Transitous (10 hours), its pause may last up to 6 hours more
  (after a restart during a failure of an hour, up to an hour and a quarter more):
  the stops show the tracked buses only, "(incomplete list)".
- A feed that dates the trips of after midnight by the calendar, without a start time: a
  cancellation of the night after, sent a day ahead, would hide the bus of tonight.
- A trip neither named, nor dated by its start, nor by a delay is paired with the
  nearest scheduled one of its route within 10 minutes. Not seen here.
- The timetable has seconds (80 % of the times), Transitous gives whole minutes: a "~"
  may go off the list up to a minute early.
- Six stops (2318-1312, 2395-3250, 2549-356086, 5622-356170, 5623-355923, 5623-356169) are
  asked to Transitous by the id the GTFS of 2026-12 gives them ("1312_merged_2244237",
  CLAUDE.md "Static GTFS"). If the next GTFS numbers them again, Transitous answers 404 and
  they show the tracked buses only, "(incomplete list)", until `npm run update-stops`.
- The new five-digit codes of the HSR are unknown to the integration, but for the 17 stops
  added on 2026-12-31, which have no other: a stop is chosen by its former code or found by
  its name. Not checked: which code the signs show.
- One stop of the feed (2166) is not in the GTFS (2026-12-31), so not in the table.

## Open questions for Louis

- None blocking.

## Next

- Mutants: 336 in `scripts/mutants.json`, with those of the pilot; those of the changed
  files (307) run and killed on 2026-12-31. Then 352: the 49 of the decoder, of
  `src/network.js`, `src/devices/readings.js` and `scripts/update-stops.mjs` run and killed
  the same day.
- Verified 2026-12-09: `gi install` RUNNING 30 s later, the live archive read
  (41 routes, 14,245 trips, /data/route-table.json 144 KB). Not verified: a full day of polling against the live feeds; the
  behaviour across the next HSR service change (2026-12-26 expected): check
  that the route table is re-read and the route labels come back.
- The stop table could be read at run time from the same archive (a new stop
  would need no release); kept shipped for now, as in the sisters.
- Port `src/api/gtfsZip.js` bounds (offsets, inflate bound) to the sisters'
  `scripts/update-stops.mjs` if they ever read an archive at run time.

## Next patch

Review r2 minors: bound the CSV header column count, refuse an archive without trip_id/route_id columns, test the 24 MB bound by failure not timeout, document the partial board of a filtered stop.

Next patch: at the same trip, stop and stop_sequence, the update that carries a vehicle must win over its copy without one (src/api/board.js, see gladys-halifax-transit 9b13890 and portage-horaire.md 2 bis); accept the new 5-digit stop codes of the HSR as search aliases that return the existing key, in both cases (src/api/stops.js:79); mark the 18 stops closed since 2026-12-27

Next patch: say in the docs (EN, FR) that after an outage a threshold may start late, and advise {{minutes}} in the message

## Outage after 3 minutes (2026-12-31)

- A failure of about 5 minutes can last 7 for the integration: after an error of the server the
  pauses of `src/api/http.js` are 1, 2, then 4 minutes. The thresholds crossed meanwhile are then
  lost, as before.
