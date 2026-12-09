# Third-party notices

Hamilton Street Railway for Gladys (gladys-hamilton-transit)
Copyright 2026 the gladys-hamilton-transit contributors, Apache License 2.0
(see LICENSE).

## Code

This product includes software adapted from:

- gladys-transport-commun-lyonnais
  (https://github.com/prohand/gladys-transport-commun-lyonnais), licensed
  under the Apache License 2.0: src/devices/pollSchedule.js, stateCache.js,
  readings.js, featureRange.js, publish.js, refreshLoop.js, and the
  structure of index.js, src/devices/index.js, src/scenes/ and src/widgets/.
- integration-template-js
  (https://github.com/GladysAssistant/integration-template-js), licensed
  under the Apache License 2.0: the GitHub workflows, the release script, the
  Dockerfile and the lint configuration.
- gladys-stm (https://github.com/LM1LC3N7/gladys-stm) and its sister
  integrations (gladys-york-region-transit, gladys-edmonton-transit,
  gladys-ttc…), licensed under the Apache License 2.0: the rest of the code.

The only runtime dependency, @gladysassistant/integration-sdk, is licensed
under the Apache License 2.0.

## Data

This product includes data derived from the Hamilton Street Railway static
GTFS published by the City of Hamilton
(https://opendata.hamilton.ca/GTFS-Static/google_transit.zip):
gtfs/stops.json, gtfs/routes.json.

Contains public sector Data made available under the City of Hamilton's Open
Data Licence
(https://www.hamilton.ca/city-council/data-maps/open-data/open-data-licence-terms-and-conditions,
version 1.1, January 2017). The Data is provided "as is", without warranty of
any kind. Its use here does not suggest any official status, nor any
endorsement by the City of Hamilton. The licence does not cover the names,
crests, logos, marks or other official symbols of the City of Hamilton: none
of its logos is used.

Data sources read at run time (not distributed with this software), under the
same licence:

- the HSR static GTFS above (route and trip tables of the day);
- the HSR GTFS-Realtime trip updates and service alerts
  (https://opendata.hamilton.ca/GTFS-RT/).

Transitous (https://transitous.org/sources/), community routing service built
on the HSR timetables and OpenStreetMap (© OpenStreetMap contributors, ODbL),
gives the directions and the stop descriptions.

## Trademarks

Hamilton Street Railway, HSR, B-Line and A-Line are names of the City of
Hamilton; this integration is unofficial, not affiliated with nor endorsed by
it.
