# Wanderdrop — Random Street View

Press **Drop** and you land on a random Google Street View somewhere in the world. Or search for any city: you land on a random built-up street inside it, with the sights around you listed so you can walk there or jump straight to them. It started out inspired by [MapCrunch](https://www.mapcrunch.com/) and now has its own layout and features.

## The layout

- **Rail** (left side; a bottom bar on phones): the round **Drop** button, then **Filters**, **Modes**, **Share**, **Saved**, **Help** and **Key**.
- **Search card** (top left): one box for any city *or* country, a line saying where the next drop lands (with **Change** and **×** to clear it), and your current location with ‹ › history.
- **Sights** (right): appears after a city drop.
- **Mini map** (bottom left) and the **walking guide** (bottom centre) while you walk to a sight.

## What it does

**Filters are exclusive:** drops use one filter at a time (countries, one city, or a map area), the tab selected in *Filters*. Your picked city and map area are remembered, including across reloads, so switching back restores them. If the City or Map filter is selected but nothing is picked yet, **Drop** asks you to pick one rather than landing anywhere. Clicking the mini map is a manual jump and goes wherever you click.

| Feature | How it works here |
|---|---|
| **Drop** (key `N`) | Random official outdoor Street View inside the active filter |
| **Search box** | Type a country to drop anywhere in it, or a city to explore it; 🎲 picks a random big city that Street View covers |
| **Filters → Countries** | ~110 countries/territories with Street View, grouped by continent with a tick-all box and a count for each; filter as you type; **Select all / Clear / Invert / 🎲 Random 5**; hover a country for **only** |
| **Filters → City** | The city you're exploring, your **recent** cities, and some ideas to try |
| **Filters → Map area** | Frame any area on a map; drops land inside it |
| **Modes** | Built-up areas, Indoors too, Mystery mode, Look around (needs a key), Slideshow, auto-walk speed, miles or kilometres |
| **Top spots** (key `T`) | Steps through the best-known places inside your filter (ticked countries, your city or your map area) with ‹ › (keys `[` `]`), most famous first |
| **Recommend** (key `R`) | Jumps to a stunning place somewhere in the world, from a hand-picked list; press again for another |
| **Mystery mode** | Hides the address and map. **📍 Guess** opens a world map: place a pin, lock it in, and see the distance and points (up to 5,000). The session score shows in *Modes*. With the City filter on, each round (Drop, or Next after a guess) picks a new random city with Street View, and the line under the search box stops naming it |
| **Sights within 2 mi** | After a city drop: attractions nearby, filterable by kind (Landmarks, Museums, Historic, Religious, Parks & views, Zoos & fun) |
| **Walk there / Drop me there** | Walk to a sight along a real walking route, or jump straight to it |
| **Walking with the keys** | `↑` `↓` step, `←` `→` turn, anywhere; drag the picture to look around and `↑` walks that way. The address, map, history and link follow you. Quick presses queue up instead of being dropped, and holding `↑` tends to walk about a step a second |
| **History** | ‹ › in the search card, keys `K` / `J`, and clickable red dots on the mini map |
| **Share** | Permalink (optionally a mystery link), X / Facebook / Reddit, Open in Google Maps, copy coordinates |
| **Saved** | Save views you like; kept in your browser |

Clicking the mini map jumps to the nearest Street View at that spot. Other shortcuts: `/` search, `F` Filters, `M` Modes, `G` guess, `S` stop, `?` help, `Esc` close.

### City drop: how a spot is chosen

1. **Suggestions** come from [Photon](https://photon.komoot.io) as you type (any city, town or district worldwide). Matching countries are listed first.
2. The city's **boundary** comes from [Nominatim](https://nominatim.openstreetmap.org) (OpenStreetMap) and is drawn on the mini map.
3. A random point is picked **inside the boundary**, weighted toward the city's centre. Big administrative areas, such as Chongqing or Tokyo Metropolis, usually reach far into countryside, so the weighting keeps drops in the city itself.
4. **Urban check:** Nominatim is asked for restaurants, cafés, banks, pharmacies, shops and similar places within ~600 m. If it finds some, the area is built up. Wanderdrop then jumps to the nearest official outdoor Street View (within ~120 m) of one of them. The amenities it finds are remembered for that city, so later drops tend to be quicker.
5. If no Street View or amenity data turns up, it falls back to a tighter search near the centre. Cities Google doesn't cover (for example in mainland China) show a message.

Nominatim allows at most one request per second, so the app spaces its requests to respect that.

### Top spots

**Top spots** (the ★ on the rail) shows a bar with ‹ › that drops you at the best-known places inside your filter, most famous first. Each drop opens a view chosen to show the place (see *How a view is chosen* below), and spots without Street View nearby are skipped.

- **Ranking:** how many language editions of Wikipedia cover a place, which is a reasonable sign of how famous it tends to be.
- **Countries:** the top 40 per covered country come ready-made in [`data/topspots.json`](data/topspots.json). For each country, Wikidata's search finds sights of known kinds (museums, castles, cathedrals, towers, monuments, parks and so on); the most linked-to are then ranked by language editions. Ticking several countries merges their lists; ticking none (or all) gives the world's best known.
- **City or map area:** the ready-made spots inside it appear first, then a live lookup of Wikipedia articles nearby adds more within a few seconds. In a Seoul test, the first spot (Changdeokgung Palace) appeared in under a second, and each › took about 0.3 s.
- **Filter changes** rebuild the list; press › to start from the top.

**How a view is chosen.** The Street View nearest a landmark's map point is often right against the building, inside it (a shop or a gallery), or facing the wrong way. [`js/viewpoint.js`](js/viewpoint.js) looks for a better one:
- It reads the building outlines and heights around the place from OpenStreetMap, via [OpenFreeMap](https://openfreemap.org/)'s free vector tiles. It finds the place's own outline from the map label with its name, or the building around its point.
- It samples Street View panoramas on rings around the place, at a distance that suits its size and kind. Big buildings are framed from further back, statues from close by, towers from a few hundred metres.
- Each panorama is scored on standing outside the place, framing distance, a clear line of sight that allows for building heights (so towers can be seen over lower roofs), and being on a street.
- The best five are then checked by looking at Google's still images. A view with no sky overhead is dropped as indoors, and one whose middle is mostly leaves is marked down.
- The camera faces the middle of the place, tilted up for tall ones. Parks, beaches, waterfalls and archaeological sites use the nearest outdoor panorama instead.

Views for the ready-made places were found ahead of time and saved in `data/topspots.json`, so they open in about 0.1 s. That covers 3,250 of the 3,846 places. Another 480 had no Street View within 5 km, mostly remote national parks in countries with thin coverage, and are skipped as before. Another 116 were checked by hand and left out, because no Street View shows them: castles and monasteries deep in forest, villas hidden in parks, private grounds such as Huis ten Bosch, and places where Google's keyless lookup returns nothing nearby (for example two Abu Dhabi towers, and sights in Ukraine, Lebanon, Oman, Bangladesh and Nigeria). Places from the live lookup, and **Drop me there** in the sights list, use the same finder on the spot, which typically takes 1–2 seconds. The next place's view is looked up while you look at the current one.

This is a heuristic, not a hand-checked list like Recommend, so some views may still miss. In a side-by-side check against the old nearest-panorama approach, these improved:
- Eiffel Tower, Musée d'Orsay, Arc de Triomphe, Leaning Tower of Pisa, Milan Cathedral (the façade from the piazza instead of a side wall).
- Statue of Liberty (across the water instead of the pedestal), Empire State Building, the Met (the façade instead of an indoor gallery), Tokyo Skytree and Kiyomizu-dera.

Views still tend to miss for places hidden by trees, indoor-only sights with no indoor Street View, and some large palaces. A miss can be fixed by hand in [`tools/topview_overrides.json`](tools/topview_overrides.json), keyed by country code and place name; the merge step applies it over the build's picks, so a rebuild keeps those fixes. A value of `null` marks a place no Street View shows, and Top spots then leaves it out. About 70 places have a hand-picked view there so far, including the British Museum, Tokyo Tower, Versailles, the Uffizi, the Tower of London, Topkapı Palace, Teide and Namsan Seoul Tower. *David* opens on the marble copy in Piazza della Signoria, since the Accademia has no indoor Street View.

To find likely misses, every saved view of a building, tower or statue was scanned with the finder's still-image checks, flagging views where leaves fill much of the frame or there is no sky overhead. The flagged places were re-searched with `findView(sight, { lookAtBest: 12, leafWeight: 8 })` and the rest picked by eye. Forest castles were then checked one by one: those visible from a road or village (Bourscheid, Gutenberg, Valère, Šariš, Srebrenik) got a view, and the rest were left out. A second scan covered every saved view, parks and other area kinds included, and flagged views with no sky overhead, very dark views, views over 1 km from a building (3 km for an area), and foliage-heavy views; each flagged view was checked by eye. Castles and peaks seen only from afar were found by scoring zoomed stills (the thumbnail service's `thumbfov` parameter) for an open sightline, which is how the Wartburg, Neuschwanstein, Hochosterwitz, Acrocorinth and Paro Taktsang views were found. Google's keyless embed ignores the zoom field, so those distant views appear small in the app. Closed sites open on their entrance where that is all Street View shows. Misses neither scan flagged may still remain. To re-run it, for example after rebuilding the lists, open [`tools/build_topviews.html?build=1`](tools/build_topviews.html) on the local server. It takes about half an hour and remembers its progress in that browser. Then press *Download results* and merge them in with `python tools/merge_topviews.py topviews.json`. `tools/build_topviews.html?compare=FR` shows the old and new views side by side.

To rebuild the country lists, run `python tools/build_topspots.py`. It uses Wikidata's ordinary API, not the query service, which was rate-limited when this was built. It makes one request at a time with pauses (Wikimedia limits bulk requests) and saves progress, so it takes around half an hour and can resume if interrupted.

### Recommend

**Recommend** jumps to a stunning place to visit, picked at random from a list in [`js/recommend.js`](js/recommend.js), with a one-line description. Press it again, or use ‹ ›, for more. The panel starts collapsed to one line; when the description is cut off, the ⌄ button (or a click on the text) expands it, and it tends to stay open for the next places until collapsed again.

The list was assembled from travel round-ups of the world's most beautiful places and Google's own favourite Street Views:
- [Google's 15 favourite Street Views](https://blog.google/products/maps/street-views-15-favorite-street-views/)
- [Google Arts & Culture: Beyond the Bucket List](https://artsandculture.google.com/story/fwVBO3Ujd7ZPLQ)
- [Traveloka: The 20 Most Beautiful Places in the World in 2026](https://www.traveloka.com/en-sg/explore/destination/most-beautiful-places-in-the-world/1008411)
- [WeRoad: The Most Beautiful Places in the World](https://www.weroad.com/blog/the-most-beautiful-places-in-the-world)
- [Live Science: amazing places on Street View](https://www.livescience.com/38636-amazing-places-visit-google-street-view.html)
- [Google's Street View gallery](https://www.google.com/streetview/) and [Treks](https://www.google.com/maps/about/treks/), for curated panoramas

**Each place is a hand-checked view, not a map point.** Opening the Street View nearest a landmark's coordinates often lands in a car park, a tunnel or facing a wall, so each entry stores the exact official panorama to open and the direction and tilt to face. For example, the Eiffel Tower is seen from across the Trocadéro fountains, the Grand Canyon from the rim at Yavapai Point, and Skógafoss from the riverbank at its base. Machu Picchu, the Sheikh Zayed Grand Mosque, Ilulissat and Stewart Island use the panoramas Google itself features. If Google retires a panorama, the app opens the nearest official one at the same spot, facing the same way.

The views were picked by rendering the candidate panoramas around each place and choosing by eye. Places with no Street View that shows the sight were dropped: Oia, Pamukkale's terraces, Neuschwanstein, Positano, the Giant's Causeway, Kinkaku-ji, Hobbiton, Delicate Arch, Haleakalā and Lençóis Maranhenses. Earlier, Salar de Uyuni, Torres del Paine, Perito Moreno, Jökulsárlón, Milford Sound and Ahu Tongariki were dropped for having no coverage at all. That leaves 70 places. Descriptions are our own.

To review or adjust the views, open [`tools/viewpoints.html`](tools/viewpoints.html) on the local server, e.g. http://localhost:8765/tools/viewpoints.html. It shows every view as Google's still image, nine to a page. `?only=3,9` shows chosen places, and `&live=1` uses the live viewer instead. Its console also has `explore(at, look, pitch, radius, step)`, which lists and shows the panoramas around a point facing a target, for finding a better spot.

### Random city and first-drop speed

- **🎲 only picks cities you can see.** Candidates are cities of over 1 million people in countries with Street View coverage. Each is checked for official Street View near its centre before it's picked, and only one that passes is used. The check already finds a view, so that view is shown at once (0.1–0.2 s in tests) while the city's outline loads in the background. If a picked city still fails later, another one is picked quietly, without an error. A city you type yourself may still turn out to have no coverage, and then you get a message. The **Ideas** chips under *Filters → City* were each checked for coverage too.
- **Remembered cities.** After a drop, the city's outline and the busy streets found there are kept in this browser (the last six cities, 30 days). A return visit, or a pick from *Recent*, then tends to drop without looking the city up. In a test, a fresh page load with a remembered Paris started showing the view about 0.3 s after opening, instead of about 1.6 s.
- **Typed cities.** Picking a city from the suggestions now shows a first street within about 0.2–1.5 s (Kyoto 0.3 s, Buenos Aires 0.2 s, Seoul 1.4 s in tests). The first street is found near the centre through [Photon](https://photon.komoot.io), which has no one-request-a-second rule, while the city's outline loads from Nominatim alongside. Text typed and submitted without picking a suggestion uses the best suggestion.
- **Faster start.** Country borders download alongside Google's script rather than after it, and the page opens connections to Google, OpenStreetMap and the data CDN early.

### Sights near where you land

After each city drop, the **Sights** panel lists tourist attractions within 2 miles (3.2 km) of the spot: museums, monuments, castles and palaces, viewpoints, cathedrals and temples, notable parks, zoos and so on. They come from OpenStreetMap through the [Overpass API](https://overpass-api.de), ranked roughly by how famous they tend to be (a Wikipedia link, and how many languages the name is recorded in). If Overpass doesn't answer, nearby Wikipedia articles that sound like sights are used instead.

**Loading speed:** the public Overpass server usually takes 10–20 seconds, whatever the size of the area, so:
- **A quick first list.** It appears within about a second, from nearby Wikipedia articles or from sights already cached for that part of the city. A small "Adding more…" line shows while the full OpenStreetMap list loads, then it replaces the quick list. If a sight is open, it stays open.
- **One query covers ~5.5 km around the drop**, and the result is kept in this browser for up to two weeks (the last four areas, roughly 1 MB). Later drops in the same part of a city, including after a reload, tend to show the full list at once. In a Paris test, the first drop took about 15 s for the full list and the third drop was instant.
- **Galleries, monuments, ruins and towers** are only included when they have a Wikidata entry. This leaves out commercial galleries and small plaques, which used to fill the result limit in dense cities. **Top picks / Nearest** changes the order and the chips filter by kind. Sights also show as orange dots on the mini map; clicking a dot opens that sight.

Click a sight for two choices:

- **📍 Drop me there:** jumps to the closest street-level Street View, facing the sight. Panoramas without a street address, which are often inside or on top of the building, are skipped when a street one is nearby.
- **🧭 Walk there:** a walking guide appears with arrows for each way you can step. A walking route comes from the free OpenStreetMap router at [routing.openstreetmap.de](https://routing.openstreetmap.de), and the **green arrow** follows it (with a straight-line fallback). The centre needle points at the destination, and the mini map shows the route and your trail. The guide says you've arrived once you're within about 30 m, or as close as the streets get.

**Auto-walk** keeps taking the green step until you arrive. Its speed is set in *Modes*:
- **Stroll** shows every panorama.
- **Brisk** (the default) walks up to 3 panoramas per view.
- **Fast** walks up to 6 per view.

At junctions it stops and decides with every branch looked up. It prefers streets it hasn't walked yet on that walk, so it doesn't go round a block. Near the destination it shows every step, so the arrival isn't skipped. In a Paris test, Fast walked 0.68 mi in about 48 seconds.

**Smooth steps without an API key.** Each view is a fresh copy of Google's embedded viewer, so Wanderdrop hides the loading:
- **Preloading:** the step you're most likely to take next (the green arrow when walking to a sight, otherwise straight ahead) loads underneath the current view while you look around. Pressing `↑` or the arrow then tends to show it at once; in tests it took under 0.1 s instead of 2–3 s.
- **Planning ahead:** auto-walk works out its next steps and loads that view while the current one is still on screen.
- **Motion:** stepping forward zooms gently into the old view as it fades into the new one. A step that wasn't preloaded starts easing forward straight away while it loads. These effects are turned off when your system asks for reduced motion.

## Running it

It's plain HTML/CSS/JS with no build step, but it must be served over HTTP (not opened as a `file://`).

```powershell
python -m http.server 8765
```

Then open <http://localhost:8765>.

Python's server doesn't tell browsers when to re-check files, so after editing the code, bump the `?v=` numbers in [`index.html`](index.html) (the stylesheet link and the import map). Browsers then fetch the new files instead of a cached copy.

### On the lab server (wanderdrop.gemify.me)

The hosted copy runs in a small Caddy container on 192.168.0.51, behind the shared proxy, a Cloudflare Tunnel and Cloudflare Access. It listens on port 4993 inside the `apps` Docker network only.

```powershell
powershell -File deploy.ps1
```

This copies `index.html`, `config.js`, `css/`, `js/` and `data/` to `~/apps/wanderdrop/src` and rebuilds the container. `tools/` stays local. The server tells browsers to re-check each file, so the `?v=` bump isn't needed there; it still helps for the local Python server. Permalinks shared with others open only for people the Access policy lets in.

### No API key needed

By default Wanderdrop runs **free, with no key or account**:

- **Finding panoramas:** Google's Street View lookup is loaded without a key. Google currently still answers these lookups.
- **Showing imagery:** panoramas appear in Google's free embedded Street View viewer (the same one behind *Share → Embed a map* on Google Maps). The search card covers the viewer's own address box.
- **Maps:** the mini map, area picker and guess map use Leaflet with OpenStreetMap tiles.

**Caveat:** using Google's lookup without a key is unofficial. Google has tolerated it, but it could limit or block it at any time. If that happens, searches tend to fail with "No Street View found". The embedded viewer itself is a normal public Google feature.

Free-mode limits:
- **Look around** is unavailable, because the embedded viewer can't be rotated from the page.
- **Mystery mode** hides the address, but street names painted on the road may still show. The sights list is hidden in Mystery mode.
- Google's free viewer is sealed off from the page: the page can't read where you walk or look inside it. So the page handles the picture itself:
  - **Dragging** the picture turns the view. The picture turns in perspective with the pointer, and when the pointer rests or is let go the viewer reopens facing the new way (typically about a second later), so **↑** then walks where you're looking. Dragging up or down tilts the view; during the drag the tilt eases off past about 10°, and the full tilt shows once the new view loads.
  - To fill the edges while you drag, the page loads seven extra views of the spot, every 40° around you, a moment after a view settles (not during auto-walk or the slideshow). They turn with the picture underneath it, so a fast drag tends to show the scene rather than black. This uses more data and memory than a single view. Any small gap left shows a plain sky or ground colour.
  - **Clicking** the picture steps toward the spot clicked, and that step is tracked like a key press.
  - The **mouse wheel** still zooms Google's viewer, but the zoom isn't kept when the view reloads.
  - Google's own buttons (right edge) and links (bottom strip) stay clickable; turning with its compass isn't tracked, and the first time that may matter, a short note says so.
- Walk with the **↑ ↓ ← →** keys, the guide's arrows or a click; those steps are tracked.
- A key pressed while the last step is still loading waits its turn, and each step gets a moment (up to about 2.5 s) to show before the next one, so a slow viewer may lag behind the keys but tends not to lose them. The mini map doesn't pan with the arrow keys, so they keep walking after a click on it.

### Optional: Google Maps API key

A **Maps JavaScript API** key switches to Google's full viewer, which enables Look around, hides road labels in Mystery mode, and keeps the map and share link following you even when you walk with Google's own arrows. Google Cloud generally requires a billing account for a key, even within its monthly free usage. To use a key, add it via the **Key** button (it's saved in that browser) or put it in [`config.js`](config.js).

## Files

- [`index.html`](index.html): page layout, rail, drawers and dialogs
- [`css/style.css`](css/style.css): styles (dark theme with a teal accent; the rail becomes a bottom bar on phones)
- [`js/app.js`](js/app.js): UI, history, Filters / Modes / Share drawers, Mystery mode, sharing, saved views, the Street View viewer (free embed or keyed), Leaflet maps, walking
- [`js/search.js`](js/search.js): random-location strategies (countries, map area, city)
- [`js/city.js`](js/city.js): Photon / Nominatim city lookup and urban probing
- [`js/sights.js`](js/sights.js): nearby sights and their categories (Overpass, Wikipedia fallback) and walking routes
- [`js/data.js`](js/data.js): country borders (world-atlas) and populated places (Natural Earth), loaded from jsDelivr
- [`js/geo.js`](js/geo.js): point-in-polygon, distances, bearings, random sampling
- [`js/countries.js`](js/countries.js): country list, continents and flags

## How location picking differs from MapCrunch

- MapCrunch picks locations from its own server-side lists of known points. Wanderdrop has no server: it samples random points inside country borders and asks Google for the nearest panorama. Results are generally similar, but searches in huge, sparsely covered countries (Russia, Canada, Australia) can take a few seconds longer.
- Saved views are personal and kept in your browser, rather than in a shared online gallery.
- "Indoors too" can't be indoor-only (an API limitation), so it adds indoor views to the mix.

Data: imagery © Google; map tiles, boundaries, amenities and sights © OpenStreetMap contributors; walking routes by OSRM on FOSSGIS servers; some sights from Wikipedia; borders and places from Natural Earth.
