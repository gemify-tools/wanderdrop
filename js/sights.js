// Tourist attractions near a point, from OpenStreetMap (Overpass API), with Wikipedia as a fallback.
import { distance } from './geo.js';

export const SIGHT_RADIUS = 3219; // 2 miles, in metres

/** Filter chips for the sights list: [id, label]. */
export const SIGHT_CATEGORIES = [
  ['landmarks', 'Landmarks'],
  ['museums', 'Museums'],
  ['history', 'Historic'],
  ['worship', 'Religious'],
  ['outdoors', 'Parks & views'],
  ['family', 'Zoos & fun'],
];
const CAT_OF_KIND = {
  Museum: 'museums', Gallery: 'museums',
  Attraction: 'landmarks', Monument: 'landmarks', 'Historic tower': 'landmarks', 'City gate': 'landmarks',
  Castle: 'history', Palace: 'history', Fort: 'history', Ruins: 'history', 'Archaeological site': 'history', 'Historic mansion': 'history',
  Cathedral: 'worship', Basilica: 'worship', Church: 'worship', Mosque: 'worship', Temple: 'worship', Shrine: 'worship', Synagogue: 'worship',
  Park: 'outdoors', Garden: 'outdoors', Viewpoint: 'outdoors',
  Zoo: 'family', Aquarium: 'family', 'Theme park': 'family',
};
function catOfText(text) {
  if (/museum|gallery/i.test(text)) return 'museums';
  if (/church|cathedral|basilica|mosque|temple|shrine|synagogue|pagoda/i.test(text)) return 'worship';
  if (/zoo|aquarium|theme park/i.test(text)) return 'family';
  if (/park|garden|viewpoint|observatory/i.test(text)) return 'outdoors';
  if (/castle|palace|fort|ruins|archaeolog|mausoleum|cemetery/i.test(text)) return 'history';
  return 'landmarks';
}
const MAX_ITEMS = 40;

// Public Overpass instances; both are queried and the first good answer wins.
const OVERPASS = ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass-api.de/api/interpreter'];

// label, icon, weight (higher tends to mean a bigger draw)
const TOURISM = {
  museum: ['Museum', '🏛️', 3],
  gallery: ['Gallery', '🖼️', 0.5],
  viewpoint: ['Viewpoint', '🔭', 2],
  zoo: ['Zoo', '🦁', 3],
  aquarium: ['Aquarium', '🐠', 3],
  theme_park: ['Theme park', '🎢', 3],
  attraction: ['Attraction', '⭐', 2.5],
};
const HISTORIC = {
  castle: ['Castle', '🏰', 3.5],
  palace: ['Palace', '👑', 3.5],
  fort: ['Fort', '🏯', 2.5],
  monument: ['Monument', '🗿', 2],
  ruins: ['Ruins', '🏚️', 2],
  archaeological_site: ['Archaeological site', '🏺', 2],
  city_gate: ['City gate', '🚪', 2],
  tower: ['Historic tower', '🗼', 2],
};
const WORSHIP = {
  cathedral: ['Cathedral', '⛪', 2.5],
  basilica: ['Basilica', '⛪', 2.5],
  church: ['Church', '⛪', 1],
  mosque: ['Mosque', '🕌', 2.5],
  temple: ['Temple', '🛕', 2.5],
  shrine: ['Shrine', '⛩️', 2.5],
  synagogue: ['Synagogue', '🕍', 1.5],
};
const MANSION = ['Historic mansion', '🏛️', 1.5];
const LEISURE = { park: ['Park', '🌳', 2], garden: ['Garden', '🌷', 2] };

function overpassQuery(lat, lng, r) {
  // A bounding box is far quicker for Overpass than an (around:…) filter; distances are checked afterwards.
  const dLat = r / 111320;
  const dLng = r / (111320 * Math.cos((lat * Math.PI) / 180));
  const f = (n) => n.toFixed(5);
  const bbox = [f(lat - dLat), f(lng - dLng), f(lat + dLat), f(lng + dLng)].join(',');
  // Galleries, monuments, ruins and towers only when they have a Wikidata entry: without one they are
  // mostly commercial galleries and small plaques, which would crowd out the real sights.
  return `[out:json][timeout:30][bbox:${bbox}];(
nwr[tourism~"^(attraction|museum|viewpoint|zoo|theme_park|aquarium)$"][name];
nwr[tourism=gallery][wikidata];
nwr[historic~"^(castle|palace|fort|archaeological_site)$"][name];
nwr[historic~"^(monument|ruins|city_gate|tower)$"][wikidata];
nwr[amenity=place_of_worship][wikidata][building~"^(cathedral|basilica|church|mosque|temple|shrine|synagogue)$"];
nwr[leisure~"^(park|garden)$"][wikidata];
);out center tags 3000;`;
}

function classify(t) {
  if (t.amenity === 'place_of_worship' && WORSHIP[t.building]) return WORSHIP[t.building];
  if (t.tourism && t.tourism !== 'attraction' && TOURISM[t.tourism]) return TOURISM[t.tourism];
  if (t.historic === 'castle' && /palace/.test(t.castle_type || '')) return HISTORIC.palace;
  if (t.historic === 'castle' && /stately|manor/.test(t.castle_type || '')) return MANSION;
  if (HISTORIC[t.historic]) return HISTORIC[t.historic];
  if (t.tourism === 'attraction') return TOURISM.attraction;
  if (LEISURE[t.leisure]) return LEISURE[t.leisure];
  return null;
}

/** Score, de-duplicate and trim a raw list of sights. */
function rank(source, origin, r) {
  const items = source.map((s) => ({ ...s }));
  for (const s of items) {
    s.dist = distance(origin, s);
    // Famous places tend to carry their name in many languages, which makes a handy popularity signal.
    s.score = s.weight + (s.notable ? 3 : 0) + Math.min(4, s.langs / 10) + (s.alsoAttraction ? 1 : 0) - (1.5 * s.dist) / r;
  }
  items.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const s of items) {
    if (s.dist > r) continue;
    const key = s.name.toLowerCase();
    if (kept.some((k) => k.name.toLowerCase() === key && distance(k, s) < 500)) continue;
    kept.push(s);
    if (kept.length >= MAX_ITEMS) break;
  }
  return kept;
}

async function fetchJSON(url, init, signal, ms) {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  signal?.addEventListener('abort', stop);
  const timer = setTimeout(stop, ms);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

async function fromOverpass(lat, lng, r, signal) {
  const body = new URLSearchParams({ data: overpassQuery(lat, lng, r) });
  const race = new AbortController();
  signal?.addEventListener('abort', () => race.abort());
  const json = await Promise.any(OVERPASS.map((url) => fetchJSON(url, { method: 'POST', body }, race.signal, 30000)));
  race.abort(); // stop the slower mirror
  const out = [];
  for (const el of json.elements || []) {
    const t = el.tags || {};
    const c = el.center || el;
    const kind = classify(t);
    if (!kind || !t.name || typeof c.lat !== 'number') continue;
    const name = t['name:en'] || t.name;
    out.push({
      name,
      local: name !== t.name ? t.name : '',
      kind: kind[0],
      icon: kind[1],
      weight: kind[2],
      cat: CAT_OF_KIND[kind[0]] || 'landmarks',
      notable: Boolean(t.wikidata || t.wikipedia),
      langs: Object.keys(t).filter((k) => k.startsWith('name:')).length,
      alsoAttraction: t.tourism === 'attraction' && kind !== TOURISM.attraction,
      lat: c.lat,
      lng: c.lon,
      source: 'osm',
    });
  }
  return out;
}

// Wikipedia articles near the point whose short description sounds like a sight.
const SIGHT_WORDS =
  /\b(museum|gallery|monument|memorial|cathedral|church|basilica|mosque|temple|shrine|synagogue|palace|castle|fort(ress)?|tower|park|garden|square|plaza|bridge|statue|sculpture|fountain|arch|gate|theat(re|er)|opera|concert hall|skyscraper|landmark|zoo|aquarium|market|ruins|archaeological|stadium|library|observatory|viewpoint|lighthouse|mausoleum|cemetery|pagoda|attraction)\b/i;
const NOT_A_SIGHT = /\b(former|defunct|demolished|list of|shooting|crash|attack|bombing|station|school|company|organi[sz]ation|hotel|restaurant)\b/i;

async function fromWikipedia(lat, lng, r, signal) {
  const p = new URLSearchParams({
    action: 'query',
    format: 'json',
    origin: '*',
    generator: 'geosearch',
    ggscoord: `${lat}|${lng}`,
    ggsradius: String(Math.min(10000, r)),
    ggslimit: '200',
    prop: 'coordinates|description',
    colimit: 'max',
  });
  const json = await fetchJSON(`https://en.wikipedia.org/w/api.php?${p}`, {}, signal, 15000);
  const out = [];
  for (const page of Object.values(json.query?.pages || {})) {
    const c = page.coordinates?.[0];
    const desc = page.description || '';
    if (!c || !SIGHT_WORDS.test(desc) || NOT_A_SIGHT.test(desc) || NOT_A_SIGHT.test(page.title)) continue;
    out.push({
      name: page.title,
      local: '',
      kind: desc.charAt(0).toUpperCase() + desc.slice(1),
      icon: '📖',
      cat: catOfText(desc),
      weight: 2,
      notable: true,
      langs: 0,
      alsoAttraction: false,
      lat: c.lat,
      lng: c.lon,
      source: 'wikipedia',
    });
  }
  return out;
}

/**
 * Sights within `r` metres of a point, ranked roughly by how much of a draw they tend to be.
 * Returns { items, source } — source is 'osm' or 'wikipedia'.
 */
/* ---- Area cache: one OpenStreetMap query covers ~5.5 km around a drop, so later drops nearby (in the
   same visit or a later one) can be answered from it at once. Kept in memory and in this browser. */
const AREA_RADIUS = 5500;
const CACHE_KEY = 'wanderdrop.sightsAreas';
const CACHE_DAYS = 14;
let areas = (() => {
  try {
    const list = JSON.parse(localStorage.getItem(CACHE_KEY)) || [];
    return list.filter((a) => Date.now() - a.t < CACHE_DAYS * 864e5);
  } catch {
    return [];
  }
})();
const STORED = ['name', 'local', 'kind', 'icon', 'weight', 'cat', 'notable', 'langs', 'alsoAttraction', 'lat', 'lng', 'source'];
function rememberArea(lat, lng, r, items) {
  const slim = items.map((s) => Object.fromEntries(STORED.map((k) => [k, s[k]])));
  areas = [{ lat, lng, r, t: Date.now(), items: slim }, ...areas.filter((a) => distance(a, { lat, lng }) > 1000)].slice(0, 4);
  for (let keep = areas.length; keep > 0; keep--) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(areas.slice(0, keep)));
      break;
    } catch {
      /* storage full: keep fewer areas */
    }
  }
}

/**
 * Sights within `r` metres of a point, ranked roughly by how much of a draw they tend to be.
 * Returns { items, source } — source is 'osm' or 'wikipedia'.
 * `onPreview` gets a quick first list (from cached areas or Wikipedia) while OpenStreetMap is still answering.
 */
export async function findSights(lat, lng, signal, { onPreview, r = SIGHT_RADIUS } = {}) {
  const origin = { lat, lng };
  // 1. A cached area that covers the whole circle answers straight away.
  const full = areas.find((a) => distance(a, origin) + r <= a.r);
  if (full) return { items: rank(full.items, origin, r), source: 'osm', cached: true };

  // 2. Quick preview: whatever cached areas cover of the circle, else nearby Wikipedia articles.
  let done = false;
  const partial = areas.filter((a) => distance(a, origin) < a.r + r).flatMap((a) => a.items);
  const wiki = fromWikipedia(lat, lng, r, signal).catch(() => []);
  if (onPreview) {
    if (partial.length) onPreview({ items: rank(partial, origin, r), source: 'osm' });
    else wiki.then((items) => !done && items.length && onPreview({ items: rank(items, origin, r), source: 'wikipedia' }));
  }

  // 3. OpenStreetMap over a wider area (cached for later drops); a smaller retry if that times out.
  for (const radius of [AREA_RADIUS, r]) {
    try {
      const items = await fromOverpass(lat, lng, radius, signal);
      done = true;
      if (!items.length) break;
      rememberArea(lat, lng, radius, items);
      return { items: rank(items, origin, r), source: 'osm' };
    } catch (e) {
      if (signal?.aborted) throw e;
    }
  }
  done = true;
  if (partial.length) return { items: rank(partial, origin, r), source: 'osm' };
  return { items: rank(await wiki, origin, r), source: 'wikipedia' };
}

/** A walking route (OpenStreetMap foot routing by FOSSGIS), as [{lat, lng}…], or null. */
export async function walkingRoute(from, to) {
  const url =
    `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${from.lng.toFixed(6)},${from.lat.toFixed(6)};` +
    `${to.lng.toFixed(6)},${to.lat.toFixed(6)}?overview=full&geometries=geojson`;
  try {
    const json = await fetchJSON(url, {}, null, 15000);
    const coords = json.routes?.[0]?.geometry?.coordinates;
    return coords?.length > 1 ? coords.map(([lng, lat]) => ({ lat, lng })) : null;
  } catch {
    return null;
  }
}

/* ---- Famous places near a point, ranked by how many language editions of Wikipedia cover them (a handy fame
   signal). Used by Top spots for a city or a map area; country lists come pre-built in data/topspots.json.
   Only the ordinary Wikipedia/Wikidata APIs are used, which answer quickly and allow browser requests. */
const FAMOUS_WORDS =
  /\b(museum|gallery|monument|memorial|cathedral|church|basilica|mosque|temple|shrine|synagogue|palace|castle|fort(ress)?|tower|park|garden|square|plaza|bridge|statue|fountain|arch|gate|theat(re|er)|opera|skyscraper|landmark|zoo|aquarium|market|ruins|archaeological|stadium|observatory|lighthouse|mausoleum|pagoda|attraction|waterfall|falls|beach|old town|citadel|abbey|monastery|chapel|pyramid|amphitheatre)\b/i;
const NOT_FAMOUS = /\b(former|defunct|demolished|destroyed|list of|shooting|crash|attack|bombing|station|school|company|organi[sz]ation|hotel|restaurant|football|club|metro|railway|airport|hospital|university|college)\b/i;

/** Famous places within `km` (up to 10) of a point: [{ name, lat, lng, links, kind }], best known first. */
export async function famousPlaces({ lat, lng, km = 10 }, signal) {
  const p = new URLSearchParams({
    action: 'query', format: 'json', origin: '*', generator: 'geosearch',
    ggscoord: `${lat}|${lng}`, ggsradius: String(Math.round(Math.min(10, km) * 1000)), ggslimit: '500',
    prop: 'coordinates|pageprops|description', ppprop: 'wikibase_item', colimit: 'max',
  });
  const json = await fetchJSON(`https://en.wikipedia.org/w/api.php?${p}`, {}, signal, 15000);
  const cand = new Map();
  for (const page of Object.values(json.query?.pages || {})) {
    const qid = page.pageprops?.wikibase_item;
    const c = page.coordinates?.[0];
    const desc = page.description || '';
    if (!qid || !c || !FAMOUS_WORDS.test(desc) || NOT_FAMOUS.test(desc) || NOT_FAMOUS.test(page.title)) continue;
    cand.set(qid, { name: page.title, lat: c.lat, lng: c.lon, links: 0, kind: desc.charAt(0).toUpperCase() + desc.slice(1, 60) });
  }
  // Language editions per place, 50 at a time.
  const ids = [...cand.keys()];
  await Promise.all(
    Array.from({ length: Math.ceil(ids.length / 50) }, (_, k) => ids.slice(k * 50, k * 50 + 50)).map(async (batch) => {
      const q = new URLSearchParams({ action: 'wbgetentities', format: 'json', origin: '*', ids: batch.join('|'), props: 'sitelinks' });
      const d = await fetchJSON(`https://www.wikidata.org/w/api.php?${q}`, {}, signal, 15000).catch(() => ({}));
      for (const [id, ent] of Object.entries(d.entities || {})) if (cand.has(id)) cand.get(id).links = Object.keys(ent.sitelinks || {}).length;
    }),
  );
  return [...cand.values()].sort((a, b) => b.links - a.links);
}
