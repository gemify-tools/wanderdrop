// Lazily loaded world datasets (served from public CDNs, no keys needed).
import { COUNTRIES } from './countries.js';
import { geomBBox, geomContains, inBBox, unwrapAntimeridian } from './geo.js';

const WORLD_URL = 'https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/countries-50m.json';
const TOPOJSON_URL = 'https://cdn.jsdelivr.net/npm/topojson-client@3.1.0/+esm';
const PLACES_URL =
  'https://cdn.jsdelivr.net/gh/nvkelso/natural-earth-vector@v5.1.2/geojson/ne_10m_populated_places_simple.geojson';

let worldPromise = null;
let placesPromise = null;
const placesByCountry = new Map();

async function getJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} while loading ${url}`);
  return res.json();
}

/** Country polygons, grouped by ISO numeric id. */
export function loadWorld() {
  worldPromise ??= (async () => {
    const [topo, topojson] = await Promise.all([getJSON(WORLD_URL), import(TOPOJSON_URL)]);
    const fc = topojson.feature(topo, topo.objects.countries);
    const byId = new Map();
    const all = [];
    for (const f of fc.features) {
      if (!f.geometry) continue;
      unwrapAntimeridian(f.geometry);
      const entry = { id: f.id, name: f.properties.name, geometry: f.geometry, bbox: geomBBox(f.geometry) };
      all.push(entry);
      if (f.id) {
        if (!byId.has(f.id)) byId.set(f.id, []);
        byId.get(f.id).push(entry);
      }
    }
    for (const c of COUNTRIES) {
      if (!c.shape) continue;
      const geometry = { type: 'Polygon', coordinates: [c.shape] };
      const entry = { id: c.id, name: c.name, geometry, bbox: geomBBox(geometry), exact: true };
      byId.set(c.id, [entry]);
      const i = all.findIndex((x) => x.id === c.id);
      if (i >= 0) all[i] = entry;
      else all.push(entry);
    }
    return { byId, all };
  })();
  worldPromise.catch(() => (worldPromise = null));
  return worldPromise;
}

/** ~7,300 populated places worldwide (Natural Earth), used for the Urban option. */
export function loadPlaces() {
  placesPromise ??= getJSON(PLACES_URL).then((j) =>
    j.features.map((f) => ({
      lng: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1],
      pop: Math.max(f.properties.pop_max || 0, 2000),
      name: f.properties.name,
      country: f.properties.adm0name,
      iso2: f.properties.iso_a2,
    })),
  );
  placesPromise.catch(() => (placesPromise = null));
  return placesPromise;
}

export async function placesInCountry(id) {
  if (placesByCountry.has(id)) return placesByCountry.get(id);
  const [places, world] = await Promise.all([loadPlaces(), loadWorld()]);
  const parts = world.byId.get(id) || [];
  const iso2 = COUNTRIES.find((c) => c.id === id)?.iso2;
  const list = places.filter(
    (p) => (iso2 && p.iso2 === iso2) || parts.some((e) => inBBox(e.bbox, p.lng, p.lat) && geomContains(e.geometry, p.lng, p.lat)),
  );
  placesByCountry.set(id, list);
  return list;
}

export async function placesInBounds(b) {
  const places = await loadPlaces();
  const crosses = b.w > b.e;
  return places.filter(
    (p) => p.lat >= b.s && p.lat <= b.n && (crosses ? p.lng >= b.w || p.lng <= b.e : p.lng >= b.w && p.lng <= b.e),
  );
}

/** Which country contains a point (null when at sea / unknown). */
export async function countryAt(lat, lng) {
  const world = await loadWorld();
  for (const e of world.all) {
    if (inBBox(e.bbox, lng, lat) && geomContains(e.geometry, lng, lat)) return e;
  }
  return null;
}
