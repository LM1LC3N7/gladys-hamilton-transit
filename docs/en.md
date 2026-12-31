# Hamilton Street Railway

The **next HSR bus departures** in real time and the **status of the
B-Line and A-Line Express** near your home, in Gladys.

Unofficial integration: it is not affiliated with, nor endorsed by, the City
of Hamilton or the Hamilton Street Railway (HSR). It carries no HSR or City
logo: the City of Hamilton Open Data Licence does not cover its names, crests
or logos.

Contains public sector Data made available under the City of Hamilton's Open
Data Licence.

It was read against the live HSR feeds, but never tested in a real home with
Gladys yet: tell us on the Gladys forum how it behaves for you.

## Get started in 3 steps

No technical knowledge is needed, and no account: there is **nothing to
create, no key**.

1. **Check the address of your house in Gladys**: _Settings → Houses_. The
   house must have a position on the map. The integration uses it to find the
   stops near you. The position stays in your Gladys.
2. **Install the integration** from the integration catalog, and accept the
   access to the house location. Open its configuration page and press
   **Save**, without filling anything in.
3. Open the **Discover** tab of the integration. The 3 stops closest to your
   home are offered there, with their name and the direction of their routes,
   e.g. "HSR – King at Sherman (1 → University)", as well as the **HSR –
   Express lines** device. Press **Add** on each one you want.

That's it. You now get the **next departures** at each stop and the status of
the express lines.

The message at the top of the configuration page tells you what to do next.
For example: "Ready: 3 stops and the lines to add. Open the Discover tab…".

Device names start with **HSR –**, so they are easy to find in the device
list of Gladys. You can rename them freely in Gladys.

### Showing the departures on the dashboard

1. Open the dashboard, then press **Edit**.
2. Add a widget and choose **HSR departures**.
3. Choose the stop, then save.

The **HSR express lines** widget is added the same way.

Departures tracked in real time are green. Scheduled times carry a **~** and
are grey: "~12 min" means "scheduled in 12 minutes". When something is missing
from the list, the card says it under the departures.

## Where the departures come from

- **Buses**: the HSR real-time predictions (GTFS-Realtime, open, no key, on
  the City of Hamilton open data server), read once a minute for all your
  stops at once. The HSR rebuilds them every minute: they are read once per rebuild at most.
- **Route numbers**: the HSR gives its routes new internal numbers at every
  service change (a few times a year). The integration reads the HSR
  timetable archive (5 MB) to know them: at most once a day, and only when it
  has changed (otherwise the server answers "not modified" in a few bytes). A
  feed naming an unknown route makes it check again, an hour after the last
  try at most. The table is kept in the integration's storage, so a restart
  does not download it again while that storage can be read and written
  (otherwise, not before 10 minutes of running). Across a service change,
  the previous table is kept too: the old numbers still read until the next
  version.
- **Buses not announced yet**: The HSR only announces a bus 10 to 20 minutes
  before it leaves its first stop. The others come from the **timetable** of
  the stop (grey, with a **~**). A bus shows once: as soon as it is tracked, its
  prediction replaces the scheduled time. A bus late to leave its first stop goes
  off the list 30 seconds after its scheduled time, and comes back once the HSR
  tracks it. A cancelled trip, a bus gone by early and a bus ending its trip at
  your stop are not shown.
- **The timetable, the directions and the stop descriptions** come from
  Transitous, a free community service. Each of your stops asks it once every
  half hour (48 requests a day); a stop with a route filter at a busy terminal
  asks up to three times more, to find a rare route. The suggested stops and
  those you search are asked about once a day. A restart of the integration asks
  again.
- **If the timetable does not answer**, or does not cover today, the tracked
  buses still show, with "(incomplete list)" in the summary. If no tracked bus is
  coming either, the stop says that the departures are unknown, never a wrong "no
  departure". The timetable is asked again a few minutes later, then ever less often while
  the failure lasts (6 hours apart at most). A stop refused while the others are
  answered is asked again after 5 minutes, then 10, 20 and 30.
- **Express line status**: the HSR service alerts, read every 2 minutes.

When an HSR server answers with an error, is overloaded (HTTP 429, 5xx) or does
not answer, the integration leaves it alone for a minute, then 2, 4… up to 6
hours, or longer if the server asks for it (`Retry-After`, capped at 6 hours).
This pause survives a restart of the integration. One failed read changes
nothing on the devices; after about 3 minutes (3 failed reads in a row at
least), they show 999 and an empty route (stops), `Unknown` (express lines) and
“No data right now” in the summary, and the status line of the integration says
when the next try is, until the next good read. A line that went down or came
back meanwhile starts its scenes at that read. After more than 5 minutes,
“Departure approaching” does not announce late the thresholds crossed meanwhile.
The widgets and the scene actions say it too. A real-time feed that stops moving
(older than 10 minutes, or not dated) counts as a failed read: its predictions
are never shown. The same for a stop with a route filter whose buses all name
routes the integration does not know yet (right after a service change):
unknown, not "no departure". The HSR feeds were down for several months in 2024:
should that happen again, the devices show 999 / `Unknown` after those first 3
minutes or so, not stale values.

## Watching other stops (work, school…)

For a stop far from home:

1. At the bottom of the configuration page, press **Find a stop**. Type a
   street, a terminal or the stop number, e.g. "King at Sherman" or
   "Eastgate Terminal".
2. The answer lists the stops with their number and the direction of their
   routes, e.g. `2741 — King at Sherman (1 → University)`.
3. Copy the number (`2741`) in **Stops**, save, then add the stop in the
   **Discover** tab.

The number is the 4-digit one written on the HSR stop sign and in the
timetables (the one of _Bus Check_).

**A number shared by several stops.** In the HSR data, many numbers are given
to several stops apart, often on one street (2186: Upper Gage at Royalvista,
at Rymal and at Sinena). Such a stop is written with its number, a dash and
the stop: `2186-2772` is Upper Gage at Rymal. If you type the number alone,
the status line of the integration lists the stops behind it with what to
type; **Find a stop** and the suggestions near your home give the full form
directly.

### Going further

The **Stops** field accepts several numbers separated by commas, a route
filter after `@` and a name after `:`.

| Entry                | Meaning                                 |
| -------------------- | --------------------------------------- |
| `2741`               | every route calling at stop 2741        |
| `2741@10`            | route 10 (B-Line Express) only          |
| `2741@1\|10`         | routes 1 and 10                         |
| `2741@1:Bus to work` | route 1, displayed as "Bus to work"     |
| `2186-2772`          | Upper Gage at Rymal, of the shared 2186 |

Routes are named the way they are signed, without their zeros: `1`, `10`,
`20`, `X IND`.

## What each device holds

**Stop:**

- **Next departure**, **Departure 2**…: the minutes to wait, for a tracked bus or
  else a scheduled one. 999 means no departure in the next 16 hours, neither
  tracked nor in the timetable, or no data right now (the summary tells which).
- **Next departure route**…: the route ("1", "10").
- **Next departures**: a summary, e.g. `1 3 min · 10 ~25 min` ("~": scheduled,
  not tracked).

**Express lines:** for the B-Line Express (10) and the A-Line Express (20), a
**status** (`Normal`, `Disrupted`, `Notice` or `Unknown`) and the **message**
of the HSR alert. No service, reduced service or major delays are a
disruption; a detour or any other announcement is a notice (the HSR posts its
detours and stop closures this way). Alerts about a single stop only do not
change the status of a line. `Unknown`: the HSR alerts feed is more than 10
minutes old, has not been read for a while, or names a route the integration
does not know yet (right after a service change): it is never shown
`Normal` then.

## Scenes

**Triggers:**

- **Departure approaching**: a bus **tracked live** gets under 1, 2, 3, 5, 10 or
  15 minutes. Example: "when the 10 is 5 minutes away, turn the hall light on".
  The scenes you already have keep working, without any change.
- **Departure approaching (choice)**: the same, with one more choice, **Departures
  that count**. "Tracked live only", the initial setting, is the trigger above.
  "Also scheduled, not tracked" counts the times marked **~** too: the scene may
  then start for a bus that comes much later, or that has gone by early.
- For both:
  - A bus starts the scene once per passage for a given number of minutes, even
    when its time swings, or when it is first scheduled, then tracked (restarting the
    integration forgets it). If Gladys refuses the event, it is sent once more, at
    the next read, if it still holds.
  - A bus already under that number of minutes when it comes on the list does not
    start the scene, nor does a bus that has already left.
  - When the HSR stops tracking a bus on its approach, its scheduled time counts
    again for "Also scheduled, not tracked", if the bus was within 2 minutes of it.
  - **Route**: write it exactly as the board shows it, capitals included (`10`,
    `X IND`). "x ind" never starts the scene.
  - The scene gets the stop, the route, the minutes, **Tracked live** (yes/no) and
    **Tracked or scheduled** (in words).
- **Line status changed**: a line is disrupted, gets back to normal, or
  receives a notice. Example: "if the B-Line is disrupted, send me a
  message".

**Actions:**

- **Read the next departures**: e.g. a message every morning "Your 10 comes in
  {{minutes}} minutes ({{timing}})". It gives the first departure even when it is
  only scheduled: **Tracked live** and **Tracked or scheduled** say so, **Following
  one tracked live** says it for the one after. The action fails, rather than answer
  "0 departure", when the list may miss the route asked for.
- **Read a line status**: returns the status, the HSR message and `normal`
  (true or false).

## Troubleshooting

| Message or symptom                                                         | What to do                                                                                                                                                                                   |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "set the address of your house"                                            | _Settings → Houses_: place the house on the map, then save the configuration of the integration again.                                                                                       |
| "Gladys did not share the location of your house"                          | Reinstall the integration and accept the location access, or type stop numbers.                                                                                                              |
| Nothing in the Discover tab                                                | Read the message of the configuration page: it says what is missing.                                                                                                                         |
| "Stop number … is given to … different stops"                              | Write the one you want, as the message lists it, e.g. `2186-2772`.                                                                                                                           |
| "Stop … is not in the HSR stop list"                                       | Check the number on the sign. A brand new stop comes with the next version of the integration.                                                                                               |
| "HSR did not answer well lately: next try in …"                            | Nothing to do: the integration tries again by itself at that time; the devices show 999 / `Unknown`.                                                                                         |
| A stop stays at 999                                                        | No departure in the next 16 hours, or a route filter matching no route of the stop.                                                                                                          |
| A departure without its route number                                       | Right after an HSR service change: the route numbers come back within the hour.                                                                                                              |
| "(incomplete list)", "The timetable service (Transitous) is not answering" | Nothing to do: the tracked buses still show. The timetable is asked again, ever less often while the failure lasts (6 hours apart at most).                                                  |
| "…has not been updated for … min"                                          | The HSR feed has stopped: nothing to do, the devices come back with it.                                                                                                                      |
| "The HSR open data feed is gone", "…refuses the feed"                      | The City moved, withdrew or restricted its feed: watch the updates of this integration.                                                                                                      |
| "…departures of the chosen routes unknown"                                 | Right after a service change, on a stop with a route filter: the route numbers come back within the hour.                                                                                    |
| The "Departure approaching" scene does not start                           | The bus was not tracked live (**~**): use "Departure approaching (choice)" and choose "Also scheduled, not tracked". Or the **Route** is not written as on the board (`X IND`, not `x ind`). |

## Privacy, data and licences

- The house location is only used to look the nearby stops up, in the stop
  list shipped with the integration: it is sent nowhere.
- **Contains public sector Data made available under the City of Hamilton's
  Open Data Licence**
  ([City of Hamilton Open Data Licence v1.1](https://www.hamilton.ca/city-council/data-maps/open-data/open-data-licence-terms-and-conditions)):
  the stop list (from the HSR static GTFS, updated with every version), the
  route table of the day, the real time and the alerts. The data comes "as
  is", without any warranty from the City of Hamilton. The statement is also
  shown at the end of the status line of the integration.
- Hamilton Street Railway, HSR, B-Line and A-Line are names of the City of
  Hamilton; this integration is unofficial, not affiliated with nor endorsed
  by it, and carries none of its logos.
- Timetable, directions and stop descriptions: [Transitous](https://transitous.org/sources/),
  a free community service, from the HSR data.
- Integration code: Apache 2.0 licence.
