# 3D world view (`/world`)

An interactive 3D map, opened where the browser says you are. Reach it from
**More → 🌍 3D world view**. Everything it uses is free and keyless.

## Data sources

| Layer | Source |
|---|---|
| Basemap and 3D buildings | [OpenFreeMap](https://openfreemap.org) "liberty" style (OpenStreetMap data) |
| Terrain | AWS Open Data Terrarium elevation tiles |
| Satellite imagery and hybrid labels | Esri World Imagery / World Boundaries and Places |
| Optional detailed buildings | A PMTiles file you build from [Overture Maps](https://overturemaps.org) |
| Clouds | NASA GIBS / NOAA GOES-East clean infrared (Band 13), keyless |
| Rain radar | [RainViewer](https://www.rainviewer.com/) public weather-maps index, keyless |
| Wind at 10 m | [Open-Meteo](https://open-meteo.com/) current wind, keyless |
| Freeway markers | OpenFreeMap/OpenStreetMap vector tiles, keyless |

Rendering uses MapLibre GL. Attribution for OpenFreeMap/OpenStreetMap and the
terrain sources must stay visible.

## Using the page

- **Centre on me** asks the browser for a location; you can also type latitude
  and longitude.
- **Flat / Tilted** changes pitch; **Terrain** toggles relief.
- **Satellite** and **Labels** switch imagery and hybrid labels; the choice is
  remembered per profile.
- **Data overlays** load a GeoJSON URL (points, lines and polygons are styled
  separately), or drop sample points to preview styling.
- Links can carry the view: `?data=<geojson url>` and `?pmtiles=<tiles url>`.

## Building Overture buildings as PMTiles

Overture publishes Parquet, which a browser cannot read directly. Extract a
bounding box and convert it with [tippecanoe](https://github.com/felt/tippecanoe)
using the layer name `building`, serve the `.pmtiles` file from any static host,
and paste its URL into the page (or use `?pmtiles=`).

## Aircraft (ADS-B)

The Aircraft panel plots planes heard on 1090 MHz. The app starts an external
decoder (`readsb`, `dump1090-fa` or `dump1090`) on the same RTL-SDR the tuner
uses and reads its `aircraft.json`. Only aircraft with a recent position are
drawn, coloured by altitude.

## Compass ring, elevation ladder, weather and freeways

- **Compass** (`🧭 Compass on`) draws bearing ticks around the edge of the view,
  with N/E/S/W and numbered bearings; the ring follows the map's rotation and
  tilt. The **Elevation** ladder on the right reads the view's vertical angle:
  0° is the horizon and −90° is straight down. It moves with the Flat/Tilted
  switch. Both are pointer-transparent.
- **Weather & freeways** (keyless; the browser needs internet access):
  - **Clouds**: GOES-East clean infrared cloud tiles over the map.
  - **Rain radar**: the newest RainViewer precipitation frame (echoes, not clouds).
  - **Wind**: arrows at 10 m across the view, pointing where the wind blows,
    labelled in knots (refreshed after each pan).
  - **Freeways**: motorways highlighted, with a route label (e.g. `I 10`) from
    zoom 4 to 7; zoom in further for the basemap's own shields.
- The Aircraft panel keeps a **farthest-heard** record per profile: the greatest
  distance between your location (Centre on me, or typed coordinates) and an
  aircraft heard by the tracker. Aircraft labels, popups and the flight card
  show their distance from you.

## Traffic cameras, incidents and road weather

With an Arizona 511 developer key (set `AZ511_API_KEY`), the map can show 511
cameras, road-weather stations and live traffic incidents (crashes, closures,
roadwork). Incidents are red when the road is closed and amber otherwise; a
press shows the description, lanes and time reported. AZ 511 alerts are listed
as regional notices in the panel. Without a key the panel says it is not
configured.

## Limits

- Flat projection only (no globe).
- Building heights come from OSM and are missing in many cities.
- Terrain tiles stop at zoom 15 and get soft beyond it.
