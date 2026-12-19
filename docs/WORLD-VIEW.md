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
