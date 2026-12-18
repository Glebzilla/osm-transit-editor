# OSM Transit Editor

An online public transport route and stop editor for OpenStreetMap.

> **Status: alpha.** The UI and workflows are still changing; expect bugs.
> Unsaved edits are autosaved in the browser and restored after a reload or OSM login;
> the draft is cleared after a successful OSM upload. Changes can be exported as `.osm` for JOSM
> or uploaded to OSM via OAuth from the app. See [CHANGELOG.md](CHANGELOG.md).
> To report a bug, use the «Отзыв» button in the app or open an issue.

[Русский](README.md) | **English**

Open: https://glebzilla.github.io/osm-transit-editor/  
Repository: https://github.com/Glebzilla/osm-transit-editor

## What works

### Viewing and map

- MapLibre GL JS + three.js: 3D route lines, vehicles and map objects;
- Esri satellite basemap and vector basemap from loaded OSM data;
- roads, railways, buildings, addresses, stops and platforms from OpenStreetMap;
- three modes: View / Edit / Stops; a simple mode and a **Pro** mode (fields, tags, layers, history);
- route list with search by number/name/relation id, “visible only” filter, grouping by `ref`,
  route selection by clicking a line or a list row;
- 3D buses, e-buses, trolleybuses and trams with city liveries and front bulb colours from
  `colour:route_bulb` / `colour`; “Fleet” view with vehicles moving along routes;
- 3D traffic lights, signs, zebra crossings and stop lines; legacy crossings are highlighted orange
  throughout the Stops mode in Pro;
- 3D street-name signposts at intersections while recording/editing a route;
- 3D platform amenities (shelter, bench, bin, board, lamp) in Stops mode, facing the paired
  `stop_position` (falling back to the nearest road if there is no unambiguous pair); 1–3 bright
  stick-figure people stand just in front of them (static, count and colours derived from the platform key;
  one of them is a girl with two pigtails instead of a cap and a disk skirt);
- winter 3D layer (`xmas:feature`, ice rinks, ski trails); in Pro you can place new winter objects
  by clicking the map in Stops mode;
- service roads (`highway=service`: yards, parking, driveways) disappear when zoomed out
  (threshold `SERVICE_ROAD_MIN_ZOOM = 16` in `src/render/layers.ts`) to reduce clutter;
- **labels at planetary zoom**: countries, regions, capitals and cities from global
  OpenFreeMap OSM tiles (preferring `name:ru`); in vector basemap mode oceans and country
  borders are also shown at low zoom;
- collapsible panels and sections, mobile adaptation in progress, favicon.

### New routes

- step-by-step wizard: vehicle type (bus / e-bus / trolleybus / tram), ref, bulb colours;
- driving on the road graph: start, junctions, W/A/D/S, click a road, pick a direction;
  speed ×1…×100 and pause;
- stop/platform decisions on the way: ✔ include, ✖ skip, ↩ reset; circular routes;
- member roles `stop`, `platform`, `*_entry_only`, `*_exit_only`; manual add/remove/reorder in Pro;
- **GPX track guide**: in the start dialog, the Driving panel and the route modification dialog you can
  load a `.gpx` track; it is drawn on the map as the same volumetric 3D line as routes, so you can see
  where to drive while recording/editing. This is not geometry import: the track never goes into the
  draft, export or OSM; the route itself is still recorded along OSM roads;
- relation tag editor with hints; default route name localized by country
  (Russia «Автобус N: …», France «Bus N : …», etc.);
- export and OSM upload; way splitting at start/finish/turns and collapsing redundant splits;
- `route_master` relations and disabling routes (`disused:*`).

- **fixing the draft after stopping / leaving the mode**: while recording is stopped the Driving
  panel shows “▶ Продолжить” (resume from the last point), “↩ Убрать поворот” (remove the last way),
  “✂ Обрезать по карте” (click the draft line to cut everything after that point) and “🗑 Удалить”;
  also available via “↩ Исправить черновик” in the “Маршрут записан” dialog.

### Editing existing routes

- the “Edit route” button first asks: **modify the existing route** or **create a copy based on it**;
- the copy goes through the new-route wizard pre-filled from the original (vehicle type, ref, bulbs,
  e-bus type), then the existing-route editing dialog opens: save the copy as is or replace a section /
  trim / extend it; a new relation is created and the original route stays intact (shared ways are split
  as usual if needed);
- replace a section between two existing stops (choose start and return stop, drive the new section);
- trim the route to a stop (make a stop the start or the end);
- **extend at the end**: start from the last stop and drive the new tail;
- **extend at the start**: “Начать с другой остановки” — start from an existing stop outside the route,
  a new stop or a road point, drive to the first stop of the route;
- route properties: type, ref, bulbs, roundtrip (`roundtrip=yes`);
- “What changed” screen comparing old and new geometry and stops;
- way splitting and updating all affected relations; repeated traversal of the same road
  (A → B → A) is preserved;
- export `.osm` and upload to OSM directly from the final screen.

### Stops and platforms

- **platform first**: “+ Платформа” places a platform at the actual click point (not snapped to the road axis);
- platform form includes name, alternative name and amenities:
  `shelter`, `bench`, `bin`, `lit`, `departures_board`;
- `stop_position` is created automatically when selecting a platform on a route (with explicit
  confirmation in Pro, silently in simple mode), attached to the road way and added to `stop_area`;
  manually created `stop_position` nodes are also supported;
- select, move, delete platforms/stops, attach an existing platform;
- “разрушить” deletes a `stop_area` (existing or draft) with undo;
- visual tag editor in Pro: name, alternative name with remembered language, platform type,
  amenity toggles (yes/no/unset), board select, `ref` and transport modes for `stop_position`;
  raw tags stay in a collapsible “Все теги” block;
- the route list of a selected stop/platform shows only routes where the selected object actually is a member;
- road point editor in Pro: move/insert/delete vertices, node types (crossing, traffic signals,
  stop line, `stop_position`), migrating legacy crossings to `crossing:signals` + `crossing:markings`;
- a new `stop_area` may contain several `stop_position` nodes.

### OSM upload, local draft and export

- OpenStreetMap OAuth 2.0 login (PKCE), no client secrets;
- **«Экспорт .osm»** and **«⬆ В OSM»** buttons live in the History panel (available in simple mode too);
  before uploading the app shows how many objects will be created/modified/deleted;
- automatically generated changeset comment: city, new/modified route type and ref, stop changes
  (platforms, `stop_position`, moves, deletions, `stop_area`, tags), other changes; editable before upload;
- upload uses OSM API (`changeset/create` PUT, `changeset/{id}/upload` POST, close PUT);
  every `osmChange` element gets a `changeset` attribute;
- after upload the app parses `<diffResult>`, substitutes new ids/versions locally and clears
  drafts/queues — no page reload (F5) required;
- local draft in `localStorage` (`otc.localDraft.v1`): stops, platforms, winter objects, road point
  edits, route draft, tags, properties and route changes; restored after reload or OAuth redirect
  together with the map view; undo/redo history is not persisted;
- changesets are tagged `#osm-transit-editor` and can be found in OSMCha;
- `.osm` export for JOSM (existing modified objects marked with `action="modify"`).

## Run

```
npm install
npm run dev
```

Build and preview:

```
npm run build
npm run preview
```

The site is static, with no backend: data comes from the OSM API
(https://api.openstreetmap.org/api/0.6); geocoding and country/city detection use Nominatim.
An internet connection is required.

## Alpha limitations

- platform multipolygon relations (large railway stations) are not supported;
- UI and workflows are still evolving; complex or broken route relations may require JOSM;
- mobile version is in development;
- simple mode hides Pro tools (tags, layers, history, road point editing);
- RPT (PTv3) is an experimental idea, hidden in the “О программе” window and not ready for regular use;
- very large bboxes may fail due to OSM API node limits;
- OSM is changed only by an explicit upload you confirm; the app never edits OSM automatically.

## Data and licence

Data © OpenStreetMap contributors, ODbL.  
Imagery © Esri, Maxar, Earthstar Geographics.  
Project code is MIT, see [LICENSE](LICENSE).

The code was written with AI assistance (DeepSeek via OpenCode) and reviewed by the author
against real OSM data.
