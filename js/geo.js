// Small geometry helpers (no dependencies). Coordinates follow GeoJSON order: [lng, lat].
const DEG = Math.PI / 180;
export const EARTH_R = 6371008.8;

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Standard normal random number (Box–Muller). */
export function gaussian() {
  let u = 0, v = 0;
  while (!u) u = Math.random();
  while (!v) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export const wrapLng = (lng) => ((((lng + 180) % 360) + 360) % 360) - 180;

/** Move a point by dx (east) / dy (north) metres. */
export function offset(lat, lng, dx, dy) {
  return {
    lat: clamp(lat + dy / EARTH_R / DEG, -89.9, 89.9),
    lng: wrapLng(lng + dx / (EARTH_R * Math.cos(lat * DEG)) / DEG),
  };
}

export function distance(a, b) {
  const dLat = (b.lat - a.lat) * DEG;
  const dLng = (b.lng - a.lng) * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * DEG) * Math.cos(b.lat * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial compass bearing from a to b, in degrees (0 = north, 90 = east). */
export function bearing(a, b) {
  const p1 = a.lat * DEG, p2 = b.lat * DEG, dl = (b.lng - a.lng) * DEG;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) / DEG + 360) % 360;
}

/** Signed difference b − a between two headings, in (−180, 180]. */
export function angleDiff(a, b) {
  const d = (((b - a) % 360) + 540) % 360 - 180;
  return d === -180 ? 180 : d;
}

function ringContains(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polygonContainsAt(poly, x, y) {
  if (!poly.length || !ringContains(poly[0], x, y)) return false;
  for (let k = 1; k < poly.length; k++) if (ringContains(poly[k], x, y)) return false;
  return true;
}
function polygonContains(poly, x, y) {
  // A polygon joined up across the date line uses longitudes past 180°, so test the point there too.
  return polygonContainsAt(poly, x, y) || (poly.wraps === true && x < 0 && polygonContainsAt(poly, x + 360, y));
}

/**
 * Join up polygons that cross the date line (180°). Map data stores them with a jump from +180° to −180°,
 * which a point-in-polygon test reads as a band across the whole map — e.g. Russia's far east claiming
 * Iceland. Their western longitudes are shifted by +360° so the shape is continuous. Shapes reaching the
 * poles (Antarctica) are left alone: their ±180° edge is a real edge. Mutates the geometry; returns it.
 */
export function unwrapAntimeridian(g) {
  const polys = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
  for (const poly of polys) {
    const jumps = poly.some((ring) => ring.some((c, i) => i > 0 && Math.abs(c[0] - ring[i - 1][0]) > 180));
    const polar = poly.some((ring) => ring.some((c) => Math.abs(c[1]) > 85));
    if (!jumps || polar) continue;
    for (const ring of poly) for (const c of ring) if (c[0] < 0) c[0] += 360;
    poly.wraps = true;
  }
  return g;
}

export function geomContains(g, lng, lat) {
  if (!g) return false;
  switch (g.type) {
    case 'Feature': return geomContains(g.geometry, lng, lat);
    case 'Polygon': return polygonContains(g.coordinates, lng, lat);
    case 'MultiPolygon': return g.coordinates.some((p) => polygonContains(p, lng, lat));
    case 'GeometryCollection': return g.geometries.some((x) => geomContains(x, lng, lat));
    default: return false;
  }
}

export function isAreal(g) {
  if (!g) return false;
  if (g.type === 'Polygon' || g.type === 'MultiPolygon') return true;
  return g.type === 'GeometryCollection' && g.geometries.some(isAreal);
}

/** [minLng, minLat, maxLng, maxLat] */
export function geomBBox(g) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const visit = (c) => {
    if (typeof c[0] === 'number') {
      if (c[0] < minX) minX = c[0];
      if (c[0] > maxX) maxX = c[0];
      if (c[1] < minY) minY = c[1];
      if (c[1] > maxY) maxY = c[1];
    } else c.forEach(visit);
  };
  const walk = (x) => (x.type === 'GeometryCollection' ? x.geometries.forEach(walk) : visit(x.coordinates));
  walk(g);
  return [minX, minY, maxX, maxY];
}

export const inBBox = (b, lng, lat) =>
  lat >= b[1] && lat <= b[3] && ((lng >= b[0] && lng <= b[2]) || (b[2] > 180 && lng + 360 >= b[0] && lng + 360 <= b[2]));

function ringArea(ring) {
  if (ring.length < 3) return 0;
  const lat0 = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  const kx = EARTH_R * DEG * Math.cos(lat0 * DEG), ky = EARTH_R * DEG;
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j][0] * kx * (ring[i][1] * ky) - ring[i][0] * kx * (ring[j][1] * ky);
  }
  return Math.abs(a) / 2;
}

/** Approximate area in m² (fine for city-sized shapes). */
export function geomArea(g) {
  if (!g) return 0;
  const poly = (p) => Math.max(0, ringArea(p[0]) - p.slice(1).reduce((s, r) => s + ringArea(r), 0));
  switch (g.type) {
    case 'Polygon': return poly(g.coordinates);
    case 'MultiPolygon': return g.coordinates.reduce((s, p) => s + poly(p), 0);
    case 'GeometryCollection': return g.geometries.reduce((s, x) => s + geomArea(x), 0);
    default: return 0;
  }
}

export function bboxArea(b) {
  const w = distance({ lat: (b[1] + b[3]) / 2, lng: b[0] }, { lat: (b[1] + b[3]) / 2, lng: b[2] });
  const h = distance({ lat: b[1], lng: b[0] }, { lat: b[3], lng: b[0] });
  return w * h;
}

/** Area-uniform random point inside a bbox. */
export function randomInBBox(b) {
  const s1 = Math.sin(b[1] * DEG), s2 = Math.sin(b[3] * DEG);
  return {
    lng: b[0] + Math.random() * (b[2] - b[0]),
    lat: Math.asin(s1 + Math.random() * (s2 - s1)) / DEG,
  };
}

export function randomInGeom(g, bbox = geomBBox(g), tries = 4000) {
  for (let i = 0; i < tries; i++) {
    const p = randomInBBox(bbox);
    if (geomContains(g, p.lng, p.lat)) return { lat: p.lat, lng: wrapLng(p.lng) }; // joined-up shapes can pass 180°
  }
  return null;
}

export function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

export function weightedPick(arr, weight) {
  let total = 0;
  for (const x of arr) total += weight(x);
  let r = Math.random() * total;
  for (const x of arr) if ((r -= weight(x)) <= 0) return x;
  return arr[arr.length - 1];
}

export function sample(arr, n) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}
