// Finding a Street View panorama that shows a sight, rather than the one nearest its map point (which often stands
// right against the building, inside it, in a car park, or faces a wall).
//
// Building outlines and heights around the sight come from OpenStreetMap, via OpenFreeMap's free vector tiles.
// Panoramas are sampled on rings around the sight, at distances that suit its size and kind, and scored on: standing
// outside it, a distance that frames it, a clear line of sight (no other building between the camera and the
// sight), and being on a street rather than indoors. The camera then faces the middle of the sight, tilted up for
// tall ones. It is a heuristic, so the chosen view tends to show the sight, not always.
import { panoNear } from './search.js';
import { bearing, clamp, distance, offset } from './geo.js';

const TILEJSON = 'https://tiles.openfreemap.org/planet';
const Z = 14;

// Sights that are areas or landscapes rather than buildings: stand as close as Street View allows.
const AREA_KINDS = new Set([
  'National park', 'Archaeological site', 'Park', 'Beach', 'Waterfall', 'Dam', 'Zoo', 'Botanical garden',
  'Amusement park', 'Historic site', 'Square',
]);
// Small things on their own (no building outline): frame them from close by.
const SMALL_KINDS = new Set(['Statue', 'Monument', 'Memorial', 'Triumphal arch']);
const TALL_KINDS = new Set(['Skyscraper', 'Observation tower', 'Tower']);
// Typical heights in metres, for the camera tilt when the map has none.
const HEIGHT = {
  Skyscraper: 220, 'Observation tower': 150, Tower: 60, Lighthouse: 30, Cathedral: 55, Basilica: 50, Church: 30,
  Mosque: 35, Castle: 30, Palace: 25, 'Opera house': 30, 'Triumphal arch': 35, Statue: 15, Monument: 18, Bridge: 25,
};

/**
 * The kind of a sight as one of the names above. Lists elsewhere describe kinds in their own words ("Cathedral in
 * Seville", "Historic tower", "Theme park"), so those are matched by keyword.
 */
export function kindOf(text = '') {
  if (AREA_KINDS.has(text) || SMALL_KINDS.has(text) || TALL_KINDS.has(text) || HEIGHT[text]) return text;
  const t = text.toLowerCase();
  const rules = [
    [/national park|nature reserve|forest|mountain|volcano|island|lake|valley|canyon|glacier/, 'National park'],
    [/archaeolog|ruins?\b|excavation/, 'Archaeological site'],
    [/waterfall|\bfalls\b/, 'Waterfall'],
    [/beach/, 'Beach'],
    [/\bdam\b/, 'Dam'],
    [/\bzoo\b|aquarium|safari/, 'Zoo'],
    [/botanic|garden/, 'Botanical garden'],
    [/theme park|amusement/, 'Amusement park'],
    [/\bpark\b/, 'Park'],
    [/square|plaza|piazza|viewpoint/, 'Square'],
    [/skyscraper|high-rise/, 'Skyscraper'],
    [/observation|tv tower|television tower/, 'Observation tower'],
    [/tower|minaret|belfry/, 'Tower'],
    [/lighthouse/, 'Lighthouse'],
    [/statue/, 'Statue'],
    [/bridge/, 'Bridge'],
    [/arch\b|triumphal|city gate|\bgate\b/, 'Triumphal arch'],
    [/monument|memorial|obelisk|column/, 'Monument'],
    [/cathedral/, 'Cathedral'],
    [/basilica/, 'Basilica'],
    [/church|chapel|abbey|monastery/, 'Church'],
    [/mosque/, 'Mosque'],
    [/castle|fort/, 'Castle'],
    [/palace/, 'Palace'],
    [/opera|theatre|theater/, 'Opera house'],
  ];
  return rules.find(([re]) => re.test(t))?.[1] || '';
}

const K = 110540; // metres per degree of latitude (approximately)
const RAD = Math.PI / 180;

/* ---------------------------------------------------------------- vector tiles (Mapbox Vector Tile format) */
let tileUrl = null;
const tileCache = new Map(); // "x/y" -> Promise of the decoded layers, for a few recent tiles

function tileTemplate() {
  tileUrl ??= fetch(TILEJSON)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((j) => j.tiles[0])
    .catch((e) => {
      tileUrl = null;
      throw e;
    });
  return tileUrl;
}

/** A minimal protobuf reader: enough for vector tiles. */
function reader(buf) {
  let pos = 0;
  const varint = () => {
    let v = 0;
    let shift = 0;
    for (;;) {
      const b = buf[pos++];
      v += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return v;
      shift += 7;
    }
  };
  return {
    more: () => pos < buf.length,
    key: () => {
      const k = varint();
      return [Math.floor(k / 8), k & 7];
    },
    varint,
    bytes: () => {
      const n = varint();
      const out = buf.subarray(pos, pos + n);
      pos += n;
      return out;
    },
    float: () => {
      const v = new DataView(buf.buffer, buf.byteOffset + pos, 4).getFloat32(0, true);
      pos += 4;
      return v;
    },
    double: () => {
      const v = new DataView(buf.buffer, buf.byteOffset + pos, 8).getFloat64(0, true);
      pos += 8;
      return v;
    },
    skip: (type) => {
      if (type === 0) varint();
      else if (type === 1) pos += 8;
      else if (type === 2) pos += varint();
      else if (type === 5) pos += 4;
    },
  };
}
const utf8 = new TextDecoder();
const zigzag = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);
function packed(bytes) {
  const r = reader(bytes);
  const out = [];
  while (r.more()) out.push(r.varint());
  return out;
}

function decodeValue(bytes) {
  const v = reader(bytes);
  let val = null;
  while (v.more()) {
    const [f, type] = v.key();
    if (f === 1) val = utf8.decode(v.bytes());
    else if (f === 2) val = v.float();
    else if (f === 3) val = v.double();
    else if (f === 4 || f === 5) val = v.varint();
    else if (f === 6) val = zigzag(v.varint());
    else if (f === 7) val = Boolean(v.varint());
    else v.skip(type);
  }
  return val;
}

/** Decode the wanted layers of one tile into features: { type, tags, geom (commands), extent }. */
function decodeTile(buf, wanted) {
  const layers = {};
  const t = reader(buf);
  while (t.more()) {
    const [field, type] = t.key();
    if (field !== 3) {
      t.skip(type);
      continue;
    }
    const l = reader(t.bytes());
    const layer = { name: '', extent: 4096, keys: [], values: [], features: [] };
    while (l.more()) {
      const [f, ty] = l.key();
      if (f === 1) layer.name = utf8.decode(l.bytes());
      else if (f === 2) layer.features.push(l.bytes());
      else if (f === 3) layer.keys.push(utf8.decode(l.bytes()));
      else if (f === 4) layer.values.push(decodeValue(l.bytes()));
      else if (f === 5) layer.extent = l.varint();
      else l.skip(ty);
    }
    if (!wanted.includes(layer.name)) continue;
    layers[layer.name] = layer.features.map((bytes) => {
      const fr = reader(bytes);
      const feat = { type: 0, tags: {}, geom: [], extent: layer.extent };
      while (fr.more()) {
        const [f, ty] = fr.key();
        if (f === 2) {
          const tg = packed(fr.bytes());
          for (let i = 0; i + 1 < tg.length; i += 2) feat.tags[layer.keys[tg[i]]] = layer.values[tg[i + 1]];
        } else if (f === 3) feat.type = fr.varint();
        else if (f === 4) feat.geom = packed(fr.bytes());
        else fr.skip(ty);
      }
      return feat;
    });
  }
  return layers;
}

/** Geometry commands to rings (or single points) in tile units. */
function geometry(cmds) {
  const rings = [];
  let ring = null;
  let x = 0;
  let y = 0;
  for (let i = 0; i < cmds.length; ) {
    const c = cmds[i++];
    const id = c & 7;
    const count = c >> 3;
    if (id === 7) {
      if (ring?.length) ring.push(ring[0]);
      continue;
    }
    for (let k = 0; k < count; k++) {
      x += zigzag(cmds[i++]);
      y += zigzag(cmds[i++]);
      if (id === 1) rings.push((ring = [[x, y]]));
      else ring.push([x, y]);
    }
  }
  return rings;
}

function loadTile(tx, ty) {
  const key = `${tx}/${ty}`;
  if (!tileCache.has(key)) {
    const p = tileTemplate()
      .then((tpl) => fetch(tpl.replace('{z}', Z).replace('{x}', tx).replace('{y}', ty)))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((b) => decodeTile(new Uint8Array(b), ['building', 'poi']));
    p.catch(() => tileCache.delete(key));
    tileCache.set(key, p);
    if (tileCache.size > 12) tileCache.delete(tileCache.keys().next().value);
  }
  return tileCache.get(key);
}

const ringArea = (r) => {
  let a = 0;
  for (let i = 1; i < r.length; i++) a += r[i - 1][0] * r[i][1] - r[i][0] * r[i - 1][1];
  return a / 2;
};

/**
 * Buildings (outlines in local metres, with heights) and named map labels within about `r` metres of a point,
 * from the vector tiles that cover it.
 */
export async function outlinesAround(lat, lng, { r = 220 } = {}) {
  const n = 2 ** Z;
  const tileX = (lo) => ((lo + 180) / 360) * n;
  const tileY = (la) => ((1 - Math.log(Math.tan(la * RAD) + 1 / Math.cos(la * RAD)) / Math.PI) / 2) * n;
  const dy = r / K;
  const kx = 111320 * Math.cos(lat * RAD);
  const dx = r / kx;
  const xs = [Math.floor(tileX(lng - dx)), Math.floor(tileX(lng + dx))];
  const ys = [Math.floor(tileY(lat + dy)), Math.floor(tileY(lat - dy))];
  const polys = [];
  const pois = [];
  const far = (box) => box[2] < -r * 1.3 || box[0] > r * 1.3 || box[3] < -r * 1.3 || box[1] > r * 1.3;
  const jobs = [];
  for (let tx = xs[0]; tx <= xs[1]; tx++)
    for (let ty = ys[0]; ty <= ys[1]; ty++)
      jobs.push(
        loadTile(tx, ty).then((layers) => {
          const local = (ext) => ([gx, gy]) => {
            const lo = ((tx + gx / ext) / n) * 360 - 180;
            const la = Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + gy / ext)) / n))) / RAD;
            return [(lo - lng) * kx, (la - lat) * K];
          };
          for (const f of layers.building || []) {
            if (f.type !== 3) continue;
            const conv = local(f.extent);
            let current = null;
            for (const ring of geometry(f.geom)) {
              if (ring.length < 4) continue;
              const pts = ring.map(conv);
              // Outer rings wind one way and holes (courtyards) the other.
              if (ringArea(ring) > 0 || !current) {
                const bx = pts.map((p) => p[0]);
                const by = pts.map((p) => p[1]);
                const box = [Math.min(...bx), Math.min(...by), Math.max(...bx), Math.max(...by)];
                current = far(box) ? null : { pts, holes: [], box, height: Number(f.tags.render_height) || 0 };
                if (current) polys.push(current);
              } else current.holes.push(pts);
            }
          }
          for (const f of layers.poi || []) {
            const g = geometry(f.geom)[0]?.[0];
            if (!g || !f.tags.name) continue;
            const [x, y] = local(f.extent)(g);
            if (Math.abs(x) < r && Math.abs(y) < r) pois.push({ x, y, names: [f.tags.name, f.tags['name:en'], f.tags['name:latin']] });
          }
        }),
      );
  await Promise.all(jobs);
  return { polys, pois, toXY: (p) => [(p.lng - lng) * kx, (p.lat - lat) * K] };
}

/* ---------------------------------------------------------------- geometry helpers (local metres) */
function inRing(p, [x, y]) {
  let hit = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if (p[i][1] > y !== p[j][1] > y && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) hit = !hit;
  }
  return hit;
}

function inside(poly, xy) {
  const [x0, y0, x1, y1] = poly.box;
  if (xy[0] < x0 || xy[0] > x1 || xy[1] < y0 || xy[1] > y1) return false;
  return inRing(poly.pts, xy) && !poly.holes.some((h) => inRing(h, xy));
}

/** Where segment a-b crosses segment c-d, as a fraction along a-b, or -1. */
function crossAt(a, b, c, d) {
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = d[0] - c[0];
  const sy = d[1] - c[1];
  const den = rx * sy - ry * sx;
  if (!den) return -1;
  const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / den;
  const u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / den;
  return t > 0 && t < 1 && u > 0 && u < 1 ? t : -1;
}

/**
 * Does a building (other than the ones skipped) hide point b, seen from a? A building in between only hides it when
 * it rises above the sight line from the camera (about 2.5 m up) to `top` metres up at b, so tall sights can be
 * seen over lower roofs.
 */
function blocked(a, b, polys, skip, top) {
  const bx0 = Math.min(a[0], b[0]);
  const by0 = Math.min(a[1], b[1]);
  const bx1 = Math.max(a[0], b[0]);
  const by1 = Math.max(a[1], b[1]);
  for (const poly of polys) {
    if (skip.has(poly)) continue;
    const [x0, y0, x1, y1] = poly.box;
    if (x1 < bx0 || x0 > bx1 || y1 < by0 || y0 > by1) continue;
    const p = poly.pts;
    const h = poly.height || 10;
    for (let i = 1; i < p.length; i++) {
      const t = crossAt(a, b, p[i - 1], p[i]);
      if (t >= 0 && h > 2.5 + (top - 2.5) * t) return true;
    }
  }
  return false;
}

function centroid(poly) {
  const p = poly.pts.slice(0, -1);
  return [p.reduce((s, q) => s + q[0], 0) / p.length, p.reduce((s, q) => s + q[1], 0) / p.length];
}

// Words that name a kind of place rather than this place, so they don't count as a name match.
const GENERIC = new Set(
  'museum museo musee church chiesa eglise iglesia kirche cathedral catedral cattedrale palace palazzo palais palacio castle castello chateau castillo schloss burg national park parque parco tower torre tour temple templo mosque masjid monastery basilica bridge ponte pont puente gallery galleria square piazza plaza place saint sainte santa santo chapel abbey memorial monument house garden gardens jardin royal grand great old new city state'.split(' '),
);
const words = (s) =>
  new Set(
    (s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '') // accents
      .replace(/[^\p{L}\p{N} ]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !GENERIC.has(w)),
  );

/**
 * The outline of the sight itself: the building holding a map label with the sight's name; otherwise the building
 * containing its point; otherwise the biggest building right next to it (the point can sit just outside the outline).
 */
function footprintOf(name, { polys, pois }) {
  const want = words(name);
  const area = (p) => (p.box[2] - p.box[0]) * (p.box[3] - p.box[1]);
  const label = pois
    .filter((p) => p.names.some((n) => n && [...words(n)].some((w) => want.has(w))))
    .sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y))[0];
  if (label && Math.hypot(label.x, label.y) < 150) {
    const holder = polys.filter((p) => inside(p, [label.x, label.y])).sort((a, b) => area(b) - area(a))[0];
    if (holder) return holder;
  }
  // The smallest outline around the point that is not a whole district (big palaces reach a few hundred metres).
  const around = polys.filter((p) => inside(p, [0, 0]) && area(p) < 700 * 700).sort((a, b) => area(a) - area(b));
  if (around.length) return around[0];
  const boxDist = (p) => Math.hypot(Math.max(p.box[0], 0, -p.box[2]), Math.max(p.box[1], 0, -p.box[3]));
  return polys.filter((p) => boxDist(p) < 20 && area(p) > 400).sort((a, b) => area(b) - area(a))[0] || null;
}

/* ---------------------------------------------------------------- a quick look at the imagery */
// Google's keyless thumbnail service returns a small still of any view, and its pixels can be read. Two cheap checks
// on the best few candidates catch what the map can't: indoor imagery (no sky above) and trees hiding the sight.
async function pixels(pano, heading, pitch, w = 96, h = 64) {
  const url =
    'https://streetviewpixels-pa.googleapis.com/v1/thumbnail?cb_client=maps_sv.tactile' +
    `&w=${w}&h=${h}&panoid=${encodeURIComponent(pano)}&yaw=${Math.round(heading)}&pitch=${-Math.round(pitch)}`;
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bmp = await createImageBitmap(await res.blob());
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  return ctx.getImageData(0, 0, bmp.width, bmp.height);
}

/** Share of pixels in a region that pass a test. */
function share({ data, width, height }, test, [x0, y0, x1, y1] = [0, 0, 1, 1]) {
  let n = 0;
  let hit = 0;
  for (let y = Math.floor(y0 * height); y < y1 * height; y++)
    for (let x = Math.floor(x0 * width); x < x1 * width; x++) {
      const i = (y * width + x) * 4;
      n++;
      if (test(data[i], data[i + 1], data[i + 2])) hit++;
    }
  return n ? hit / n : 0;
}
// Daylight sky (blue, grey or white) is bright with blue at least matching red; ceilings and tunnels rarely are.
const isSky = (r, g, b) => r + g + b > 420 && b >= r - 8 && Math.max(r, g, b) - Math.min(r, g, b) < 110;
// Leaves: green leads, not too bright.
const isLeaf = (r, g, b) => g > r + 6 && g >= b - 4 && r + g + b < 480 && Math.max(r, g, b) - Math.min(r, g, b) > 18;

/** How a view looks: is there sky overhead, and how much of the middle is foliage? Null if the stills can't load. */
async function lookAt(data, heading, pitch) {
  try {
    const [up, ahead] = await Promise.all([
      pixels(data.location.pano, heading, 60, 64, 48),
      pixels(data.location.pano, heading, pitch),
    ]);
    return { sky: share(up, isSky), leaves: share(ahead, isLeaf, [0.25, 0.1, 0.75, 0.75]) };
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------- choosing the panorama */
const latLngOf = (d) => ({ lat: d.location.latLng.lat(), lng: d.location.latLng.lng() });

/** Distinct panoramas found around a point on rings of the given radii. */
async function panosOnRings(lat, lng, radii, n = 8) {
  const probes = [panoNear(lat, lng, Math.max(25, radii[0] * 0.5), {})];
  for (const r of radii)
    for (let i = 0; i < n; i++) {
      const a = ((i + (r === radii[1] ? 0.5 : 0)) / n) * 2 * Math.PI;
      const p = offset(lat, lng, Math.sin(a) * r, Math.cos(a) * r);
      probes.push(panoNear(p.lat, p.lng, Math.max(15, r * 0.35), {}));
    }
  const seen = new Map();
  for (const d of await Promise.all(probes)) if (d && !seen.has(d.location.pano)) seen.set(d.location.pano, d);
  return [...seen.values()];
}

/**
 * Pick a panorama that shows a sight. `sight` is { name, lat, lng, kind }.
 * Resolves to { data, heading, pitch, why } or null when no Street View is found nearby.
 * `lookAtBest` is how many of the best candidates get a look at their imagery, and `leafWeight` how hard foliage counts
 * against them; raising both helps with sights hidden by street trees, at the cost of more image requests.
 */
export async function findView(sight, { outlines = true, lookAtBest = 5, leafWeight = 3 } = {}) {
  const { lat, lng, name = '' } = sight;
  const kind = kindOf(sight.kind);
  if (AREA_KINDS.has(kind)) return areaView(sight);

  // Outlines are optional: without them, views are still framed by distance, just without the line-of-sight check.
  const map = outlines ? await outlinesAround(lat, lng).catch(() => null) : null;
  const polys = map?.polys || [];
  const foot = map ? footprintOf(name, map) : null;
  let aim = foot ? centroid(foot) : [0, 0];
  if (Math.hypot(aim[0], aim[1]) > 150) aim = [0, 0]; // a mismatched outline: trust the sight's own point
  const size = foot ? Math.hypot(foot.box[2] - foot.box[0], foot.box[3] - foot.box[1]) : 0;
  let ideal = foot ? clamp(size * 0.45 + 30, 35, 160) : SMALL_KINDS.has(kind) ? 35 : 70;
  if (TALL_KINDS.has(kind)) ideal = clamp(Math.max(ideal, 180), 180, 350);
  const kx = 111320 * Math.cos(lat * RAD);
  const aimLL = { lat: lat + aim[1] / K, lng: lng + aim[0] / kx };

  const cands = await panosOnRings(aimLL.lat, aimLL.lng, [ideal * 0.55, ideal, ideal * 1.6]);
  if (!cands.length) return areaView(sight); // nothing close: fall back to the nearest Street View further out

  // Points of the sight to keep in view: its middle and corners spread around its outline.
  const targets = [aim];
  if (foot) {
    const p = foot.pts;
    const step = Math.max(1, Math.floor(p.length / 6));
    for (let i = 0; i < p.length - 1; i += step) targets.push(p[i]);
  }
  const containingAim = new Set(polys.filter((p) => inside(p, aim)));
  if (foot) containingAim.add(foot);
  // The map's height for the outline, unless the sight is a tower and the outline found is clearly lower than one.
  let height = foot?.height > 3 ? foot.height : HEIGHT[kind] || 18;
  if (TALL_KINDS.has(kind)) height = Math.max(height, HEIGHT[kind]);

  const scored = [];
  for (const data of cands) {
    const ll = latLngOf(data);
    const xy = [(ll.lng - lng) * kx, (ll.lat - lat) * K];
    if (foot && inside(foot, xy)) continue; // inside the sight itself
    // Inside another building (a shop, an arcade, a station): Google's indoor imagery can slip through.
    if (polys.some((p) => !containingAim.has(p) && inside(p, xy))) continue;
    const d = Math.hypot(xy[0] - aim[0], xy[1] - aim[1]);
    let score = -1.2 * Math.abs(Math.log(Math.max(d, 5) / ideal));
    if (d < 15) score -= 3;
    if (map) {
      const skip = new Set(containingAim);
      const seen = targets.filter((t) => !blocked(xy, t, polys, skip, height * 0.5)).length;
      score += (2.5 * seen) / targets.length;
      if (!blocked(xy, aim, polys, skip, height * 0.7)) score += 1; // the middle of the sight matters most
    }
    // Street-level panoramas come with an address; indoor ones (shops, halls) and most trails don't.
    if (data.location.description) score += 1.5;
    if (Number(String(data.imageDate || '').slice(0, 4)) >= 2015) score += 0.15;
    const pitch = clamp(Math.atan2(height * 0.45, Math.max(d, 10)) / RAD, 0, 32);
    scored.push({ data, score, d, heading: bearing(ll, aimLL), pitch: Math.round(pitch) });
  }
  // Look at the best few: drop indoor ones (no sky overhead) and mark down views mostly hidden by trees.
  const top = scored.sort((a, b) => b.score - a.score).slice(0, lookAtBest);
  const looks = await Promise.all(top.map((c) => lookAt(c.data, c.heading, c.pitch)));
  let best = null;
  top.forEach((c, i) => {
    const look = looks[i];
    if (look && look.sky < 0.12) return; // indoors, in a tunnel, or under a roof
    const total = c.score - (look ? leafWeight * look.leaves : 0);
    if (!best || total > best.total) best = { ...c, total, look };
  });
  if (!best) return areaView(sight);
  return {
    data: best.data,
    heading: best.heading,
    pitch: best.pitch,
    why: {
      outline: Boolean(foot), height: Math.round(height), ideal: Math.round(ideal), d: Math.round(best.d),
      score: +best.total.toFixed(2), sky: best.look && +best.look.sky.toFixed(2), leaves: best.look && +best.look.leaves.toFixed(2),
      cands: cands.length, map: Boolean(map),
    },
  };
}

/** Landscapes and big areas: the nearest Street View, facing the sight's point when it is not right there. */
async function areaView(sight) {
  const { lat, lng } = sight;
  let data = null;
  const near = (await panosOnRings(lat, lng, [60, 150], 8)).sort((a, b) => distance(latLngOf(a), sight) - distance(latLngOf(b), sight));
  // The nearest one that is outdoors (sky overhead), looking at the closest few.
  const looks = await Promise.all(near.slice(0, 4).map((d) => lookAt(d, 0, 0)));
  data = near.slice(0, 4).find((d, i) => !looks[i] || looks[i].sky >= 0.12) || null;
  for (const r of [400, 1000, 2500, 5000]) {
    if (data) break;
    data = await panoNear(lat, lng, r, {});
  }
  if (!data) return null;
  const ll = latLngOf(data);
  const d = distance(ll, sight);
  const links = (data.links || []).filter((l) => typeof l.heading === 'number');
  const heading = d > 25 ? bearing(ll, sight) : links.length ? links[0].heading : 0;
  return { data, heading, pitch: d > 25 && d < 300 ? 4 : 0 };
}
