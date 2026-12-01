// City lookup: Photon (search-as-you-type) + Nominatim (boundaries and nearby points of interest).
// Both are free OpenStreetMap services. Nominatim allows at most 1 request/second, so every
// Nominatim call goes through a small queue that spaces requests ~1.1 s apart.
import { bboxArea, clamp, distance, gaussian, geomArea, geomBBox, geomContains, isAreal, offset, pick, randomInBBox } from './geo.js';

const PHOTON = 'https://photon.komoot.io/api/';
const NOMINATIM = 'https://nominatim.openstreetmap.org';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastNominatim = 0;
let queue = Promise.resolve();

function nominatim(path, params) {
  const run = async () => {
    const wait = lastNominatim + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    lastNominatim = Date.now();
    const qs = new URLSearchParams({ format: 'jsonv2', 'accept-language': 'en', ...params });
    const res = await fetch(`${NOMINATIM}/${path}?${qs}`);
    if (!res.ok) throw new Error(`Nominatim responded ${res.status}`);
    return res.json();
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

// Kinds of places that tend to mean a busy, built-up street.
const PHOTON_POI_TAGS = ['amenity:restaurant', 'amenity:cafe', 'amenity:bank', 'amenity:pharmacy', 'shop:supermarket', 'tourism:hotel', 'amenity:bar', 'amenity:fast_food', 'shop:bakery', 'shop:clothes'];

/**
 * Shops and amenities within ~1 km of a point, from Photon. Unlike Nominatim it has no one-request-a-second
 * rule, so a newly typed city can be probed straight away, while its boundary is still being looked up.
 */
export async function photonPOIs(lat, lng, signal) {
  const params = new URLSearchParams({ lat: lat.toFixed(5), lon: lng.toFixed(5), limit: '25', radius: '1', osm_tag: pick(PHOTON_POI_TAGS) });
  const res = await fetch(`${PHOTON.replace('/api/', '/reverse')}?${params}`, { signal });
  if (!res.ok) throw new Error(`Photon responded ${res.status}`);
  const json = await res.json();
  return (json.features || []).map((f) => ({ lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] }));
}

/** Autocomplete suggestions for a city name. */
export async function suggestCities(q, signal) {
  const params = new URLSearchParams({ q, limit: '10', lang: 'en' });
  for (const layer of ['city', 'district', 'locality']) params.append('layer', layer);
  const res = await fetch(`${PHOTON}?${params}`, { signal });
  if (!res.ok) throw new Error(`Photon responded ${res.status}`);
  const json = await res.json();
  const seen = new Set();
  const out = [];
  for (const f of json.features || []) {
    const p = f.properties || {};
    if (!p.name) continue;
    const key = [p.name, p.state, p.country].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: p.name,
      state: p.state || p.county || '',
      country: p.country || '',
      countryCode: (p.countrycode || '').toUpperCase(),
      kind: p.osm_value || p.type || '',
      osmType: p.osm_type,
      osmId: p.osm_id,
      lat: f.geometry.coordinates[1],
      lng: f.geometry.coordinates[0],
      extent: p.extent, // [minLon, maxLat, maxLon, minLat]
    });
    if (out.length >= 7) break;
  }
  return out;
}

const NAMED_PLACE_RANK = (r) => r >= 12 && r <= 22;

/** Turn a suggestion (or free text) into a city object with a boundary polygon. */
export async function resolveCity(input) {
  let hit = null;
  const params = { polygon_geojson: 1, polygon_threshold: 0.0005, addressdetails: 1 };

  if (typeof input === 'object' && input.osmType && input.osmId) {
    const arr = await nominatim('lookup', { osm_ids: `${input.osmType}${input.osmId}`, ...params });
    hit = arr[0] || null;
  }
  if (!hit || !isAreal(hit.geojson)) {
    const q = typeof input === 'string' ? input : [input.name, input.state, input.country].filter(Boolean).join(', ');
    let arr = await nominatim('search', { q, limit: 6, ...params });
    // With a known position (e.g. a random pick), prefer the same-named place that contains it or is nearest.
    if (typeof input === 'object' && Number.isFinite(input.lat) && Number.isFinite(input.lng)) {
      const far = (x) => (isAreal(x.geojson) && geomContains(x.geojson, input.lng, input.lat) ? 0 : distance(input, { lat: Number(x.lat), lng: Number(x.lon) }));
      arr = arr.filter((x) => far(x) < 60000).sort((a, b) => far(a) - far(b));
    }
    const areal = arr.find((x) => isAreal(x.geojson) && NAMED_PLACE_RANK(x.place_rank)) || arr.find((x) => isAreal(x.geojson));
    hit = areal || hit || arr[0] || null;
  }
  if (!hit) {
    if (typeof input === 'object') return buildFromSuggestion(input);
    return null;
  }
  return buildCity(hit, typeof input === 'object' ? input : null);
}

function buildCity(hit, suggestion) {
  const geom = isAreal(hit.geojson) ? hit.geojson : null;
  const bb = hit.boundingbox.map(Number); // [s, n, w, e]
  let bbox = geom ? geomBBox(geom) : [bb[2], bb[0], bb[3], bb[1]];
  const a = hit.address || {};
  const name = hit.name || suggestion?.name || hit.display_name.split(',')[0];
  const country = a.country || suggestion?.country || '';
  const state = a.state || a.region || a.province || suggestion?.state || '';
  let center = { lat: Number(hit.lat), lng: Number(hit.lon) };
  if (geom && !geomContains(geom, center.lng, center.lat) && suggestion) center = { lat: suggestion.lat, lng: suggestion.lng };

  let area = geom ? geomArea(geom) : bboxArea(bbox);
  if (!geom && area < 4e6) {
    // A bare point: assume a modest town-sized area around it.
    const r = /city/.test(hit.type || hit.addresstype || '') ? 6000 : 2500;
    area = Math.PI * r * r;
    const sw = offset(center.lat, center.lng, -r, -r), ne = offset(center.lat, center.lng, r, r);
    bbox = [sw.lng, sw.lat, ne.lng, ne.lat];
  }
  const eqRadius = Math.sqrt(area / Math.PI);
  return {
    name,
    state,
    country,
    countryCode: (a.country_code || suggestion?.countryCode || '').toUpperCase(),
    label: [name, state !== name ? state : '', country].filter(Boolean).join(', '),
    osm: hit.osm_type && hit.osm_id ? `${hit.osm_type[0].toUpperCase()}${hit.osm_id}` : null,
    center,
    geom,
    bbox,
    areaKm2: area / 1e6,
    sigma: clamp(eqRadius * 0.4, 450, 7000),
    pool: [],
  };
}

function buildFromSuggestion(s) {
  const e = s.extent;
  const hit = {
    lat: s.lat,
    lon: s.lng,
    name: s.name,
    type: s.kind,
    display_name: s.name,
    boundingbox: e ? [e[3], e[1], e[0], e[2]] : [s.lat, s.lat, s.lng, s.lng],
    address: { country: s.country, state: s.state, country_code: s.countryCode },
  };
  return buildCity(hit, s);
}

export function inCity(city, lat, lng) {
  if (city.geom) return geomContains(city.geom, lng, lat);
  return distance(city.center, { lat, lng }) < city.sigma * 3;
}

/** Centre-weighted random point inside the city boundary. */
export function samplePoint(city, sigma = city.sigma) {
  for (let i = 0; i < 300; i++) {
    const p = offset(city.center.lat, city.center.lng, gaussian() * sigma, gaussian() * sigma);
    if (inCity(city, p.lat, p.lng)) return p;
  }
  for (let i = 0; i < 3000; i++) {
    const p = randomInBBox(city.bbox);
    if (inCity(city, p.lat, p.lng)) return p;
  }
  return { ...city.center };
}

// Common, well-tagged OSM amenities: if several exist near a spot, the spot is urban.
const POI_TYPES = ['restaurant', 'cafe', 'bank', 'pharmacy', 'supermarket', 'hotel', 'bar', 'fast food', 'bakery', 'school', 'post office'];

/** Look up shops/amenities in a ~1.2 km box around a point. Results are added to the city's pool. */
export async function probePOIs(city, p, halfSize = 600) {
  const sw = offset(p.lat, p.lng, -halfSize, -halfSize);
  const ne = offset(p.lat, p.lng, halfSize, halfSize);
  const arr = await nominatim('search', {
    q: pick(POI_TYPES),
    viewbox: `${sw.lng},${ne.lat},${ne.lng},${sw.lat}`,
    bounded: 1,
    limit: 40,
  });
  const pts = arr.map((x) => ({ lat: Number(x.lat), lng: Number(x.lon) })).filter((q) => inCity(city, q.lat, q.lng));
  city.pool.push(...pts);
  if (city.pool.length > 600) city.pool.splice(0, city.pool.length - 600);
  return pts;
}
