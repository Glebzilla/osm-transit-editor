# OSM Transit Editor

An online public transport route editor for OpenStreetMap data.
This is **M0 plus a first M1 prototype**: a 3D-perspective viewer for roads,
addresses, stops and existing routes, plus box driving on the road graph and
`.osm` export of a route draft.

[Русский](README.md) | **English**

Open: https://glebzilla.github.io/osm-transit-editor/

Repository: https://github.com/Glebzilla/osm-transit-editor

## What works now

- MapLibre GL JS + three.js: routes are drawn as 3D lines;
- satellite basemap;
- OSM roads: highway=*, including busway and bus_guideway;
- railways: railway=tram|light_rail|subway|rail|narrow_gauge;
- building/foundation footprints from building=*;
- addresses: street name without type words and house number on two lines;
- stops: public_transport=stop_position, legacy highway=bus_stop,
  and railway=tram_stop;
- platforms: public_transport=platform and railway=platform;
- existing type=route relations as coloured 3D lines, each relation raised
  above the previous one, so the stack is visible;
- the bbox follows the map view; the area reloads automatically when zoomed
  in enough;
- loading a specific relation by id (default 1276545);
- right panel with visible routes; select by name or by clicking a coloured
  3D line, hover shows the name and from → to; the selected line is thicker
  and its relation id is filled into the left field;
- selected route details include relation, operator, ways and stops;
  clicking a stop zooms the camera to it; below are draft changes, included
  stops can be removed with a cross;
- layer chips: roads and rails, addresses, stops, routes;
- route modes: buses, trams, trolleybuses and rail (rail is off by default);
  routes are grouped by `ref` so directions are not duplicated;
- roads are wider, route numbers are labelled along the lines, road names in small text;
- while driving, the area ahead is loaded and new ways are added to the
  existing graph; before a junction decision its neighbourhood is loaded too,
  so a new turn is not skipped;
- start is explicit: «Старт» → click a road/stop, then «Поехали»; after loading
  a relation the start is set to its first stop automatically;
- the bus stops at encountered stops and waits for a decision: Space includes
  it, W/«Продолжить» continues, S goes back; the current road and stop are
  highlighted; at a junction
  W — straight, A — left, D — right, S — roll back to the previous junction;
  Space to include a passed stop, Esc to stop;
- zoom is adjustable while driving, the camera follows the bus;
- the same actions are available as panel buttons: W/A/D/S/Space;
- animation speed is ×1 / ×4 / ×10 (default ×10).
- route relation tags are edited in the «Теги маршрута» section: the standard
  ones (`type`, `route`, `ref`, `name`, `from`, `to`, `operator`, `network`,
  `public_transport:version`) are prefilled, others are added with «+ добавить тег»;
  `ref`/`from`/`to` stay in sync with the «Вождение» fields, empty values are
  not written to `.osm`;
- `.osm` export of the route draft for checking in JOSM.

## Run

~~~
npm install
npm run dev
~~~

Build:

~~~
npm run build
npm run preview
~~~

The site is static and has no backend: data is read from the OSM API
(https://api.openstreetmap.org/api/0.6).

## M0 limitations

- no editing or uploading to OSM;
- no stop/platform/stop_area creation or movement (M2);
- no OAuth upload to OSM (M3);
- a large bbox may fail because of the OSM API node limit.

## Roadmap

- **M0** — data viewer (this stage).
- **M1** — road graph, box driving, branch choice at junctions, way and stop
  recording, .osm export for JOSM.
- **M2** — create/move stops, platforms, properties, stop_area, 3D shelters
  and other objects.
- **M3** — OAuth, changesets, validation and OSM upload.
- **M4** — editing existing routes, route_master, opposite direction.

See [PLAN.md](PLAN.md) for design decisions.

## Data and licence

Data © OpenStreetMap contributors, ODbL.
Imagery © Esri, Maxar, Earthstar Geographics.
Project code is MIT, see [LICENSE](LICENSE).

The code was written with AI assistance (DeepSeek via OpenCode) and reviewed
by the author against real OSM data.
