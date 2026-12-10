# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.2] - 2026-12-10

### Fixed

- Line status widget: the title showed "[object Object]".

## [0.1.1] - 2026-12-09

### Added

- First version, derived from gladys-york-region-transit (the code base shared
  with gladys-stm and the other Canadian networks).
- Next departures of every HSR stop, in real time, without any key or account
  (HSR GTFS-Realtime TripUpdates, City of Hamilton open data).
- Status of the B-Line Express and A-Line Express, from the HSR service
  alerts; an alert naming an unknown route makes the lines `unknown`, never
  `normal`.
- The route table of the day read from the HSR static GTFS (the HSR renumbers
  its route_ids and trip_ids at every service change): once a day at most,
  conditionally, kept in `/data`.
- Stop codes the HSR gives to several stops apart: each stop keyed
  `<code>-<stop_id>`, the code alone answered with the list.
- The closest stops suggested from the house location; stop search by name
  or number, in the stop list shipped with the image.
- Dashboard widgets, scene triggers and scene actions.
- The attribution statement of the City of Hamilton Open Data Licence in the
  docs and at the end of the status line.

[Unreleased]: https://github.com/LM1LC3N7/gladys-hamilton-transit/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/LM1LC3N7/gladys-hamilton-transit/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-hamilton-transit/releases/tag/v0.1.1
