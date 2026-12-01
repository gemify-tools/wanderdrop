# Wanderdrop — Random Street View

Drop into a random Google Street View anywhere in the world, with no API key. Filter by country, city or map area, step through famous places, and walk around with the arrow keys.

## Features

- **Drop** (`N`): a random outdoor Street View inside the active filter.
- **Filters** (one at a time):
  - **Countries:** about 110 countries with Street View, grouped by continent.
  - **City:** a random built-up street inside any city you search for.
  - **Map area:** a box you frame on a map.
- **Top spots** (`T`): the best-known places inside your filter, most famous first, each opened on a view chosen to show it.
- **Recommend** (`R`): a hand-picked list of 70 stunning places, each with a checked view and a short description.
- **Sights nearby:** after a city drop, attractions within 2 miles. You can jump to one, or walk there along a real walking route, including an auto-walk.
- **Walking:** `↑` `↓` step and `←` `→` turn. Drag the picture to look around, or click it to step toward that spot. The address, mini map, history and share link follow you.
- **Mystery mode:** hides the location. Place a guess on a world map and score up to 5,000 points.
- **More:** a slideshow, history (`K` / `J`), saved views kept in your browser, permalinks and sharing. Press `?` in the app for all shortcuts.

## Running it

It's plain HTML, CSS and JavaScript with no build step. It needs to be served over HTTP, because it doesn't work opened as a `file://` page.

```powershell
python -m http.server 8765
```

Then open <http://localhost:8765>.

Or with Docker (Caddy on port 4993):

```powershell
docker build -t wanderdrop .
docker run --rm -p 4993:4993 wanderdrop
```

After editing the code, bump the `?v=` numbers in `index.html` so browsers fetch the new files instead of cached ones.

## Tech notes

- **No API key by default.**
  - Panoramas are found with Google's Street View service loaded without a key, which is unofficial. Google has tolerated it so far, but it may limit it at any time.
  - Imagery is shown in Google's free embedded viewer.
  - Maps use Leaflet with OpenStreetMap tiles.
- **Optional key:** a Maps JavaScript API key, added via the **Key** button or in `config.js`, switches to Google's full viewer. That enables Look around and fuller tracking. Google generally requires a billing account for a key.
- **Free-viewer workarounds:**
  - The embedded viewer can't report where you look, so the page handles dragging itself. It turns the picture in perspective, with a few extra views of the spot loaded underneath to fill the edges, then reopens the viewer facing the new way.
  - The likely next step is preloaded, so walking tends to feel immediate.
  - These extra views use more data and memory than a single view.
- **Data sources:**
  - [Photon](https://photon.komoot.io) and [Nominatim](https://nominatim.openstreetmap.org): city search and boundaries.
  - [Overpass](https://overpass-api.de) and Wikipedia: nearby sights.
  - [OSRM](https://routing.openstreetmap.de): walking routes.
  - [OpenFreeMap](https://openfreemap.org): building outlines for choosing views.
  - Natural Earth and world-atlas: borders.
- **Top spots data:** `data/topspots.json` holds the top places per country, ranked by how many Wikipedia language editions cover them, with a chosen view for each. It isn't in the repo (`data/` and `*.json` are ignored), so Top spots tends to fail on a fresh clone until it's built:
  1. Run `python tools/build_topspots.py` to build the lists from Wikidata. It takes about half an hour and can resume.
  2. Optionally, add the views: open `tools/build_topviews.html?build=1` on the local server, download the results, and merge them with `python tools/merge_topviews.py topviews.json`. Hand fixes go in `tools/topview_overrides.json`.
- **Layout:** `index.html`, `css/style.css`, and ES modules in `js/`. `app.js` holds the UI and viewer, `search.js` random locations, `city.js` cities, `sights.js` sights and routes, `viewpoint.js` view finding, and `recommend.js` the Recommend list.

## License

GPL-3.0. Imagery © Google; map data © OpenStreetMap contributors; some sights from Wikipedia; borders from Natural Earth.
