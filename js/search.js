// Random Street View search strategies: by country, inside a map area, and inside a city.
import { COUNTRIES } from './countries.js';
import { loadWorld, placesInBounds, placesInCountry } from './data.js';
import { inCity, probePOIs, samplePoint } from './city.js';
import { clamp, distance, gaussian, geomContains, inBBox, offset, pick, randomInBBox, randomInGeom, sample, weightedPick, wrapLng } from './geo.js';

let G;
let sv;

export function initSearch(maps) {
  G = maps;
  sv = new G.StreetViewService();
}

function acceptable(data, opts) {
  if (!data?.location?.pano) return false;
  if (!opts.indoor) {
    // Skip user-contributed photo spheres and dead-end single shots.
    if (data.copyright && !/google/i.test(data.copyright)) return false;
    if (!data.links || data.links.length === 0) return false;
  }
  return true;
}

/** Nearest acceptable panorama within `radius` metres, or null. */
export async function panoNear(lat, lng, radius, opts = {}) {
  const req = { location: { lat, lng }, radius: Math.round(radius), preference: G.StreetViewPreference.NEAREST };
  if (G.StreetViewSource?.GOOGLE) {
    req.sources = opts.indoor ? [G.StreetViewSource.GOOGLE] : [G.StreetViewSource.GOOGLE, G.StreetViewSource.OUTDOOR];
  } else {
    req.source = opts.indoor ? G.StreetViewSource.DEFAULT : G.StreetViewSource.OUTDOOR;
  }
  try {
    const { data } = await sv.getPanorama(req);
    return acceptable(data, opts) ? data : null;
  } catch {
    return null;
  }
}

export async function panoById(pano) {
  try {
    const { data } = await sv.getPanorama({ pano });
    return data;
  } catch {
    return null;
  }
}

const latLngOf = (data) => ({ lat: data.location.latLng.lat(), lng: data.location.latLng.lng() });

/** Run async tasks concurrently; resolve with the first non-null result (or null). */
function firstOf(tasks) {
  return new Promise((resolve) => {
    let pending = tasks.length;
    let done = false;
    if (!pending) return resolve(null);
    for (const t of tasks) {
      Promise.resolve()
        .then(t)
        .then((v) => {
          if (v && !done) {
            done = true;
            resolve(v);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (--pending === 0 && !done) resolve(null);
        });
    }
  });
}

function nearPlace(place) {
  // Bigger places get a wider spread so you are not always dropped on the main square.
  const sigma = clamp(250 + 3 * Math.sqrt(place.pop), 300, 6000);
  return offset(place.lat, place.lng, gaussian() * sigma, gaussian() * sigma);
}

const placeWeight = (p) => Math.sqrt(p.pop);

const isSmall = (b) => (b[2] - b[0]) * (b[3] - b[1]) < 0.5;

function inCountryParts(parts, lat, lng) {
  return parts.some((e) => {
    if (geomContains(e.geometry, lng, lat)) return true;
    if (e.exact) return false;
    // Tiny countries: 1:50m borders are coarse, so allow a very small margin around the bbox.
    const b = e.bbox;
    return isSmall(b) && inBBox([b[0] - 0.004, b[1] - 0.004, b[2] + 0.004, b[3] + 0.004], lng, lat);
  });
}

/** Random panorama inside one of the given countries. */
export async function findInCountries(ids, opts, token) {
  const world = await loadWorld();
  const usable = ids.filter((id) => world.byId.has(id));
  if (!usable.length) return null;

  for (let round = 0; round < 9 && !token.cancelled; round++) {
    const tasks = Array.from({ length: 4 }, () => async () => {
      const id = pick(usable);
      const parts = world.byId.get(id);
      const seeds = COUNTRIES.find((c) => c.id === id)?.seeds;
      if (seeds) {
        const [sLat, sLng] = pick(seeds);
        const p = offset(sLat, sLng, gaussian() * 300, gaussian() * 300);
        const data = await panoNear(p.lat, p.lng, 3000, opts);
        return data ? { data, countryId: id } : null;
      }
      // Urban mode — and the fallback for sparse countries — starts from a populated place.
      if (opts.urban || round >= 5) {
        const places = await placesInCountry(id).catch(() => []);
        if (places.length) {
          const p = nearPlace(weightedPick(places, placeWeight));
          const data = await panoNear(p.lat, p.lng, opts.urban ? 300 : 3000, opts);
          if (data && inCountryParts(parts, ...Object.values(latLngOf(data)))) return { data, countryId: id };
          return null;
        }
      }
      const part = weightedPick(parts, (e) => (e.bbox[2] - e.bbox[0]) * (e.bbox[3] - e.bbox[1]) + 0.01);
      const pt = randomInGeom(part.geometry, part.bbox) || randomInBBox(part.bbox);
      pt.lng = wrapLng(pt.lng); // shapes joined up across the date line can reach past 180°
      let radius = round < 2 ? 5000 : round < 4 ? 25000 : 60000;
      if (isSmall(part.bbox)) radius = Math.min(radius, 400 + round * 200);
      const data = await panoNear(pt.lat, pt.lng, radius, opts);
      if (data && inCountryParts(parts, ...Object.values(latLngOf(data)))) return { data, countryId: id };
      return null;
    });
    const found = await firstOf(tasks);
    if (found) return found;
  }
  return null;
}

/** Random panorama inside a lat/lng box chosen on the map ({s, w, n, e}). */
export async function findInArea(b, opts, token) {
  const diag = distance({ lat: b.s, lng: b.w }, { lat: b.n, lng: b.e });
  const radius = clamp(diag / 12, 80, 50000);
  const inside = (lat, lng) =>
    lat >= b.s && lat <= b.n && (b.w <= b.e ? lng >= b.w && lng <= b.e : lng >= b.w || lng <= b.e);
  const places = opts.urban ? await placesInBounds(b).catch(() => []) : [];

  for (let round = 0; round < 8 && !token.cancelled; round++) {
    const tasks = Array.from({ length: 4 }, () => async () => {
      let p;
      if (places.length) p = nearPlace(weightedPick(places, placeWeight));
      else {
        const e = b.w <= b.e ? b.e : b.e + 360;
        p = randomInBBox([b.w, b.s, e, b.n]);
        if (p.lng > 180) p.lng -= 360;
      }
      const data = await panoNear(p.lat, p.lng, places.length ? 300 : radius * (1 + round / 2), opts);
      if (data && inside(...Object.values(latLngOf(data)))) return { data };
      return null;
    });
    const found = await firstOf(tasks);
    if (found) return found;
  }
  return null;
}

/**
 * Random *urban* panorama inside a city.
 * 1. Pick a centre-weighted random point inside the city boundary.
 * 2. Ask OpenStreetMap (Nominatim) for shops/amenities around it — a hit means the spot is urban.
 * 3. Jump to the nearest official outdoor Street View next to one of those amenities.
 * Found amenities are pooled per city, so later drops are faster. If the POI service is
 * unavailable, it falls back to a tighter centre-weighted search.
 */
export async function findInCity(city, opts, token, onStep = () => {}) {
  let probeErrors = 0;
  let seedsTried = 0;
  for (let attempt = 0; attempt < 6 && !token.cancelled; attempt++) {
    let seeds = [];
    const poolReady = city.pool.length >= 30;
    if (city.warm && city.pool.length >= 4) {
      // A city remembered from an earlier visit: start from streets known to be busy, no lookup needed.
      city.warm = false;
      seeds = sample(city.pool, 4);
    } else if ((poolReady && Math.random() < 0.5) || (probeErrors >= 2 && city.pool.length)) {
      seeds = sample(city.pool, 4);
    } else if (probeErrors < 2) {
      onStep(attempt === 0 ? 'Scouting streets' : 'Looking for busier streets');
      try {
        seeds = sample(await probePOIs(city, samplePoint(city)), 4);
      } catch {
        probeErrors++;
      }
      // Quiet spot (or lookup failed): reuse amenities found earlier rather than wait for another lookup.
      if (!seeds.length && city.pool.length) seeds = sample(city.pool, 4);
    } else break;
    if (token.cancelled) return null;
    if (!seeds.length) continue;

    onStep('Checking Street View coverage');
    seedsTried += seeds.length;
    const found = await firstOf(
      seeds.map((s) => async () => {
        const j = offset(s.lat, s.lng, gaussian() * 40, gaussian() * 40);
        const data = await panoNear(j.lat, j.lng, 120, opts);
        if (data && inCity(city, ...Object.values(latLngOf(data)))) return { data, urbanSeed: true };
        return null;
      }),
    );
    if (found) return found;
    // Plenty of shops but never any imagery: Google most likely doesn't cover this city.
    if (seedsTried >= 12) break;
  }

  // Fallback: no POI data — stay close to the centre, where cities are densest.
  onStep('Searching near the centre');
  const rounds = seedsTried >= 12 ? 2 : 6;
  for (let round = 0; round < rounds && !token.cancelled; round++) {
    const found = await firstOf(
      Array.from({ length: 4 }, () => async () => {
        const p = samplePoint(city, city.sigma * 0.6);
        const data = await panoNear(p.lat, p.lng, 150 + round * 150, opts);
        if (data && inCity(city, ...Object.values(latLngOf(data)))) return { data, urbanSeed: false };
        return null;
      }),
    );
    if (found) return found;
  }
  return null;
}
