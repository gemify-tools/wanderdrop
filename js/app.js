import { COUNTRIES, CONTINENTS, flag } from './countries.js';
import { countryAt, loadPlaces, loadWorld } from './data.js';
import { initSearch, findInArea, findInCity, findInCountries, panoById, panoNear } from './search.js';
import { inCity, photonPOIs, resolveCity, suggestCities } from './city.js';
import { SIGHT_CATEGORIES, famousPlaces, findSights, walkingRoute } from './sights.js';
import { RECOMMENDED } from './recommend.js';
import { findView } from './viewpoint.js';
import { angleDiff, bearing, clamp, distance, gaussian, offset, pick, sample, wrapLng } from './geo.js';

/* ---------------------------------------------------------------- helpers */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`wanderdrop.${k}`);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`wanderdrop.${k}`, JSON.stringify(v));
    } catch {}
  },
};
const fmtDate = (d) => {
  if (!d) return '';
  const [y, m] = String(d).split('-');
  if (!m) return y;
  return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('en', { month: 'short', year: 'numeric' });
};
const round = (n, p = 6) => Number(n.toFixed(p));
const latLngOf = (data) => ({ lat: data.location.latLng.lat(), lng: data.location.latLng.lng() });
const RAD = Math.PI / 180;
/** A distance in the chosen units: miles (feet when close) or kilometres (metres when close). */
function fmtDist(m) {
  if (state.units === 'km') {
    if (m < 1000) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
    const km = m / 1000;
    return `${km < 10 ? km.toFixed(1) : Math.round(km).toLocaleString('en')} km`;
  }
  const mi = m / 1609.344;
  if (mi < 0.2) return `${Math.max(50, Math.round((m * 3.28084) / 50) * 50)} ft`;
  return `${mi < 1 ? mi.toFixed(2) : mi < 10 ? mi.toFixed(1) : Math.round(mi).toLocaleString('en')} mi`;
}
const sightsRadiusLabel = () => (state.units === 'km' ? '3.2 km' : '2 mi');

/* ---------------------------------------------------------------- state */
const state = {
  selected: new Set(store.get('countries', COUNTRIES.map((c) => c.id))),
  opts: {
    urban: store.get('urban', false),
    indoor: store.get('indoor', false),
    stealth: store.get('stealth', false),
    tour: store.get('tour', false),
    auto: store.get('auto', false),
  },
  autoSecs: store.get('autoSecs', 8),
  sightsSort: store.get('sightsSort', 'top'), // 'top' | 'near'
  sightsCat: 'all',
  units: store.get('units', 'mi'), // 'mi' | 'km'
  walkStride: store.get('walkStride', 3), // panoramas per view while auto-walking
  score: { rounds: 0, total: 0, best: Infinity }, // Mystery-mode guesses this session
  mode: 'countries', // 'countries' | 'area' | 'city'
  area: null,
  city: null,
  history: [],
  index: -1,
  search: null,
  ready: false,
  // Free mode (no API key): imagery is shown in Google's free embedded viewer.
  free: true,
};
for (const id of state.selected) if (!COUNTRIES.some((c) => c.id === id)) state.selected.delete(id);

let G; // google.maps
let panorama; // only with an API key
let miniMap, cityLayer, areaRect, currentMarker, sightsLayer, navLayer;
const markers = [];

/* ---------------------------------------------------------------- UI: status & toast */
let toastTimer;
function toast(msg, isError = false, ms = 3500) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function setStatus(text) {
  const s = $('#status');
  if (!text) return (s.hidden = true);
  $('.status-text', s).textContent = text;
  s.hidden = false;
}

/* ---------------------------------------------------------------- maps (Leaflet + free tiles) */
// Standard OpenStreetMap tiles (free with attribution); darkened in CSS to match the page.
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';

function baseMap(el, view = [25, 0], zoom = 1, extra = {}) {
  const map = L.map(el, { worldCopyJump: true, zoomControl: true, attributionControl: true, ...extra }).setView(view, zoom);
  L.tileLayer(TILES, { attribution: TILE_ATTR, maxZoom: 19, className: 'osm-tiles' }).addTo(map);
  map.attributionControl.setPrefix(false);
  return map;
}

function initMiniMap() {
  // No zoom animation: the mini map jumps around a lot, and an interrupted animation can leave markers misplaced.
  // No keyboard panning: the arrow keys walk, even after a click on the map.
  miniMap = baseMap('minimap-canvas', [25, 0], 1, { zoomAnimation: false, markerZoomAnimation: false, keyboard: false });
  currentMarker = L.circleMarker([0, 0], { radius: 7, color: '#ffffff', weight: 2, fillColor: '#22c55e', fillOpacity: 1, interactive: false });
  navLayer = L.layerGroup().addTo(miniMap);
  sightsLayer = L.layerGroup().addTo(miniMap);
  // Click the mini map to jump to the nearest Street View there.
  miniMap.on('click', async (e) => {
    if (!state.ready) return;
    const radius = Math.max(50, Math.min(50000, 40000 / 2 ** (miniMap.getZoom() - 5)));
    setStatus('Jumping there…');
    const data = await panoNear(e.latlng.lat, wrapLng(e.latlng.lng), radius, state.opts);
    setStatus(null);
    if (data) showResult({ data, sights: currentEntry()?.sights });
    else toast('No Street View near that spot — try zooming in.');
  });
}

/* ---------------------------------------------------------------- Google loading */
function apiKey() {
  return (window.WANDERDROP_CONFIG?.googleMapsApiKey || '').trim() || store.get('apiKey', '');
}

function loadGoogleMaps(key) {
  return new Promise((resolve, reject) => {
    window.__wanderdropMapsReady = resolve;
    window.gm_authFailure = () => {
      openKeyDialog('Google rejected this key. Check that the Maps JavaScript API is enabled and the key allows this site’s address — or remove the key to use the free mode.', true);
    };
    const p = new URLSearchParams({ v: 'weekly', loading: 'async', callback: '__wanderdropMapsReady' });
    if (key) p.set('key', key);
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?${p}`;
    s.async = true;
    s.onerror = () => reject(new Error('Could not reach Google Street View.'));
    document.head.appendChild(s);
  });
}

async function boot(key) {
  state.free = !key;
  document.body.classList.toggle('free', state.free);
  applyFreeModeUI();
  // Country borders are needed by country drops and for naming places: fetch them alongside Google's script.
  const world = loadWorld();
  world.catch(() => toast('Could not load country borders — check your connection.', true));
  try {
    setStatus('Loading Street View…');
    await loadGoogleMaps(key);
    await google.maps.importLibrary('streetView');
    G = google.maps;
    if (!state.free) initPanorama();
    initSearch(G);
    state.ready = true;
    $('#go-btn').disabled = false;
    setStatus(null);
    if (!(await openFromHash())) go();
    else if (state.mode === 'city') {
      // Reopened a city view: list its sights too, and show the neighbourhood on the mini map.
      const entry = currentEntry();
      miniMap.setView([entry.lat, entry.lng], 13);
      loadSights(entry);
    }
  } catch (e) {
    setStatus(null);
    toast(`${e.message} Check your connection and reload the page.`, true, 8000);
  }
}

/** With an API key: Google's full JavaScript viewer (tour, hidden road labels, follows you as you walk). */
function initPanorama() {
  panorama = new G.StreetViewPanorama($('#pano'), {
    addressControl: false,
    showRoadLabels: !state.opts.stealth,
    motionTracking: false,
    motionTrackingControl: false,
    fullscreenControl: false,
    enableCloseButton: false,
    zoomControl: true,
    panControl: true,
    linksControl: true,
    clickToGo: true,
    visible: true,
  });
  let syncTimer;
  const sync = () => {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncCurrentEntry, 250);
  };
  panorama.addListener('pano_changed', sync);
  panorama.addListener('pov_changed', sync);
  panorama.addListener('zoom_changed', sync);
  $('#pano').addEventListener('pointerdown', () => (tour.paused = true));
  window.addEventListener('pointerup', () => (tour.paused = false));
}

function applyFreeModeUI() {
  const tourInput = $('#opt-tour');
  tourInput.disabled = state.free;
  tourInput.closest('label').title = state.free
    ? 'Tour needs a Google Maps API key (the free viewer can’t be rotated from the page)'
    : 'Slowly rotate the view';
  $('#key-remove').hidden = !store.get('apiKey', '');
}

/* ---------------------------------------------------------------- searching */
function startSearch() {
  if (state.search) state.search.cancelled = true;
  const token = { cancelled: false };
  state.search = token;
  $('#go-btn').classList.add('busy');
  updateStopButton();
  return token;
}
function endSearch(token) {
  if (state.search === token) state.search = null;
  $('#go-btn').classList.remove('busy');
  setStatus(null);
  updateStopButton();
}
function cancelSearch() {
  if (state.search) {
    state.search.cancelled = true;
    endSearch(state.search);
  }
}

async function go() {
  if (!state.ready) return;
  // Mystery mode is about guessing where on Earth you are, so a city filter would give the answer away:
  // each round picks a new random city with Street View instead (the label under the search box stays hidden).
  if (state.opts.stealth && state.mode === 'city') return freshRandomCity();
  stopAutoTimer();
  const token = startSearch();
  let result = null;
  try {
    if (state.mode === 'city' && !state.city) {
      endSearch(token);
      toast('Pick a city first — search for one at the top, or choose one under Filters → City.');
      openFilters();
      return;
    }
    if (state.mode === 'area' && !state.area) {
      endSearch(token);
      toast('Pick an area on the map first.');
      openAreaPicker();
      return;
    }
    if (state.mode === 'city') {
      if (state.city.pending) {
        setStatus(`Loading ${state.city.pending.name}…`);
        const c = cachedCity(state.city.pending) || (await resolveCity(state.city.pending).catch(() => null));
        if (token.cancelled) return;
        if (!c && state.city.fromDice) {
          endSearch(token);
          return randomCity(); // a random pick should always work: quietly choose another
        }
        if (!c) throw new Error(`Couldn't find “${state.city.pending.name}”.`);
        setCity(c);
      }
      const name = state.city.name;
      setStatus(`Finding a street in ${name}…`);
      result = await findInCity(state.city, state.opts, token, (step) => !token.cancelled && setStatus(`${step} in ${name}…`));
    } else if (state.mode === 'area') {
      setStatus('Searching the selected area…');
      result = await findInArea(state.area, state.opts, token);
    } else {
      const ids = state.selected.size ? [...state.selected] : COUNTRIES.map((c) => c.id);
      if (state.opts.urban) loadPlaces().catch(() => {});
      const label = ids.length === 1 ? COUNTRIES.find((c) => c.id === ids[0])?.name : `${ids.length} countries`;
      setStatus(`Searching ${label}…`);
      result = await findInCountries(ids, state.opts, token);
    }
  } catch (e) {
    if (!token.cancelled) toast(e.message || 'Search failed — please try again.', true);
    endSearch(token);
    return;
  }
  if (token.cancelled) return;
  endSearch(token);
  if (!result && state.mode === 'city' && state.city?.fromDice) {
    // A random pick should always work: quietly choose another city instead of showing an error.
    return randomCity();
  }
  if (!result) {
    toast(
      state.mode === 'city'
        ? `Couldn't find Street View in ${state.city.name} just now — Google may not cover it. Try again or pick another city.`
        : 'No Street View found this time — press Drop to try again.',
      true,
      5000,
    );
    if (state.opts.auto) scheduleAuto();
    return;
  }
  showResult(result);
  if (state.mode === 'city') {
    if (state.city) state.city.fromDice = false;
    dice.tries = 0;
    loadSights(currentEntry());
    rememberCity(state.city);
  }
}

/* ---------------------------------------------------------------- showing a result */
const currentEntry = () => state.history[state.index];

function initialHeading(data) {
  // Look along the street rather than at a wall.
  const links = (data.links || []).filter((l) => typeof l.heading === 'number');
  return links.length ? pick(links).heading : Math.random() * 360;
}

function showResult(result) {
  stopNav();
  const d = result.data;
  // Label the view with the city only when it is actually in it (top spots and recommendations can be elsewhere).
  const at = latLngOf(d);
  const c = state.city;
  const inTheCity =
    state.mode === 'city' && c && !result.elsewhere && (c.pending ? distance(at, c.pending.lat != null ? c.pending : at) < 40000 : inCity(c, at.lat, at.lng));
  const entry = {
    pano: d.location.pano,
    lat: d.location.latLng.lat(),
    lng: d.location.latLng.lng(),
    desc: d.location.description || d.location.shortDescription || '',
    date: d.imageDate || '',
    heading: initialHeading(d),
    pitch: 0,
    zoom: 0,
    city: inTheCity ? c.name : null,
    cityCountry: inTheCity ? c.country : null,
    country: null,
    iso2: null,
    sights: result.sights || null, // the sights list this view belongs to (shared by drops from it)
  };
  if (result.countryId) {
    const c = COUNTRIES.find((x) => x.id === result.countryId);
    if (c) Object.assign(entry, { country: c.name, iso2: c.iso2 });
  }
  state.history.splice(state.index + 1);
  state.history.push(entry);
  state.index = state.history.length - 1;
  addMarker(entry, state.index);
  displayEntry(entry);
  fillCountry(entry);
}

async function fillCountry(entry) {
  if (entry.country) return;
  const hit = await countryAt(entry.lat, entry.lng).catch(() => null);
  if (!hit) return;
  const c = COUNTRIES.find((x) => x.id === hit.id);
  entry.country = c?.name || hit.name;
  entry.iso2 = c?.iso2 || null;
  if (state.history[state.index] === entry) renderInfo();
}

/** Google's public embed viewer: free and keyless. pb fields: pano id, position, heading, pitch, field of view. */
function embedUrl(entry) {
  const fov = 0.7820865974627469 / 2 ** (entry.zoom || 0);
  return (
    'https://www.google.com/maps/embed?pb=' +
    `!4v${Date.now()}!6m8!1m7!1s${encodeURIComponent(entry.pano)}!2m2!1d${entry.lat}!2d${entry.lng}` +
    `!3f${round(entry.heading, 2)}!4f${round(entry.pitch, 2)}!5f${fov}`
  );
}

let frameGen = 0;
let shownFrame = null;
let preloaded = null; // a frame loading the likely next view, underneath the current one
const DRAW_MS = 1200; // time a loaded viewer tends to need to draw its imagery
const viewKey = (v) => `${v.pano}|${Math.round(v.heading)}|${Math.round(v.pitch || 0)}|${v.zoom || 0}`;

/**
 * A viewer frame placed *underneath* the current one. It has to stay visible to the browser, which tends to
 * pause drawing in hidden frames. `frame.ready` resolves once it has loaded and had time to draw.
 */
function makeFrame(view) {
  const frame = document.createElement('iframe');
  frame.title = 'Street View';
  frame.allow = 'fullscreen; accelerometer; gyroscope';
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.dataset.key = viewKey(view);
  frame.dir = { h: view.heading, p: view.pitch || 0 }; // the way it was opened (a drag turns it from there)
  frame.loaded = new Promise((res) => {
    frame.addEventListener('load', res, { once: true });
    setTimeout(res, 7000);
  });
  frame.ready = frame.loaded.then(() => new Promise((res) => setTimeout(res, DRAW_MS)));
  frame.src = embedUrl(view);
  $('#pano').prepend(frame);
  return frame;
}

/** Start loading a view you are likely to step to next, so the step can show it at once. */
function preloadView(view) {
  if (!state.free || !view?.pano) return null;
  if (preloaded?.isConnected && preloaded.dataset.key === viewKey(view)) return preloaded;
  preloaded?.remove();
  preloaded = makeFrame(view);
  return preloaded;
}

/*
 * Drag rig: extra views of the panorama on screen, facing ahead and around it, loaded underneath the picture.
 * While a drag turns the picture, they turn with it (see initDragLook) and fill what the picture no longer covers,
 * instead of black.
 *
 * Each is a tall, narrow frame. The viewer keeps its field of view (about 100°) across the frame's longer side, so a
 * frame as tall as the picture is wide shows the same scale as the picture, reaching further up and down, and its
 * narrow width keeps only about 56° across. That narrowness matters: Chrome stops drawing an embedded frame once
 * any part of it would swing round to the viewer's side, so a frame can only be turned until its edge is about 90°
 * off. A narrow one can be turned about 60°; with the views 40° apart, the screen stays covered.
 */
const RIG_TURNS = [0, -40, 40, -80, 80, -120, 120]; // nearest first
const RIG_HALF = 28; // degrees each side of a rig view's centre
let rig = null; // { pano, h, faces: [{ frame, h, p }] }
let rigTimer;
function dropRig() {
  clearTimeout(rigTimer);
  rig?.faces.forEach((x) => x.frame.remove());
  rig = null;
}
function sizeRig() {
  if (!rig) return;
  const pano = $('#pano');
  const w = pano.clientWidth;
  const h = pano.clientHeight;
  const s = Math.max(w, h); // the frame's height: the longer side, so its scale matches the picture's
  const fw = Math.round(2 * 0.42 * s * Math.tan((RIG_HALF * Math.PI) / 180));
  for (const { frame } of rig.faces) {
    Object.assign(frame.style, { width: `${fw}px`, height: `${s}px`, left: `${(w - fw) / 2}px`, top: `${(h - s) / 2}px` });
  }
}
function buildRig(entry) {
  if (!state.free || !entry?.pano) return;
  const p = entry.pitch || 0;
  if (rig && rig.pano === entry.pano && Math.abs(angleDiff(rig.h, entry.heading)) <= 20 && Math.abs(rig.p - p) <= 5) return;
  dropRig();
  const h = entry.heading;
  const r = (rig = { pano: entry.pano, h, p, faces: [] });
  Object.assign(r, {
    faces: RIG_TURNS.map((t, i) => {
      // All at the view's tilt, so turning them only swings them sideways (they line up, and stay clear of the
      // point where Chrome stops drawing them for longer).
      const view = { ...entry, heading: (((h + t) % 360) + 360) % 360, pitch: p, zoom: 0 };
      const frame = document.createElement('iframe');
      frame.className = 'rig';
      frame.title = 'Street View (for turning)';
      frame.tabIndex = -1;
      frame.setAttribute('aria-hidden', 'true');
      frame.referrerPolicy = 'strict-origin-when-cross-origin';
      $('#pano').prepend(frame);
      const start = () => {
        if (rig !== r) return;
        frame.addEventListener('load', () => setTimeout(() => (frame.rigReady = true), DRAW_MS), { once: true });
        frame.src = embedUrl(view);
      };
      // The three nearest load at once; the rest a moment later, so they don't all compete.
      if (i < 3) start();
      else setTimeout(start, 800);
      return { frame, h: view.heading, p: view.pitch };
    }),
  });
  sizeRig();
}
/** Once a view has stayed on screen a moment, load the rig for it (not while walking on by itself). */
function scheduleRig() {
  clearTimeout(rigTimer);
  rigTimer = setTimeout(() => {
    const entry = currentEntry();
    if (entry && !nav.auto && !nav.busy && !state.opts.auto) buildRig(entry);
  }, 1500);
}

/**
 * Show a view; resolves once it is on screen (true) or was superseded by a newer one (false).
 * `motion`: the view moves forward, so the old one zooms in as it fades into the new one.
 */
function showImagery(entry, { motion = false } = {}) {
  nav.lookedAround = false; // a fresh view faces the way the page knows
  if (state.free) {
    const gen = ++frameGen;
    const key = viewKey(entry);
    if (rig && rig.pano !== entry.pano) dropRig(); // stepped on: the rig showed the old spot
    clearTimeout(rigTimer);
    let frame;
    if (preloaded?.isConnected && preloaded.dataset.key === key) {
      frame = preloaded; // already loading (or drawn) underneath
      preloaded = null;
    } else {
      preloaded?.remove();
      preloaded = null;
      frame = makeFrame(entry);
    }
    const old = shownFrame?.isConnected ? shownFrame : null;
    // While a step is still loading, ease the current view forward so the key press is felt at once.
    if (motion && old) old.classList.add('anticipating');
    return (old ? frame.ready : frame.loaded).then(() => {
      if (gen !== frameGen) {
        frame.remove(); // a newer view was requested meanwhile
        return false;
      }
      for (const f of $$('#pano iframe')) {
        if (f === frame || f === preloaded || f.classList.contains('rig')) continue;
        if (f.classList.contains('front')) {
          // Cross-fade: the old view fades out on top of the new one (zooming in when moving forward).
          f.classList.remove('front', 'anticipating');
          f.classList.add('leaving');
          if (motion) f.classList.add('advancing');
          setTimeout(() => f.remove(), 500);
        } else f.remove();
      }
      frame.classList.add('front');
      shownFrame = frame;
      if (rig && rig.pano !== entry.pano) dropRig();
      scheduleRig();
      return true;
    });
  }
  panorama.setPano(entry.pano);
  panorama.setPov({ heading: entry.heading, pitch: entry.pitch });
  panorama.setZoom(entry.zoom);
  panorama.setVisible(true);
  return Promise.resolve(true);
}

function displayEntry(entry) {
  $('#pano-empty').classList.add('gone');
  showImagery(entry);
  const pos = [entry.lat, entry.lng];
  currentMarker.setLatLng(pos).addTo(miniMap);
  if (state.mode === 'city' && state.city) {
    if (!miniMap.getBounds().contains(pos)) miniMap.panTo(pos);
  } else if (state.mode === 'area') {
    if (!miniMap.getBounds().contains(pos)) miniMap.panTo(pos);
  } else {
    miniMap.setView(pos, Math.max(miniMap.getZoom(), 3));
  }
  refreshMarkers();
  renderInfo();
  renderSights();
  updateHash();
  tour.lastTs = 0;
  if (state.opts.auto) scheduleAuto();
}

function gotoIndex(i) {
  if (i < 0 || i >= state.history.length) return;
  cancelSearch();
  stopNav();
  state.index = i;
  displayEntry(state.history[i]);
}

function syncCurrentEntry() {
  const entry = state.history[state.index];
  if (!entry || !panorama) return;
  const pano = panorama.getPano();
  const loc = panorama.getLocation();
  const pov = panorama.getPov();
  let moved = false;
  if (pano && pano !== entry.pano && loc?.latLng) {
    moved = true;
    entry.pano = pano;
    entry.lat = loc.latLng.lat();
    entry.lng = loc.latLng.lng();
    if (loc.description) entry.desc = loc.description;
    currentMarker.setLatLng([entry.lat, entry.lng]);
    markers[state.index]?.setLatLng([entry.lat, entry.lng]);
    renderInfo();
  }
  entry.heading = pov.heading;
  entry.pitch = pov.pitch;
  entry.zoom = panorama.getZoom() || 0;
  updateHash();
  if (nav.target) {
    // Walking with Google's own arrows (API-key mode): keep the guide in step.
    if (moved) {
      nav.trail.push([entry.lat, entry.lng]);
      drawNavMap();
      renderSights();
      refreshNavData();
    } else renderNav();
  }
}

/* ---------------------------------------------------------------- markers / mini map */
function addMarker(entry, idx) {
  markers.splice(idx).forEach((m) => m.remove());
  const m = L.circleMarker([entry.lat, entry.lng], { radius: 4.5, color: '#1b0a0a', weight: 1, fillColor: '#ef4444', fillOpacity: 0.9 });
  m.on('click', (e) => {
    L.DomEvent.stopPropagation(e);
    gotoIndex(markers.indexOf(m));
  });
  m.addTo(miniMap);
  markers[idx] = m;
}
function refreshMarkers() {
  markers.forEach((m, i) => m.setStyle({ opacity: i === state.index ? 0 : 1, fillOpacity: i === state.index ? 0 : 0.9 }));
  currentMarker.bringToFront();
}
function drawModeOnMap() {
  cityLayer?.remove();
  areaRect?.remove();
  cityLayer = areaRect = null;
  if (state.mode === 'city' && state.city?.bbox && !state.city.pending) {
    if (state.city.geom) {
      cityLayer = L.geoJSON(state.city.geom, {
        style: { color: '#60a5fa', weight: 1.5, fillColor: '#60a5fa', fillOpacity: 0.08 },
        interactive: false,
      }).addTo(miniMap);
    }
    const [w, s, e, n] = state.city.bbox;
    miniMap.fitBounds([[s, w], [n, e]], { padding: [4, 4] });
  }
  if (state.mode === 'area' && state.area) {
    const b = state.area;
    areaRect = L.rectangle([[b.s, b.w], [b.n, b.w <= b.e ? b.e : b.e + 360]], {
      color: '#f59e0b',
      weight: 1.5,
      fillColor: '#f59e0b',
      fillOpacity: 0.05,
      interactive: false,
    }).addTo(miniMap);
    miniMap.fitBounds(areaRect.getBounds(), { padding: [4, 4] });
  }
}

/* ---------------------------------------------------------------- location line + scope */
function renderInfo() {
  const entry = currentEntry();
  $('#history-count').textContent = `${state.history.length ? state.index + 1 : 0} / ${state.history.length}`;
  $('#prev-btn').disabled = state.index <= 0;
  $('#next-btn').disabled = state.index >= state.history.length - 1;
  const addr = $('#address');
  const stealth = state.opts.stealth;
  $('#reveal-btn').hidden = !stealth || !entry;
  $('#guess-btn').hidden = !stealth || !entry || Boolean(entry.guess);
  if (!entry) {
    addr.innerHTML = '<span class="hidden-loc">Press Drop to begin</span>';
    return;
  }
  if (stealth && !entry.guess) {
    addr.innerHTML = '<span class="hidden-loc">Somewhere on Earth…</span>';
    addr.title = '';
    return;
  }
  const where = [entry.desc, entry.city && !entry.desc.includes(entry.city) ? entry.city : '', entry.country || entry.cityCountry]
    .filter(Boolean)
    .join(', ');
  addr.innerHTML =
    (entry.iso2 ? `<span class="flag">${flag(entry.iso2)}</span>` : '') +
    `<span>${esc(where || 'Unnamed road')}</span>` +
    (entry.date ? `<span class="date">${esc(fmtDate(entry.date))}</span>` : '') +
    (stealth && entry.guess ? `<span class="guessed">🎯 ${fmtDist(entry.guess.d)} off</span>` : '');
  addr.title = where;
}

/** The line under the search box: where the next Drop lands. */
function renderScope() {
  const label = $('#scope-label');
  let html;
  if (state.mode === 'city' && state.opts.stealth) {
    html = '🕵️ Mystery: <b>each drop lands in a new random city</b>';
  } else if (state.mode === 'city') {
    const c = state.city && (state.city.pending || state.city);
    html = c ? `🏙️ Drops land in <b>${esc(c.label || c.name)}</b>` : '🏙️ City filter: <b>pick a city</b>';
  } else if (state.mode === 'area') {
    html = state.area ? '🗺️ Drops land in <b>your map area</b>' : '🗺️ Map filter: <b>pick an area</b>';
  } else {
    const n = state.selected.size;
    if (n === 0 || n === COUNTRIES.length) html = '🌍 Drops land <b>anywhere</b>';
    else if (n === 1) {
      const c = COUNTRIES.find((x) => state.selected.has(x.id));
      html = `🌍 Drops land in <b>${flag(c.iso2)} ${esc(c.name)}</b>`;
    } else html = `🌍 Drops land in <b>${n} countries</b>`;
  }
  label.innerHTML = html;
  $('#scope-clear').hidden = state.mode === 'countries';
}

/* ---------------------------------------------------------------- modes */
/** Switch the active filter: 'countries', 'city' or 'area' — only one applies at a time. */
function setMode(mode) {
  state.mode = mode;
  store.set('mode', mode);
  showFilterTab(mode);
  renderScope();
  drawModeOnMap();
  refreshTopSpots();
  renderCountries();
  renderCityPane();
  renderAreaPane();
}

function setCity(city, { recent: addRecent = true } = {}) {
  state.city = city;
  const saved = { name: city.name, label: city.label, osmType: city.osm?.[0], osmId: city.osm?.slice(1) };
  store.set('city', saved);
  if (!addRecent) return setMode('city');
  // Remember it for the "Recent" list.
  const recent = store.get('recentCities', []).filter((r) => (r.label || r.name) !== (saved.label || saved.name));
  store.set('recentCities', [saved, ...recent].slice(0, 8));
  setMode('city');
}

/** Explore a city from the Recent list (resolved again on the way, like a restored session). */
function useSavedCity(saved) {
  toggleDrawer(null);
  cancelSearch();
  state.city = cachedCity(saved) || { pending: saved, name: saved.name, label: saved.label || saved.name };
  store.set('city', saved);
  setMode('city');
  go();
}

/* ---- Remembered cities: the resolved boundary and the busy streets found there, kept in this browser so a
   return visit (or a pick from Recent) drops at once, without looking the city up again. */
const cityKey = (c) => c?.osm || (c?.osmType && c?.osmId ? `${c.osmType}${c.osmId}` : null) || c?.label || c?.name;
function rememberCity(c) {
  if (!c || c.pending) return; // the outline alone already saves a lookup; known streets save more
  let geom = c.geom;
  if (geom && JSON.stringify(geom).length > 300000) geom = null; // very detailed outline: keep the box only
  const round5 = (n) => Math.round(n * 1e5) / 1e5;
  const city = {
    name: c.name, state: c.state, country: c.country, countryCode: c.countryCode, label: c.label, osm: c.osm,
    center: c.center, geom, bbox: c.bbox, areaKm2: c.areaKm2, sigma: c.sigma,
    pool: sample(c.pool, 200).map((p) => ({ lat: round5(p.lat), lng: round5(p.lng) })),
  };
  const key = cityKey(c);
  const list = [{ key, t: Date.now(), city }, ...store.get('cityCache', []).filter((r) => r.key !== key)];
  for (let keep = Math.min(list.length, 6); keep > 0; keep--) {
    try {
      localStorage.setItem('wanderdrop.cityCache', JSON.stringify(list.slice(0, keep)));
      break;
    } catch {
      /* storage full: keep fewer cities */
    }
  }
}
function cachedCity(saved) {
  const key = cityKey(saved);
  const rec = key && store.get('cityCache', []).find((r) => r.key === key || r.city.label === saved.label);
  if (!rec || Date.now() - rec.t > 30 * 864e5) return null;
  return { ...rec.city, pool: [...rec.city.pool], warm: true };
}

/** Search box → a country: drop anywhere in it. */
function chooseCountry(c) {
  clearTimeout(city.timer);
  city.ctrl?.abort();
  closeSuggestions();
  const input = $('#city-input');
  input.value = '';
  input.blur();
  toggleDrawer(null);
  state.selected = new Set([c.id]);
  store.set('countries', [...state.selected]);
  setMode('countries');
  go();
}

/* ---------------------------------------------------------------- Filters: countries, city, map area */
const where = { folded: new Set(store.get('foldedContinents', [])) };
// Each of these has official Street View near its centre (checked); keep it that way when changing the list.
const IDEA_CITIES = ['Lisbon', 'Kyoto', 'New York City', 'Istanbul', 'Mexico City', 'Cape Town', 'Buenos Aires', 'Sydney', 'Rio de Janeiro', 'Reykjavík', 'Seoul', 'Prague'];

function buildWhere() {
  const box = $('#continents');
  box.innerHTML =
    Object.entries(CONTINENTS)
      .map(([key, label]) => {
        const list = COUNTRIES.filter((c) => c.c === key).sort((a, b) => a.name.localeCompare(b.name));
        return `<div class="cont${where.folded.has(key) ? ' folded' : ''}" data-cont="${key}">
        <div class="cont-head">
          <input type="checkbox" data-cont-check="${key}" aria-label="All of ${esc(label)}">
          <span class="cont-name" data-fold="${key}">${esc(label)}</span>
          <span class="cont-count" data-cont-count="${key}"></span>
          <button type="button" class="icon-btn cont-fold" data-fold="${key}" aria-label="Show or hide ${esc(label)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>
        </div>
        <div class="cont-list">${list
          .map(
            (c) => `<label class="crow" data-id="${c.id}" data-q="${esc(`${c.name} ${c.iso2}`.toLowerCase())}">
            <input type="checkbox" data-id="${c.id}"><span class="f" aria-hidden="true">${flag(c.iso2)}</span><span class="n">${esc(c.name)}</span>
            <button type="button" class="only" data-only="${c.id}" title="Only ${esc(c.name)}">only</button></label>`,
          )
          .join('')}</div>
      </div>`;
      })
      .join('') + '<p class="no-match" id="no-match" hidden>No country matches that — Street View may not cover it, or try another spelling.</p>';

  box.addEventListener('change', (e) => {
    const id = e.target.dataset.id;
    const cont = e.target.dataset.contCheck;
    if (id) {
      if (e.target.checked) state.selected.add(id);
      else state.selected.delete(id);
    } else if (cont) {
      for (const c of COUNTRIES) if (c.c === cont) e.target.checked ? state.selected.add(c.id) : state.selected.delete(c.id);
    } else return;
    afterCountryChange();
  });
  box.addEventListener('click', (e) => {
    const only = e.target.closest('[data-only]');
    const fold = e.target.closest('[data-fold]');
    if (only) {
      e.preventDefault();
      state.selected = new Set([only.dataset.only]);
      afterCountryChange();
    } else if (fold) {
      const key = fold.dataset.fold;
      where.folded.has(key) ? where.folded.delete(key) : where.folded.add(key);
      store.set('foldedContinents', [...where.folded]);
      $(`.cont[data-cont="${key}"]`).classList.toggle('folded', where.folded.has(key));
    }
  });
  $('#country-filter').addEventListener('input', filterCountries);
  $('.quick').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'all') COUNTRIES.forEach((c) => state.selected.add(c.id));
    else if (act === 'none') state.selected.clear();
    else if (act === 'invert') state.selected = new Set(COUNTRIES.filter((c) => !state.selected.has(c.id)).map((c) => c.id));
    else if (act === 'random') state.selected = new Set([...COUNTRIES].sort(() => Math.random() - 0.5).slice(0, 5).map((c) => c.id));
    afterCountryChange();
  });
  $('#countries-go').addEventListener('click', () => {
    toggleDrawer(null);
    setMode('countries');
    go();
  });
  $('#city-go').addEventListener('click', () => {
    toggleDrawer(null);
    go();
  });
  $('#area-go').addEventListener('click', () => {
    toggleDrawer(null);
    go();
  });
  // The tabs *are* the filter choice: picking one makes it the filter drops use.
  $('.tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[role="tab"]');
    if (!tab) return;
    cancelSearch();
    setMode(tab.id.replace('tab-', ''));
  });
  $('#idea-cities').innerHTML = IDEA_CITIES.map((n) => `<button type="button" data-city="${esc(n)}">${esc(n)}</button>`).join('');
  $('#idea-cities').addEventListener('click', (e) => {
    const b = e.target.closest('[data-city]');
    if (b) chooseCity(b.dataset.city);
  });
  $('#recent-cities').addEventListener('click', (e) => {
    const b = e.target.closest('[data-recent]');
    if (b) useSavedCity(store.get('recentCities', [])[Number(b.dataset.recent)]);
  });
  $('#random-city-btn').addEventListener('click', freshRandomCity);
  renderCountries();
  renderCityPane();
  renderAreaPane();
}

function showFilterTab(name) {
  for (const t of ['countries', 'city', 'area']) {
    $(`#tab-${t}`).setAttribute('aria-selected', t === name);
    $(`#pane-${t}`).hidden = t !== name;
  }
}

function filterCountries() {
  const q = $('#country-filter').value.trim().toLowerCase();
  $('#continents').classList.toggle('filtering', Boolean(q));
  let any = false;
  for (const cont of $$('.cont')) {
    let shown = 0;
    for (const row of $$('.crow', cont)) {
      const hit = !q || row.dataset.q.includes(q);
      row.hidden = !hit;
      shown += hit;
    }
    cont.hidden = !shown;
    any ||= shown > 0;
  }
  $('#no-match').hidden = any;
}

function afterCountryChange() {
  store.set('countries', [...state.selected]);
  if (state.mode !== 'countries') {
    setMode('countries');
  } else {
    renderCountries();
    renderScope();
    refreshTopSpots();
  }
}

function renderCountries() {
  for (const input of $$('#continents input[data-id]')) {
    const on = state.selected.has(input.dataset.id);
    input.checked = on;
    input.closest('.crow').classList.toggle('on', on);
  }
  for (const key of Object.keys(CONTINENTS)) {
    const all = COUNTRIES.filter((c) => c.c === key);
    const n = all.filter((c) => state.selected.has(c.id)).length;
    const box = $(`[data-cont-check="${key}"]`);
    if (!box) continue;
    box.checked = n === all.length;
    box.indeterminate = n > 0 && n < all.length;
    $(`[data-cont-count="${key}"]`).textContent = `${n}/${all.length}`;
  }
  const n = state.selected.size;
  const picked = COUNTRIES.filter((c) => state.selected.has(c.id));
  const flags = picked.slice(0, 10).map((c) => flag(c.iso2)).join(' ') + (picked.length > 10 ? ' …' : '');
  $('#sel-summary').innerHTML =
    n === 0
      ? 'Nothing ticked, so drops can land in any country.'
      : `<b>${n}</b> of ${COUNTRIES.length} ticked${n < COUNTRIES.length ? ` · ${flags}` : ''}`;
  $('#countries-go').textContent = n === 1 ? `Drop in ${picked[0].name}` : n === 0 || n === COUNTRIES.length ? 'Drop anywhere' : `Drop in these ${n} countries`;
}

function renderCityPane() {
  const now = $('#city-now');
  const c = state.city && (state.city.pending || state.city);
  now.innerHTML = c ? `🏙️ <b>${esc(c.label || c.name)}</b>` : 'No city picked yet — search at the top, or pick one below.';
  now.classList.toggle('empty', !c);
  $('#city-go').hidden = !c;
  if (c) $('#city-go').textContent = `Drop in ${c.name}`;
  const recent = store.get('recentCities', []);
  $('#recent-cities').innerHTML = recent.length
    ? recent.map((r, i) => `<button type="button" data-recent="${i}" title="${esc(r.label || r.name)}">${esc(r.name)}</button>`).join('')
    : '<span class="muted">Cities you explore will show up here.</span>';
}

function renderAreaPane() {
  const el = $('#area-now');
  const b = state.area;
  $('#area-go').hidden = !b;
  $('#area-btn').lastChild.textContent = b ? ' Pick a different area' : ' Pick an area on the map';
  if (!b) {
    el.textContent = 'No area picked yet.';
    return;
  }
  const midLat = (b.s + b.n) / 2;
  const spanLng = b.w <= b.e ? b.e - b.w : b.e + 360 - b.w;
  const wide = spanLng * 111.32 * Math.cos((midLat * Math.PI) / 180) * 1000;
  const tall = (b.n - b.s) * 110.57 * 1000;
  el.innerHTML = `An area about <b>${fmtDist(wide)}</b> wide and <b>${fmtDist(tall)}</b> tall, centred near ${midLat.toFixed(2)}°, ${wrapLng(b.w + spanLng / 2).toFixed(2)}°.`;
}

/* ---------------------------------------------------------------- Modes */
function buildModes() {
  for (const key of ['urban', 'indoor', 'stealth', 'tour', 'auto']) {
    const input = $(`#opt-${key}`);
    input.checked = state.opts[key];
    input.addEventListener('change', () => {
      state.opts[key] = input.checked;
      store.set(key, input.checked);
      onOptionChanged(key);
    });
  }
  const secs = $('#auto-secs');
  secs.value = state.autoSecs;
  $('#auto-secs-val').textContent = state.autoSecs;
  secs.addEventListener('input', () => {
    state.autoSecs = Number(secs.value);
    $('#auto-secs-val').textContent = secs.value;
    store.set('autoSecs', state.autoSecs);
  });
  $('#auto-row').hidden = !state.opts.auto;
  $('#walk-speed').addEventListener('click', (e) => {
    const b = e.target.closest('[data-stride]');
    if (!b) return;
    state.walkStride = Number(b.dataset.stride);
    store.set('walkStride', state.walkStride);
    renderModes();
  });
  $('#units').addEventListener('click', (e) => {
    const b = e.target.closest('[data-units]');
    if (!b) return;
    state.units = b.dataset.units;
    store.set('units', state.units);
    renderModes();
    renderInfo();
    renderSights();
    renderNav();
    renderAreaPane();
  });
  renderModes();
}

function renderModes() {
  $$('#walk-speed [data-stride]').forEach((b) => b.setAttribute('aria-pressed', Number(b.dataset.stride) === state.walkStride));
  $$('#units [data-units]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.units === state.units));
  const sc = state.score;
  $('#score-card').hidden = !sc.rounds;
  if (sc.rounds)
    $('#score-card').innerHTML = `🕵️ Mystery mode this session: <b>${sc.rounds}</b> guess${sc.rounds === 1 ? '' : 'es'}, <b>${sc.total.toLocaleString('en')}</b> points, closest <b>${fmtDist(sc.best)}</b> off.`;
}

function onOptionChanged(key) {
  if (key === 'stealth') applyStealth();
  if (key === 'auto') {
    $('#auto-row').hidden = !state.opts.auto;
    if (state.opts.auto) {
      if (!state.search && state.history.length) scheduleAuto();
    } else stopAutoTimer();
    updateStopButton();
  }
  if (key === 'urban' && state.opts.urban) loadPlaces().catch(() => {});
}

function applyStealth() {
  const s = state.opts.stealth;
  if (!s && $('#guess-dialog').open) $('#guess-dialog').close();
  panorama?.setOptions({ showRoadLabels: !s });
  document.body.classList.toggle('stealth', s);
  $('#minimap').classList.toggle('stealth', s);
  renderInfo();
  renderScope();
  updateHash();
}

/* ---------------------------------------------------------------- tour (auto-rotate, API-key mode) */
const tour = { paused: false, lastTs: 0 };
function tourLoop(ts) {
  if (state.opts.tour && panorama && !tour.paused && state.history.length && !document.hidden) {
    if (tour.lastTs) {
      const dt = Math.min(100, ts - tour.lastTs);
      const pov = panorama.getPov();
      panorama.setPov({ heading: (pov.heading + dt * 0.008) % 360, pitch: pov.pitch });
    }
    tour.lastTs = ts;
  } else tour.lastTs = 0;
  requestAnimationFrame(tourLoop);
}

/* ---------------------------------------------------------------- auto (slideshow) */
let autoTimer = null;
function scheduleAuto() {
  stopAutoTimer();
  if (!state.opts.auto) return;
  const ms = state.autoSecs * 1000;
  const bar = $('#auto-progress');
  const fill = $('span', bar);
  bar.hidden = false;
  fill.style.transition = 'none';
  fill.style.width = '0%';
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      fill.style.transition = `width ${ms}ms linear`;
      fill.style.width = '100%';
    }),
  );
  autoTimer = setTimeout(() => {
    autoTimer = null;
    go();
  }, ms);
  updateStopButton();
}
function stopAutoTimer() {
  clearTimeout(autoTimer);
  autoTimer = null;
  $('#auto-progress').hidden = true;
}
function stopAll() {
  cancelSearch();
  stopAutoTimer();
  if (state.opts.auto) {
    state.opts.auto = false;
    $('#opt-auto').checked = false;
    store.set('auto', false);
    $('#auto-row').hidden = true;
  }
  updateStopButton();
}
function updateStopButton() {
  $('#stop-btn').hidden = !(state.search || state.opts.auto);
}

/* ---------------------------------------------------------------- panels */
const DRAWERS = ['where', 'modes', 'share'];
/** Open one drawer (closing the others), toggle it, or close all with null. */
function toggleDrawer(name, force) {
  for (const d of DRAWERS) {
    const el = $(`#${d}-drawer`);
    const open = d === name ? (force ?? !el.classList.contains('open')) : false;
    el.classList.toggle('open', open);
    $(`#${d}-btn`).setAttribute('aria-expanded', open);
  }
  if (name === 'share' && $('#share-drawer').classList.contains('open')) renderShare();
  if (name === 'modes') renderModes();
}
function openFilters() {
  showFilterTab(state.mode);
  toggleDrawer('where', true);
}

/* ---------------------------------------------------------------- sharing & hash */
function viewParams(entry, hidden) {
  const p = new URLSearchParams();
  p.set('p', [round(entry.lat), round(entry.lng), round(entry.heading, 1), round(entry.pitch, 1), round(entry.zoom, 1)].join(','));
  if (entry.pano) p.set('id', entry.pano);
  if (hidden) p.set('s', '1');
  return p;
}
function permalink(hidden) {
  const entry = state.history[state.index];
  if (!entry) return location.href.split('#')[0];
  return `${location.origin}${location.pathname}#${viewParams(entry, hidden)}`;
}
function updateHash() {
  const entry = state.history[state.index];
  if (!entry) return;
  history.replaceState(null, '', `#${viewParams(entry, state.opts.stealth)}`);
  if ($('#share-drawer').classList.contains('open')) renderShare();
}
function renderShare() {
  const entry = state.history[state.index];
  const hidden = $('#share-hidden').checked;
  const url = permalink(hidden);
  $('#share-url').value = url;
  const text = hidden ? 'Where in the world is this? 🌍' : `Look where I ended up: ${entry?.desc || 'somewhere'}${entry?.country ? ', ' + entry.country : ''}`;
  $('#share-x').href = `https://twitter.com/intent/tweet?${new URLSearchParams({ url, text })}`;
  $('#share-fb').href = `https://www.facebook.com/sharer/sharer.php?${new URLSearchParams({ u: url })}`;
  $('#share-reddit').href = `https://www.reddit.com/submit?${new URLSearchParams({ url, title: text })}`;
  if (entry) {
    $('#share-gmaps').href = `https://www.google.com/maps/@?${new URLSearchParams({
      api: '1',
      map_action: 'pano',
      pano: entry.pano,
      heading: Math.round(entry.heading),
      pitch: Math.round(entry.pitch),
    })}`;
  }
}

async function openFromHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const pos = p.get('p');
  if (!pos) return false;
  const [lat, lng, heading = 0, pitch = 0, zoom = 0] = pos.split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (p.get('s') === '1' && !state.opts.stealth) {
    state.opts.stealth = true; // only for this visit — not saved
    $('#opt-stealth').checked = true;
    applyStealth();
  }
  setStatus('Opening shared view…');
  let data = p.get('id') ? await panoById(p.get('id')) : null;
  if (!data) data = await panoNear(lat, lng, 100, { indoor: true });
  setStatus(null);
  if (!data) {
    toast('That shared view is no longer available — here is a random one instead.');
    return false;
  }
  openAt(data, { heading, pitch, zoom });
  return true;
}

/** Show a specific panorama with a given view direction. */
function openAt(data, pov, extra = {}) {
  const prevAuto = state.opts.auto;
  state.opts.auto = false; // don't let the slideshow fire twice
  showResult({ data, ...extra });
  state.opts.auto = prevAuto;
  const entry = state.history[state.index];
  Object.assign(entry, pov);
  showImagery(entry);
  updateHash();
  if (prevAuto) scheduleAuto();
}

/* ---------------------------------------------------------------- sights near a city drop */
const sights = { ctrl: null, open: -1 }; // open: index of the expanded item

/** Start loading the sights within 2 miles of this (city-drop) view. */
function loadSights(entry) {
  if (!entry) return;
  entry.sights = { anchor: { lat: entry.lat, lng: entry.lng }, status: 'loading', items: [], source: null };
  sights.open = -1;
  fetchSights(entry.sights);
}
function fetchSights(s) {
  sights.ctrl?.abort();
  const ctrl = new AbortController();
  sights.ctrl = ctrl;
  s.status = 'loading';
  renderSights();
  const keepOpen = (items) => {
    // The list can be replaced while open (a quick first list, then the full one): keep the same sight open.
    const name = s.items[sights.open]?.name;
    if (currentEntry()?.sights === s) sights.open = name ? items.findIndex((it) => it.name === name) : -1;
  };
  const onPreview = (r) => {
    if (sights.ctrl !== ctrl || s.status !== 'loading') return;
    keepOpen(r.items);
    Object.assign(s, { items: r.items, source: r.source });
    if (currentEntry()?.sights === s) renderSights();
  };
  findSights(s.anchor.lat, s.anchor.lng, ctrl.signal, { onPreview })
    .then((r) => {
      keepOpen(r.items);
      Object.assign(s, { status: 'ready', items: r.items, source: r.source });
    })
    .catch(() => (s.status = 'error'))
    .finally(() => {
      if (sights.ctrl === ctrl) sights.ctrl = null;
      if (currentEntry()?.sights === s) renderSights();
    });
}

function renderSights() {
  const panel = $('#sights');
  const entry = currentEntry();
  const s = entry?.sights;
  sightsLayer.clearLayers();
  if (!s) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const status = $('#sights-status');
  const list = $('#sights-list');
  const credit = $('#sights-credit');
  $('#sights-title').textContent = `Sights within ${sightsRadiusLabel()}`;
  $$('.sights-sort button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.sort === state.sightsSort));
  $('.sights-tools').hidden = s.items.length < 2;
  $('#sights-count').textContent = s.items.length ? String(s.items.length) : '';
  if (!s.items.length) {
    list.innerHTML = '';
    credit.textContent = '';
    if (s.status === 'loading') status.innerHTML = '<span class="spinner" aria-hidden="true"></span> Looking for sights nearby — this can take 10 seconds or so…';
    else if (s.status === 'error') status.innerHTML = 'Couldn’t load sights just now. <button class="btn btn-small" id="sights-retry">Try again</button>';
    else status.textContent = `No listed sights within ${sightsRadiusLabel()} of where you landed. Press Drop for another spot.`;
    return;
  }
  // A quick first list is showing while the full one loads.
  status.innerHTML = s.status === 'loading' ? '<span class="spinner" aria-hidden="true"></span> Adding more sights from OpenStreetMap…' : '';
  // Category chips: only the kinds present here.
  const counts = new Map();
  for (const it of s.items) counts.set(it.cat, (counts.get(it.cat) || 0) + 1);
  if (state.sightsCat !== 'all' && !counts.has(state.sightsCat)) state.sightsCat = 'all';
  const cats = SIGHT_CATEGORIES.filter(([id]) => counts.has(id));
  $('#sights-cats').innerHTML =
    cats.length > 1
      ? [['all', 'All'], ...cats]
          .map(([id, label]) => `<button type="button" data-cat="${id}" aria-pressed="${state.sightsCat === id}">${esc(label)}${id === 'all' ? '' : ` ${counts.get(id)}`}</button>`)
          .join('')
      : '';
  const here = { lat: entry.lat, lng: entry.lng };
  const rows = s.items.map((it, i) => ({ it, i, d: distance(here, it) })).filter(({ it }) => state.sightsCat === 'all' || it.cat === state.sightsCat);
  if (state.sightsSort === 'near') rows.sort((a, b) => a.d - b.d);
  list.innerHTML = rows
    .map(({ it, i, d }) => {
      const open = i === sights.open;
      const title = it.local ? `${it.name} (${it.local})` : it.name;
      return `<li class="sight${open ? ' open' : ''}" data-i="${i}">
        <button class="sight-main" aria-expanded="${open}" title="${esc(title)}">
          <span class="sight-ico" aria-hidden="true">${it.icon}</span>
          <span class="sight-text"><span class="sight-name">${esc(it.name)}</span><span class="sight-sub">${esc(it.kind)}${it.local ? ` · ${esc(it.local)}` : ''}</span></span>
          <span class="sight-dist">${fmtDist(d)}</span>
        </button>
        ${open ? `<div class="sight-choices">
          <button class="btn btn-small btn-walk" data-walk="${i}" title="Step along the streets with on-screen arrows">🧭 Walk there</button>
          <button class="btn btn-small" data-drop="${i}" title="Jump straight to the nearest Street View">📍 Drop me there</button>
        </div>` : ''}
      </li>`;
    })
    .join('');
  credit.textContent = s.source === 'wikipedia' ? 'Sights from nearby Wikipedia articles' : 'Sights from OpenStreetMap';
  for (const { it, i } of rows) {
    const sel = i === sights.open || nav.target === it;
    const m = L.circleMarker([it.lat, it.lng], {
      radius: sel ? 6.5 : 3.5,
      color: sel ? '#ffffff' : '#1f1300',
      weight: sel ? 2 : 1,
      fillColor: '#f59e0b',
      fillOpacity: sel ? 1 : 0.85,
    });
    m.bindTooltip(esc(it.name), { direction: 'top', offset: [0, -4] });
    m.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      openSight(i, true);
    });
    m.addTo(sightsLayer);
  }
  currentMarker.bringToFront();
}

/** Open or fold the sights panel; only a click on its header is remembered. */
function setSightsExpanded(open, remember = false) {
  $('#sights-toggle').setAttribute('aria-expanded', open);
  if (remember) store.set('sightsPanel', open);
}

function openSight(i, fromMap = false) {
  sights.open = sights.open === i && !fromMap ? -1 : i;
  if (fromMap) setSightsExpanded(true);
  renderSights();
  const li = $(`.sight[data-i="${i}"]`);
  if (li && sights.open === i) li.scrollIntoView({ block: 'nearest' });
}

function sightAt(i) {
  return currentEntry()?.sights?.items[i];
}

/** "Drop me there": jump to the closest outdoor Street View and face the sight. */
async function dropAtSight(it) {
  if (!state.ready || !it) return;
  stopAutoTimer();
  const token = startSearch();
  setStatus(`Going to ${it.name}…`);
  const v = await spotView(it, { far: false });
  if (token.cancelled) return;
  endSearch(token);
  if (!v) {
    toast(`No Street View close to ${it.name} — try walking there instead.`, true);
    if (state.opts.auto) scheduleAuto();
    return;
  }
  sights.open = -1;
  openAt(v.data, { heading: v.heading, pitch: v.pitch, zoom: 0 }, { sights: currentEntry()?.sights });
}

/**
 * A street-level panorama that tends to show the sight: the closest one with a street address
 * (panoramas without one are often inside or on top of the building itself).
 */
async function viewpointFor(it, { far = false } = {}) {
  const onStreet = (d) => Boolean(d?.location?.description);
  const near = await panoNear(it.lat, it.lng, 50, { indoor: false });
  if (onStreet(near)) return near;
  const probes = [[0, 70], [70, 0], [0, -70], [-70, 0], [50, 50], [-50, -50], [50, -50], [-50, 50]].map(([dx, dy]) => {
    const p = offset(it.lat, it.lng, dx, dy);
    return panoNear(p.lat, p.lng, 60, { indoor: false });
  });
  probes.push(panoNear(it.lat, it.lng, 150, { indoor: false }));
  const found = (await Promise.all(probes)).filter(Boolean);
  const street = found.filter(onStreet).sort((a, b) => distance(latLngOf(a), it) - distance(latLngOf(b), it));
  if (street.length) return street[0];
  if (near || found.length) return near || found[0];
  for (const r of far ? [300, 800, 2000, 5000] : [300, 800]) {
    const far = await panoNear(it.lat, it.lng, r, { indoor: false });
    if (far) return far;
  }
  return null;
}

/**
 * A recommended place's hand-picked view: its saved panorama, or (if Google has since retired that panorama)
 * the closest official one to where it stood, which tends to show much the same scene facing the same way.
 */
async function chosenView(it) {
  const saved = it.view.pano ? await panoById(it.view.pano) : null;
  if (saved?.location?.pano) return saved;
  const { lat, lng } = it.view;
  return (await panoNear(lat, lng, 30, { indoor: false })) || (await panoNear(lat, lng, 120, { indoor: false }));
}

/**
 * The view to open for a place: its saved view when it has one; otherwise one picked on the spot by the view
 * finder (js/viewpoint.js), falling back to the nearest street-level panorama. Resolves to { data, heading, pitch }.
 * Results are kept for a while, so the next place can be looked up ahead of time.
 */
const viewCache = new Map();
function spotView(it, { far = true } = {}) {
  const key = `${it.name}|${it.lat}|${it.lng}`;
  if (!viewCache.has(key)) {
    const job = (async () => {
      if (it.view) {
        const data = await chosenView(it);
        if (data) return { data, heading: it.view.heading, pitch: it.view.pitch };
      }
      const found = await findView(it).catch(() => null);
      if (found) return found;
      const data = await viewpointFor(it, { far });
      if (!data) return null;
      const pos = latLngOf(data);
      const d = distance(pos, it);
      return { data, heading: d > 8 ? bearing(pos, it) : initialHeading(data), pitch: d < 60 ? 12 : 6 };
    })();
    job.then((v) => !v && viewCache.delete(key)).catch(() => viewCache.delete(key));
    viewCache.set(key, job);
    if (viewCache.size > 40) viewCache.delete(viewCache.keys().next().value);
  }
  return viewCache.get(key);
}

/* ---------------------------------------------------------------- walking to a sight with on-screen arrows */
const nav = {
  target: null, data: null, cache: new Map(), busy: false, steps: 0, arrived: false, trail: [], recent: [],
  auto: false, autoTimer: null, prefetching: false,
  route: null, routeIdx: 0, routing: false, routedAt: 0,
  lastWalk: 0, // when you last stepped or turned (preloading only runs while you are walking)
  lookedAround: false, // used Google's own controls in the picture since the page last set the direction
  toldLook: false, // already explained that turning with Google's own controls isn't tracked
  visits: new Map(), // panoramas visited on this walk, so auto-walk doesn't go round in circles
};

/** Ask the free OSM router for a walking route from here to the destination. */
async function planRoute() {
  const entry = currentEntry();
  const target = nav.target;
  if (!entry || !target || nav.routing) return;
  nav.routing = true;
  nav.routedAt = Date.now();
  const route = await walkingRoute(entry, target);
  nav.routing = false;
  if (nav.target !== target) return;
  if (route) {
    nav.route = route;
    nav.routeIdx = 0;
  }
  drawNavMap();
  renderNav();
}

/**
 * Where we are along the route: distance off it, the remaining walk, and a point ~35 m further along
 * it (the arrows aim for that point, so they follow the streets rather than a straight line).
 */
function routeGuide(here) {
  const r = nav.route;
  if (!r || r.length < 2) return null;
  const k = Math.cos(here.lat * RAD);
  const pts = r.map((p) => [(p.lng - here.lng) * 111320 * k, (p.lat - here.lat) * 110540]);
  let best = { d: Infinity, i: 0, t: 0 };
  for (let i = Math.max(0, nav.routeIdx - 2); i < pts.length - 1; i++) {
    const [ax, ay] = pts[i];
    const dx = pts[i + 1][0] - ax, dy = pts[i + 1][1] - ay;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1e-9)));
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best.d) best = { d, i, t };
  }
  nav.routeIdx = best.i;
  const seg = (i) => Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  let remaining = seg(best.i) * (1 - best.t);
  for (let i = best.i + 1; i < pts.length - 1; i++) remaining += seg(i);
  remaining += distance(r[r.length - 1], nav.target);
  // Walk ~35 m ahead along the route for the aim point.
  let need = 35;
  let [cx, cy] = [pts[best.i][0] + best.t * (pts[best.i + 1][0] - pts[best.i][0]), pts[best.i][1] + best.t * (pts[best.i + 1][1] - pts[best.i][1])];
  let aim = null;
  for (let j = best.i; j < pts.length - 1; j++) {
    const [nx, ny] = pts[j + 1];
    const len = Math.hypot(nx - cx, ny - cy);
    if (len >= need) {
      aim = [cx + ((nx - cx) * need) / len, cy + ((ny - cy) * need) / len];
      break;
    }
    need -= len;
    [cx, cy] = [nx, ny];
  }
  const aimLatLng = aim ? { lat: here.lat + aim[1] / 110540, lng: here.lng + aim[0] / (111320 * k) } : nav.target;
  return { off: best.d, remaining, aim: aimLatLng, end: r[r.length - 1] };
}

function startNav(it) {
  const entry = currentEntry();
  if (!entry || !it) return;
  if (state.opts.auto) stopAll(); // the slideshow would jump away mid-walk
  setAutoWalk(false);
  Object.assign(nav, { target: it, data: null, busy: false, steps: 0, arrived: false, trail: [[entry.lat, entry.lng]], recent: [], visits: new Map([[entry.pano, 1]]) });
  nav.cache.clear();
  sights.open = -1;
  document.body.classList.add('navigating');
  if (matchMedia('(max-width: 760px)').matches) setSightsExpanded(false);
  // Start out facing the destination.
  entry.heading = bearing(entry, it);
  entry.pitch = 0;
  showImagery(entry);
  updateHash();
  renderSights();
  nav.route = null;
  drawNavMap(true);
  refreshNavData();
  planRoute();
}

function stopNav() {
  setAutoWalk(false);
  if (!nav.target) return;
  nav.target = null;
  nav.data = null;
  nav.route = null;
  navLayer.clearLayers();
  document.body.classList.remove('navigating');
  renderNav();
  renderSights();
}

const navLinks = () => (nav.data?.links || []).filter((l) => l.pano && typeof l.heading === 'number');

/** Fetch the current panorama's links (the possible steps), then look one step ahead along each. */
async function refreshNavData() {
  const pano = currentEntry()?.pano;
  if (!pano) return;
  nav.data = nav.cache.get(pano) || null;
  renderNav();
  if (!nav.data) {
    const data = await panoById(pano);
    if (!nav.target || currentEntry()?.pano !== pano) return;
    if (data) nav.cache.set(pano, data);
    nav.data = data;
    renderNav();
  }
  prefetchLinks(pano);
}

async function prefetchLinks(pano) {
  const missing = navLinks().filter((l) => !nav.cache.has(l.pano));
  nav.prefetching = true;
  await Promise.all(
    missing.map(async (l) => {
      const d = await panoById(l.pano);
      if (d) nav.cache.set(l.pano, d);
    }),
  );
  if (currentEntry()?.pano !== pano) return;
  nav.prefetching = false;
  if (nav.target) {
    renderNav();
    checkArrival();
  }
  preloadNext();
}

/**
 * Preload the step you are most likely to take next: the green arrow while walking to a sight, otherwise
 * straight ahead. Only while you are walking (auto-walk preloads its own next view).
 */
function preloadNext() {
  const entry = currentEntry();
  if (!state.free || !entry || nav.auto || nav.busy) return;
  if (!nav.target && Date.now() - nav.lastWalk > 90000) return;
  const links = navLinks();
  let link = null;
  if (nav.target && !nav.arrived) link = bestLink(links, entry);
  else if (links.length) {
    link = links.reduce((a, b) => (Math.abs(angleDiff(entry.heading, a.heading)) <= Math.abs(angleDiff(entry.heading, b.heading)) ? a : b));
    if (Math.abs(angleDiff(entry.heading, link.heading)) > 70) link = null;
  }
  const next = link && nav.cache.get(link.pano);
  if (next) preloadView({ pano: link.pano, ...latLngOf(next), heading: link.heading, pitch: 0, zoom: entry.zoom || 0 });
}

/** The step that tends to bring you closest to the destination. */
function bestLink(links, here) {
  const t = routeGuide(here)?.aim || nav.target;
  const want = bearing(here, t);
  const dHere = distance(here, t);
  let best = null;
  let bestScore = Infinity;
  for (const l of links) {
    const next = nav.cache.get(l.pano);
    // Known next position: use it. Otherwise assume a ~10 m step in the link's direction.
    const score = next ? distance(latLngOf(next), t) : dHere - 10 * Math.cos(angleDiff(l.heading, want) * RAD);
    if (score < bestScore) {
      bestScore = score;
      best = l;
    }
  }
  return best;
}

function checkArrival() {
  const entry = currentEntry();
  if (!nav.target || !entry) return;
  const d = distance(entry, nav.target);
  const closer = navLinks().some((l) => {
    const n = nav.cache.get(l.pano);
    return !n || distance(latLngOf(n), nav.target) < d - 1;
  });
  const guide = routeGuide(entry);
  const atRouteEnd = guide && distance(entry, guide.end) <= 25;
  // Close enough, or as close as the streets here seem to get.
  if (!nav.arrived && (d <= 30 || (d <= 150 && (atRouteEnd || !closer)))) {
    nav.arrived = true;
    entry.heading = bearing(entry, nav.target);
    entry.pitch = 6;
    showImagery(entry);
    updateHash();
    setAutoWalk(false);
    renderNav();
    toast(`You’ve reached ${nav.target.name} 🎉`);
  }
}

async function navStep(link, { silent = false } = {}) {
  const entry = currentEntry();
  if (nav.busy || !entry) return false;
  nav.busy = true;
  if (!silent) renderNav();
  const data = nav.cache.get(link.pano) || (await panoById(link.pano));
  nav.busy = false;
  if (currentEntry() !== entry) return false;
  if (!data) {
    renderNav();
    toast('Can’t go that way just now — try another direction.');
    return false;
  }
  nav.cache.set(link.pano, data);
  nav.recent = [...nav.recent, entry.pano].slice(-12);
  nav.visits.set(link.pano, (nav.visits.get(link.pano) || 0) + 1);
  nav.lastWalk = Date.now();
  const forward = Math.abs(angleDiff(entry.heading, link.heading)) < 60; // stepping roughly the way you face
  const pos = latLngOf(data);
  Object.assign(entry, {
    pano: data.location.pano,
    lat: pos.lat,
    lng: pos.lng,
    desc: data.location.description || data.location.shortDescription || entry.desc,
    date: data.imageDate || entry.date,
    heading: link.heading, // face the way you walked
    pitch: 0,
  });
  if (nav.target) {
    if (distance(entry, nav.target) > 150) nav.arrived = false;
    nav.steps++;
    nav.trail.push([pos.lat, pos.lng]);
  }
  nav.data = data;
  // Auto-walk moves several panoramas between views; only the last one is shown.
  return silent ? true : revealStep(entry, { motion: forward });
}

/** Show where the walker is now: the view, the map, the address and the guide. */
function revealStep(entry, { motion = true } = {}) {
  const pos = { lat: entry.lat, lng: entry.lng };
  const shown = showImagery(entry, { motion });
  currentMarker.setLatLng([pos.lat, pos.lng]);
  markers[state.index]?.setLatLng([pos.lat, pos.lng]);
  if (!miniMap.getBounds().pad(-0.1).contains([pos.lat, pos.lng])) miniMap.panTo([pos.lat, pos.lng]);
  renderInfo();
  updateHash();
  if (nav.target) {
    const guide = routeGuide(entry);
    if (guide && guide.off > 50 && Date.now() - nav.routedAt > (nav.auto ? 6000 : 15000)) planRoute(); // wandered off: re-plan from here
    drawNavMap();
    renderNav();
  }
  prefetchLinks(entry.pano); // then preloads the likely next step
  renderSights();
  return shown;
}

/** Make sure the current panorama's links (the ways you can step) are loaded. */
async function ensureLinks() {
  const entry = currentEntry();
  if (!entry) return false;
  if (nav.data?.location?.pano === entry.pano) return true;
  const data = nav.cache.get(entry.pano) || (await panoById(entry.pano));
  if (currentEntry() !== entry || !data) return false;
  nav.cache.set(entry.pano, data);
  nav.data = data;
  return true;
}

/* Auto-walk: keep taking the suggested steps until you arrive (or press Pause). With a stride above 1,
   several panoramas are walked between views, which covers ground much faster. */
function setAutoWalk(on) {
  nav.auto = Boolean(on && nav.target);
  clearTimeout(nav.autoTimer);
  const b = $('#nav-auto');
  b.textContent = nav.auto ? '⏸ Pause' : '▶ Auto-walk';
  b.setAttribute('aria-pressed', nav.auto);
  if (nav.auto) nav.autoTimer = setTimeout(autoWalkTick, 0);
}
function autoStepChoice() {
  // Prefer fresh ground; turning back is allowed when it is the only way out (a dead end).
  const recent = new Set(nav.recent);
  const links = navLinks();
  const fresh = links.filter((l) => !recent.has(l.pano));
  const best = bestLink(fresh.length ? fresh : links, currentEntry());
  const loops = best ? nav.recent.filter((p) => p === best.pano).length : 0;
  return best && loops < 2 ? best : null;
}
function nearGoal() {
  const entry = currentEntry();
  const guide = routeGuide(entry);
  return distance(entry, nav.target) <= 70 || (guide && distance(entry, guide.end) <= 50);
}
/**
 * Work out the next few steps of auto-walk without moving yet (looking up each panorama on the way), so the
 * view at the end can load underneath while the current one is still on screen.
 */
async function planHops(count) {
  const entry = currentEntry();
  const plan = [];
  let data = nav.data;
  let here = { lat: entry.lat, lng: entry.lng };
  const visits = new Map(nav.visits);
  visits.set(entry.pano, (visits.get(entry.pano) || 0) + 1);
  const routeIdx = nav.routeIdx; // planning ahead must not move the guide's idea of where you are
  for (let h = 0; h < count; h++) {
    const links = (data?.links || []).filter((l) => l.pano && typeof l.heading === 'number');
    // At a junction, stop and decide there on the next round, when every branch has been looked up.
    if (h > 0 && links.length > 2) break;
    // Prefer streets not walked yet on this walk; going back is allowed when it is the only way out.
    const fresh = links.filter((l) => !visits.get(l.pano));
    const best = bestLink(fresh.length ? fresh : links, here);
    if (!best || (visits.get(best.pano) || 0) >= 2) break; // would go round in circles
    const next = nav.cache.get(best.pano) || (await panoById(best.pano));
    if (!next || !nav.auto) break;
    nav.cache.set(best.pano, next);
    plan.push({ link: best, data: next });
    visits.set(best.pano, (visits.get(best.pano) || 0) + 1);
    here = latLngOf(next);
    data = next;
    const guide = routeGuide(here);
    if (distance(here, nav.target) <= 70 || (guide && distance(here, guide.end) <= 50)) break; // near the goal: show every step
  }
  nav.routeIdx = routeIdx;
  return plan;
}

async function autoWalkTick() {
  if (!nav.auto || !nav.target) return;
  const again = (ms) => (nav.autoTimer = setTimeout(autoWalkTick, ms));
  if (nav.busy || !nav.data || nav.prefetching) return again(150);
  if (nav.arrived) return setAutoWalk(false);
  const shownAt = Date.now();
  const plan = await planHops(nearGoal() ? 1 : state.walkStride);
  if (!nav.auto || !nav.target) return;
  if (!plan.length) {
    setAutoWalk(false);
    toast('Auto-walk paused — no clear way on from here. Pick an arrow to carry on.');
    return;
  }
  // Load the view at the end of the plan underneath, while the current view stays up.
  const last = plan[plan.length - 1];
  const entry = currentEntry();
  const frame = preloadView({ pano: last.data.location.pano, ...latLngOf(last.data), heading: last.link.heading, pitch: 0, zoom: entry.zoom || 0 });
  await Promise.all([frame?.ready, new Promise((r) => setTimeout(r, Math.max(0, 700 - (Date.now() - shownAt))))]);
  if (!nav.auto || !nav.target || currentEntry() !== entry) return;
  // Walk the plan: the panoramas are already looked up, and the last view is already drawn, so this is instant.
  for (let i = 0; i < plan.length; i++) {
    const ok = await navStep(plan[i].link, { silent: i < plan.length - 1 });
    if (!ok) break;
  }
  if (nav.auto && nav.target) again(0);
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/**
 * Step to the link closest to a compass direction (keyboard ↑ / ↓). Resolves once the step's view is on
 * screen (true), or false when no step was taken.
 */
async function stepToward(heading) {
  setAutoWalk(false);
  // A step still being looked up (a click on an arrow, or auto-walk's last step): wait for it, don't drop the key.
  for (let t = 0; nav.busy && t < 80; t++) await sleep(50);
  if (nav.busy) return false;
  if (!(await ensureLinks())) {
    toast('Still finding the streets here — try again in a moment.', false, 2500);
    return false;
  }
  const links = navLinks();
  if (!links.length) {
    toast('No way on from this spot.');
    return false;
  }
  const l = links.reduce((a, b) => (Math.abs(angleDiff(heading, a.heading)) <= Math.abs(angleDiff(heading, b.heading)) ? a : b));
  if (Math.abs(angleDiff(heading, l.heading)) > 70) {
    toast(
      nav.lookedAround
        ? 'No street that way — the keys go by the way the page last faced, not Google’s own controls. Turn with ← / → or drag the picture first.'
        : 'No street straight that way — turn with ← / → first.',
      false,
      nav.lookedAround ? 4500 : 2500,
    );
    return false;
  }
  if (nav.lookedAround && !nav.toldLook) {
    nav.toldLook = true;
    toast('The keys walk the way the page last faced; turning with Google’s own controls isn’t tracked.', false, 4000);
  }
  nav.lookedAround = false;
  return navStep(l);
}

/*
 * Arrow keys. A press that comes while a step is still loading waits its turn instead of being dropped, and
 * a held key walks one step at a time, each giving the viewer a moment to show it before the next.
 */
const arrows = { queue: [], running: false, lastTurn: 0 };
function pressArrow(e) {
  const turn = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
  if (e.repeat) {
    // Held down: no backlog of steps, and turns at a pace the viewer can show.
    if (arrows.queue.length || (turn && Date.now() - arrows.lastTurn < 400)) return;
  } else if (arrows.queue.length >= 3) return;
  arrows.queue.push(e.key);
  if (!arrows.running) runArrows();
}
async function runArrows() {
  arrows.running = true;
  try {
    while (arrows.queue.length) {
      const key = arrows.queue.shift();
      const entry = currentEntry();
      if (!entry) break;
      if (typeof key === 'number') {
        // A click on the picture: a step toward the spot clicked.
        await Promise.race([stepToward(key), sleep(2500)]);
        continue;
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        arrows.lastTurn = Date.now();
        nav.lookedAround = false;
        turnView(entry.heading + (key === 'ArrowLeft' ? -45 : 45));
        continue;
      }
      // Let the step show before the next key (a slow viewer gets a few seconds, then the next key goes ahead).
      await Promise.race([stepToward(entry.heading + (key === 'ArrowUp' ? 0 : 180)), sleep(2500)]);
    }
  } finally {
    arrows.running = false;
  }
}

/*
 * Free viewer: Google's embedded viewer can't tell the page which way you turned it, so the page takes the drag
 * itself. The picture turns with the pointer (in perspective, about the viewer's eye), with the drag rig turning
 * underneath to fill the edges; when the pointer rests or is let go, the viewer reopens facing the new way, so ↑ then
 * walks where you look. A click (no drag) steps toward the spot clicked, and that step is tracked too.
 */
function initDragLook() {
  const layer = $('#pano-drag');
  const DEG = 180 / Math.PI;
  // Pixels per radian near the middle of the free viewer (it shows about 100° across its longer side).
  const focal = () => Math.max($('#pano').clientWidth, $('#pano').clientHeight) * 0.42;
  let drag = null;
  let wheelTimer;

  const unslide = (frame) => {
    if (!frame) return;
    frame.style.transition = '';
    frame.style.transform = '';
    frame.style.transformOrigin = '';
    frame.style.opacity = '';
  };
  const flatRig = () => {
    rig?.faces.forEach((x) => unslide(x.frame));
    $('#pano').classList.remove('turning');
  };
  const angle = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
  // Whether every corner of a w × h frame, turned this way, stays in front of the viewer. Chrome stops drawing an
  // embedded frame once any of it reaches round to the viewer's side, so such a frame is hidden instead (the rig
  // views around it cover that part of the scene).
  const inFront = (w, h, f, fp, dh, vp) => {
    const r = Math.PI / 180;
    const [cf, sf, ch, sh, cv, sv] = [Math.cos(-fp * r), Math.sin(-fp * r), Math.cos(dh * r), Math.sin(dh * r), Math.cos(vp * r), Math.sin(vp * r)];
    for (const x of [-w / 2, w / 2]) {
      for (const y of [-h / 2, h / 2]) {
        // Same order as the transform below: level the frame (rotateX), turn (rotateY), tilt to the view (rotateX).
        let z = -f;
        const y1 = y * cf - z * sf;
        z = y * sf + z * cf;
        const z2 = -x * sh + z * ch;
        z = y1 * sv + z2 * cv;
        if (z > -0.02 * f) return false;
      }
    }
    return true;
  };
  // Turn a flat picture the way a camera turns: rotate it about the viewer's eye, which sits one focal length in
  // front of the screen. Straight lines stay straight and the near side grows, so it reads as turning, not sliding.
  // (fh, fp): the way the picture was opened; (vh, vp): the tilt to show it at, and the way the drag now faces. Each
  // picture is first levelled (undo its own tilt), then turned and tilted, so pictures opened different ways line up.
  // The drag's vertical part is a shift up or down on top (see dragShift), not a tilt: tilting the views about the
  // eye would soon swing their corners round to the viewer's side, where Chrome stops drawing them.
  const turnFrame = (frame, fh, fp, vh, vp, shift = 0) => {
    if (!frame?.isConnected) return;
    const f = focal();
    const dh = angle(vh - fh);
    frame.style.transition = 'none';
    frame.style.transformOrigin = '50% 50%'; // the picture's own centre of view
    frame.style.opacity = inFront(frame.clientWidth, frame.clientHeight, f, fp, dh, vp) ? '' : '0';
    frame.style.transform = `translateY(${shift}px) perspective(${f}px) translateZ(${f}px) rotateX(${vp}deg) rotateY(${dh}deg) rotateX(${-fp}deg) translateZ(${-f}px)`;
  };
  // The tilt since the drag started, as a shift (looking up moves the scene down). It eases off past about 10°,
  // where the views would run out above or below; the full tilt shows once the new view loads.
  const dragShift = (d) => {
    const eased = 10 * Math.tanh((d.pitch - d.p) / 10);
    return Math.tan((eased * Math.PI) / 180) * focal();
  };
  const turnAll = (d) => {
    const shift = dragShift(d);
    // Behind it all, sky above the horizon and ground below, so any gap left between the views blends in.
    const pano = $('#pano');
    pano.classList.add('turning');
    pano.style.setProperty('--horizon', `${pano.clientHeight / 2 + Math.tan((d.p * Math.PI) / 180) * focal() + shift}px`);
    turnFrame(d.frame, d.baseH, d.baseP, d.heading, d.p, shift);
    if (rig?.pano !== d.pano) return;
    for (const x of rig.faces) {
      if (x.frame.rigReady) turnFrame(x.frame, x.h, x.p, d.heading, d.p, shift);
      else x.frame.style.opacity = '0'; // still loading: show nothing rather than a blank page
    }
  };
  // A view for the new direction finished loading while the drag goes on: put it on screen in place of the turned
  // picture, and keep turning from there. This fills the dark edges without waiting for the pointer to be let go.
  const swapIn = (d, frame, h, p) => {
    if (drag !== d || !frame.isConnected || currentEntry() !== d.entry || d.entry.pano !== d.pano) return;
    if (preloaded === frame) preloaded = null;
    ++frameGen; // nothing older replaces it
    turnFrame(frame, h, p, d.heading, d.p, dragShift(d));
    for (const f of $$('#pano iframe')) {
      if (f === frame || f === preloaded || f.classList.contains('rig')) continue;
      if (f.classList.contains('front')) {
        f.style.transition = ''; // fade out (its turn stays put)
        f.classList.remove('front', 'anticipating');
        f.classList.add('leaving');
        setTimeout(() => f.remove(), 500);
      } else f.remove();
    }
    frame.classList.add('front');
    shownFrame = frame;
    Object.assign(d, { frame, baseH: h, baseP: p });
  };

  layer.addEventListener('pointerdown', (e) => {
    const entry = currentEntry();
    if (!entry || !state.free || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    if (document.activeElement?.matches?.('input, textarea, select')) document.activeElement.blur(); // let the keys walk
    try {
      layer.setPointerCapture(e.pointerId); // keep the drag going when the pointer leaves the picture
    } catch {}
    const h = entry.heading;
    const p = entry.pitch || 0;
    if (rig?.pano !== entry.pano) buildRig(entry); // normally loaded already, a moment after the view showed
    // baseH / baseP: the direction the picture on screen was opened with (changes when a fresher view swaps in).
    const dir = shownFrame?.dir || { h, p };
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, entry, pano: entry.pano, h, p, baseH: dir.h, baseP: dir.p, heading: h, pitch: p, moved: false, frame: shownFrame };
  });

  layer.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 6) return;
      drag.moved = true;
      layer.classList.add('dragging');
      setAutoWalk(false);
    }
    const f = focal();
    // Dragging the scene to the left turns you right; dragging it down tilts the view up.
    drag.heading = (((drag.h - Math.atan2(dx, f) * DEG) % 360) + 360) % 360;
    drag.pitch = clamp(drag.p + Math.atan2(dy, f) * DEG, -80, 80);
    turnAll(drag);
    // When the pointer rests, start loading the view it points at; once drawn it swaps in, even mid-drag.
    clearTimeout(drag.preload);
    const d = drag;
    const { heading, pitch } = d;
    d.preload = setTimeout(() => {
      if (drag !== d) return;
      const frame = preloadView({ ...d.entry, heading, pitch });
      frame?.ready.then(() => swapIn(d, frame, heading, pitch));
    }, 180);
  });

  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    layer.classList.remove('dragging');
    clearTimeout(d.preload);
    const entry = currentEntry();
    if (entry !== d.entry || entry.pano !== d.pano || e.type === 'pointercancel') {
      unslide(d.frame); // a step or a new place came in meanwhile
      flatRig();
      return;
    }
    if (!d.moved) {
      // A click: step toward that part of the picture.
      const r = $('#pano').getBoundingClientRect();
      const rel = Math.atan2(e.clientX - (r.left + r.width / 2), focal()) * DEG;
      if (arrows.queue.length < 3) {
        arrows.queue.push((((entry.heading + rel) % 360) + 360) % 360);
        if (!arrows.running) runArrows();
      }
      return;
    }
    // Let go (about) where a freshly swapped-in view already faces: keep it, nothing to reload.
    if (Math.abs(angle(d.heading - d.baseH)) < 1 && Math.abs(d.pitch - d.baseP) < 1) {
      unslide(d.frame);
      flatRig();
      scheduleRig();
      if (d.baseH !== d.h || d.baseP !== d.p) {
        entry.heading = d.baseH;
        entry.pitch = d.baseP;
        nav.lastWalk = Date.now();
        renderNav();
        updateHash();
        preloadNext();
      }
      return;
    }
    if (d.frame) d.frame.style.transition = ''; // it stays turned until the new view fades in over it
    entry.heading = d.heading;
    entry.pitch = d.pitch;
    nav.lastWalk = Date.now();
    renderNav();
    updateHash();
    // The picture and the rig stay turned until the new view fades in over them.
    showImagery(entry).then((shown) => {
      if (drag) return; // already dragging again: that drag turns them
      flatRig();
      if (!shown) unslide(d.frame);
      else if (currentEntry() === entry) preloadNext();
    });
  };
  window.addEventListener('resize', sizeRig);
  layer.addEventListener('pointerup', end);
  layer.addEventListener('pointercancel', end);

  // The mouse wheel zooms Google's viewer: let it through for a moment (the zoom isn't tracked).
  layer.addEventListener(
    'wheel',
    () => {
      layer.style.pointerEvents = 'none';
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => (layer.style.pointerEvents = ''), 1500);
    },
    { passive: true },
  );
}

/** Turn the view; quick repeated presses are combined into one reload of the viewer. */
let turnTimer;
function turnView(heading) {
  const entry = currentEntry();
  if (!entry) return;
  entry.heading = (heading + 360) % 360;
  nav.lastWalk = Date.now();
  renderNav();
  updateHash();
  clearTimeout(turnTimer);
  turnTimer = setTimeout(() => {
    if (currentEntry() !== entry) return;
    showImagery(entry).then(() => currentEntry() === entry && preloadNext()); // "straight ahead" changed
  }, state.free ? 250 : 0);
}

function dirWords(rel) {
  const a = Math.abs(rel);
  const side = rel < 0 ? 'left' : 'right';
  if (a < 20) return 'straight ahead';
  if (a < 65) return `ahead on your ${side}`;
  if (a < 115) return `to your ${side}`;
  if (a < 160) return `behind you, ${side}`;
  return 'behind you';
}

function renderNav() {
  const box = $('#nav');
  const entry = currentEntry();
  if (!nav.target || !entry) {
    box.hidden = true;
    return;
  }
  const t = nav.target;
  const d = distance(entry, t);
  const rel = angleDiff(entry.heading, bearing(entry, t));
  const arrived = nav.arrived && d <= 150;
  box.hidden = false;
  box.classList.toggle('arrived', arrived);
  $('#nav-label').textContent = arrived ? 'You’ve arrived at' : 'Walking to';
  $('#nav-name').textContent = t.name;
  $('#nav-name').title = t.local ? `${t.name} (${t.local})` : t.name;
  const guide = routeGuide(entry);
  const walk = guide && !arrived ? ` (${fmtDist(guide.remaining)} on foot)` : '';
  $('#nav-dist').textContent =
    `${fmtDist(d)}${walk} · ${d < 15 ? 'right here' : dirWords(rel)}` + (nav.steps ? ` · ${nav.steps} step${nav.steps === 1 ? '' : 's'}` : '');
  $('#nav-face svg').style.transform = `rotate(${rel}deg)`;

  const pad = $('#nav-pad');
  $$('.nav-step', pad).forEach((b) => b.remove());
  const links = navLinks();
  const best = arrived ? null : bestLink(links, entry);
  const R = pad.clientWidth / 2 - 18;
  for (const l of links) {
    const a = angleDiff(entry.heading, l.heading);
    const b = document.createElement('button');
    b.className = `nav-step${l === best ? ' best' : ''}`;
    b.style.transform = `translate(${(Math.sin(a * RAD) * R).toFixed(1)}px, ${(-Math.cos(a * RAD) * R).toFixed(1)}px) rotate(${a.toFixed(1)}deg)`;
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
    const label = `Step ${dirWords(a)}${l.description ? ` along ${l.description}` : ''}${l === best ? ' — toward your destination' : ''}`;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.disabled = nav.busy;
    b.addEventListener('click', () => {
      setAutoWalk(false);
      navStep(l);
    });
    pad.appendChild(b);
  }
  const hint = $('#nav-hint');
  if (!nav.data) hint.textContent = 'Finding the way…';
  else if (!links.length) hint.textContent = 'No way on from this spot — try Drop me there.';
  else if (arrived) hint.textContent = 'Look around, or pick another sight from the list.';
  else
    hint.textContent = state.free
      ? 'Walk with these arrows, the ↑ ↓ ← → keys or a click on the picture; the green one tends to lead toward it.'
      : 'Use these arrows or the ones in the picture; the green one tends to lead toward it.';
}

/** Destination marker, a dashed line to it and the trail walked so far. */
function drawNavMap(fit = false) {
  navLayer.clearLayers();
  const entry = currentEntry();
  if (!nav.target || !entry) return;
  const here = [entry.lat, entry.lng];
  const there = [nav.target.lat, nav.target.lng];
  if (nav.route) L.polyline(nav.route.map((p) => [p.lat, p.lng]), { color: '#f59e0b', weight: 3, opacity: 0.85, interactive: false }).addTo(navLayer);
  else L.polyline([here, there], { color: '#f59e0b', weight: 2, dashArray: '4 6', opacity: 0.9, interactive: false }).addTo(navLayer);
  if (nav.trail.length > 1) L.polyline(nav.trail, { color: '#22c55e', weight: 3, opacity: 0.9, interactive: false }).addTo(navLayer);
  if (fit) miniMap.fitBounds([here, there], { padding: [22, 22], maxZoom: 17 });
}

/* ---------------------------------------------------------------- Top spots & recommendations */
// One "spots" at a time: the top spots inside the active filter, or recommended stunning places.
const spots = { kind: null, list: [], i: -1, title: '', loading: false, gen: 0, skipped: 0 };
let topData = null;
const loadTopData = () => (topData ??= fetch('data/topspots.json?v=10').then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))).catch((e) => ((topData = null), Promise.reject(e))));

function mergeSpots(lists, limit) {
  const all = lists.flat().sort((a, b) => b.links - a.links);
  const kept = [];
  for (const it of all) {
    if (kept.some((k) => k.name === it.name || distance(k, it) < 120)) continue;
    kept.push(it);
    if (kept.length >= limit) break;
  }
  return kept;
}

/** The famous places inside the active filter: pre-built country lists, plus a live lookup for a city or area. */
async function buildTopSpots(gen) {
  const data = await loadTopData();
  // Each place may carry a pre-chosen view (see tools/build_topviews.html): panorama, where it stands, and direction.
  // A panorama of 0 marks a place checked by hand that no Street View shows, so it is left out.
  const fromData = (iso) =>
    (data[iso] || [])
      .filter((x) => x[5] !== 0)
      .map(([name, lat, lng, links, kind, pano, plat, plng, heading, pitch]) => ({
        name, lat, lng, links, kind, iso, view: pano ? { pano, lat: plat, lng: plng, heading, pitch } : null,
      }));
  const everything = () => Object.keys(data).flatMap(fromData);
  if (state.mode === 'countries') {
    const ticked = COUNTRIES.filter((c) => state.selected.has(c.id));
    const isos = ticked.length && ticked.length < COUNTRIES.length ? ticked.map((c) => c.iso2) : Object.keys(data);
    const title = ticked.length === 1 ? `${flag(ticked[0].iso2)} ${ticked[0].name}` : isos.length === Object.keys(data).length ? 'the world' : `${isos.length} countries`;
    return { list: mergeSpots(isos.map(fromData), 60), title };
  }
  if (state.mode === 'area' && state.area) {
    const b = state.area;
    const inside = (it) => it.lat >= b.s && it.lat <= b.n && (b.w <= b.e ? it.lng >= b.w && it.lng <= b.e : it.lng >= b.w || it.lng <= b.e);
    const local = everything().filter(inside);
    showTour({ list: mergeSpots([local], 50), title: 'your map area' }, gen, true);
    // Live lookup around the area's centre (up to 10 km); larger areas rely on the country lists.
    const mid = { lat: (b.s + b.n) / 2, lng: wrapLng(b.w + ((b.e - b.w + 360) % 360) / 2) };
    const halfDiag = distance({ lat: b.s, lng: b.w }, { lat: b.n, lng: b.e }) / 2000;
    const live = halfDiag < 40 ? await famousPlaces({ ...mid, km: Math.min(10, halfDiag) }).catch(() => []) : [];
    return { list: mergeSpots([local, live.filter(inside)], 50), title: 'your map area' };
  }
  if (state.mode === 'city' && state.city) {
    let c = state.city;
    if (c.pending) {
      c = cachedCity(c.pending) || (await resolveCity(c.pending).catch(() => null));
      if (c && state.city?.pending) setCity(c);
    }
    if (!c || c.pending) return { list: [], title: state.city.name };
    const km = clamp(Math.sqrt(c.areaKm2 / Math.PI), 3, 15);
    const inside = (it) => (c.geom ? inCity(c, it.lat, it.lng) : distance(c.center, it) <= km * 1000);
    const local = everything().filter(inside);
    showTour({ list: mergeSpots([local], 50), title: c.name }, gen, true);
    const live = await famousPlaces({ ...c.center, km }).catch(() => []);
    return { list: mergeSpots([local, live.filter(inside)], 50), title: c.name };
  }
  return { list: [], title: '' };
}

/** Show a (possibly partial) list; keeps the current spot if it is still in it. */
function showTour({ list, title }, gen, partial = false) {
  if (gen !== spots.gen) return;
  const current = spots.list[spots.i];
  spots.list = list;
  spots.title = title;
  spots.loading = partial;
  if (current) spots.i = list.findIndex((it) => it.name === current.name);
  renderSpotbar();
}

async function startTopSpots({ jump = true } = {}) {
  const gen = ++spots.gen;
  Object.assign(spots, { kind: 'top', list: [], i: -1, title: '', loading: true, skipped: 0 });
  document.body.classList.add('touring');
  $('#top-btn').setAttribute('aria-pressed', 'true');
  renderSpotbar();
  try {
    const result = await buildTopSpots(gen);
    if (gen !== spots.gen) return;
    showTour(result, gen);
    if (!spots.list.length) return;
    if (jump && spots.i < 0) gotoSpot(0, 1);
  } catch {
    if (gen !== spots.gen) return;
    spots.loading = false;
    renderSpotbar();
    toast('Couldn’t load the top spots just now — please try again.', true);
  }
}

function startRecommend() {
  if (spots.kind !== 'rec') {
    ++spots.gen;
    const list = [...RECOMMENDED]
      .sort(() => Math.random() - 0.5)
      .map(([name, country, why, lat, lng, heading, pitch, pano]) => ({ name, country, why, lat, lng, view: { pano, lat, lng, heading, pitch } }));
    Object.assign(spots, { kind: 'rec', list, i: -1, title: '', loading: false, skipped: 0 });
    document.body.classList.add('touring');
    $('#top-btn').setAttribute('aria-pressed', 'false');
  }
  gotoSpot(spots.i + 1, 1);
}

function endTour() {
  ++spots.gen;
  Object.assign(spots, { kind: null, list: [], i: -1 });
  document.body.classList.remove('touring');
  $('#top-btn').setAttribute('aria-pressed', 'false');
  renderSpotbar();
}

/** Drop at spot i (wrapping around); spots without Street View nearby are skipped in the same direction. */
async function gotoSpot(i, dir = 1) {
  const n = spots.list.length;
  if (!n || !state.ready) return;
  i = ((i % n) + n) % n;
  spots.i = i;
  renderSpotbar();
  const it = spots.list[i];
  const gen = spots.gen;
  stopAutoTimer();
  const token = startSearch();
  setStatus(`Going to ${it.name}…`);
  const v = await spotView(it);
  if (token.cancelled || gen !== spots.gen || spots.list[spots.i] !== it) return;
  endSearch(token);
  if (!v) {
    if (++spots.skipped < Math.min(6, n)) {
      toast(`No Street View near ${it.name} — skipping it.`, false, 2500);
      spots.list.splice(i, 1);
      return gotoSpot(dir > 0 ? i : i - 1, dir);
    }
    spots.skipped = 0;
    toast('No Street View near these spots just now.', true);
    return;
  }
  spots.skipped = 0;
  openAt(v.data, { heading: v.heading, pitch: v.pitch, zoom: 0 }, { elsewhere: spots.kind === 'rec' });
  // Look up the next place's view now, so › tends to be quick.
  const nextIt = spots.list[(i + 1) % spots.list.length];
  if (nextIt && nextIt !== it) spotView(nextIt).catch(() => {});
  if (state.mode === 'city' && spots.kind === 'top') loadSights(currentEntry());
  renderSpotbar();
}

function renderSpotbar() {
  const bar = $('#spotbar');
  bar.hidden = !spots.kind;
  if (!spots.kind) return;
  const it = spots.list[spots.i];
  const n = spots.list.length;
  const pos = it ? ` · ${spots.i + 1} / ${n}${spots.loading ? '…' : ''}` : '';
  if (spots.kind === 'rec') {
    $('#spot-label').textContent = `✨ Recommended${pos}`;
    $('#spot-name').textContent = it ? it.name : 'Finding a stunning place…';
    $('#spot-sub').textContent = it ? `${it.country} — ${it.why}` : '';
  } else {
    $('#spot-label').textContent = `★ Top spots in ${spots.title || '…'}${pos}`;
    $('#spot-name').textContent = it ? it.name : spots.loading ? 'Finding the best-known places…' : n ? `${n} places — press › to start` : 'No famous places found here';
    $('#spot-sub').textContent = it ? [it.kind, it.iso && state.mode === 'countries' ? COUNTRIES.find((c) => c.iso2 === it.iso)?.name : ''].filter(Boolean).join(' · ') : '';
  }
  $('#spot-name').title = it?.name || '';
  $('#spot-prev').disabled = $('#spot-next').disabled = n < 1;
  fitSpotbar();
}

// The panel is collapsed by default (one line each); the toggle shows only when there is more text to see.
// Once opened it stays open for the following places, until closed again or the page reloads.
let spotExpanded = false;
function fitSpotbar() {
  const bar = $('#spotbar');
  bar.classList.toggle('expanded', spotExpanded);
  const cut = (el) => el.scrollWidth > el.clientWidth + 1;
  // Measure in the collapsed layout, so the toggle doesn't vanish just because everything fits once expanded.
  bar.classList.remove('expanded');
  const more = cut($('#spot-sub')) || cut($('#spot-name'));
  bar.classList.toggle('expanded', spotExpanded);
  const btn = $('#spot-more');
  btn.hidden = !more;
  bar.classList.toggle('can-expand', more);
  btn.setAttribute('aria-expanded', String(spotExpanded && more));
  const label = spotExpanded ? 'Show less' : 'Show the full description';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}
function toggleSpotbar() {
  if ($('#spot-more').hidden) return;
  spotExpanded = !spotExpanded;
  fitSpotbar();
}

// Top spots follow the filter: when it changes, the list is rebuilt (without jumping away on every tick).
let tourRefresh;
function refreshTopSpots() {
  if (spots.kind !== 'top') return;
  clearTimeout(tourRefresh);
  tourRefresh = setTimeout(() => startTopSpots({ jump: false }), 500);
}

/* ---------------------------------------------------------------- Mystery mode: guess on a map */
let guessMap, guessLayer, guessPin;
function openGuess() {
  const entry = currentEntry();
  if (!entry || !state.opts.stealth) return;
  toggleDrawer(null);
  $('#guess-dialog').showModal();
  if (!guessMap) {
    guessMap = baseMap('guess-map', [20, 0], 2);
    guessLayer = L.layerGroup().addTo(guessMap);
    guessMap.on('click', (e) => placeGuess(e.latlng));
  }
  requestAnimationFrame(() => guessMap.invalidateSize());
  guessLayer.clearLayers();
  guessPin = null;
  if (entry.guess) showGuessResult(entry);
  else {
    $('#guess-msg').textContent = 'Click the map to place your guess, then lock it in.';
    $('#guess-lock').hidden = false;
    $('#guess-lock').disabled = true;
    $('#guess-next').hidden = true;
    guessMap.setView([20, 0], 2);
  }
  renderScore();
}
function placeGuess(ll) {
  const entry = currentEntry();
  if (!entry || entry.guess) return;
  if (guessPin) guessPin.setLatLng(ll);
  else guessPin = L.circleMarker(ll, { radius: 8, color: '#fff', weight: 2, fillColor: '#f59e0b', fillOpacity: 1 }).addTo(guessLayer);
  $('#guess-lock').disabled = false;
}
function lockGuess() {
  const entry = currentEntry();
  if (!entry || !guessPin || entry.guess) return;
  const g = guessPin.getLatLng();
  const at = { lat: g.lat, lng: wrapLng(g.lng) };
  const d = distance(at, entry);
  const points = Math.round(5000 * Math.exp(-d / 2_000_000)); // 5,000 for a bullseye, fading with distance
  entry.guess = { ...at, d, points };
  const sc = state.score;
  sc.rounds++;
  sc.total += points;
  sc.best = Math.min(sc.best, d);
  showGuessResult(entry);
  renderInfo();
  renderScore();
  renderModes();
}
function showGuessResult(entry) {
  const g = entry.guess;
  guessLayer.clearLayers();
  const truth = [entry.lat, entry.lng];
  const mine = [g.lat, g.lng];
  L.polyline([mine, truth], { color: '#f59e0b', weight: 2, dashArray: '5 7', interactive: false }).addTo(guessLayer);
  L.circleMarker(mine, { radius: 8, color: '#fff', weight: 2, fillColor: '#f59e0b', fillOpacity: 1 }).bindTooltip('Your guess').addTo(guessLayer);
  L.circleMarker(truth, { radius: 8, color: '#fff', weight: 2, fillColor: '#14b8a6', fillOpacity: 1 }).bindTooltip('Actual spot').addTo(guessLayer);
  guessMap.fitBounds([mine, truth], { padding: [40, 40], maxZoom: 12 });
  const place = [entry.desc, entry.country || entry.cityCountry].filter(Boolean).join(', ');
  $('#guess-msg').innerHTML = `<b>${fmtDist(g.d)}</b> away — <b>${g.points.toLocaleString('en')}</b> points.${place ? ` It was ${esc(place)}.` : ''}`;
  $('#guess-lock').hidden = true;
  $('#guess-next').hidden = false;
}
function renderScore() {
  const sc = state.score;
  $('#guess-score').innerHTML = sc.rounds ? `Round ${sc.rounds} · <b>${sc.total.toLocaleString('en')}</b> points` : '';
}

/* ---------------------------------------------------------------- gallery (local) */
function galleryItems() {
  return store.get('gallery', []);
}
function saveToGallery() {
  const entry = state.history[state.index];
  if (!entry) return;
  const items = galleryItems();
  if (items.some((g) => g.pano === entry.pano)) return toast('Already in your gallery.');
  items.unshift({
    pano: entry.pano,
    lat: entry.lat,
    lng: entry.lng,
    heading: entry.heading,
    pitch: entry.pitch,
    zoom: entry.zoom,
    desc: entry.desc,
    country: entry.country || entry.cityCountry,
    iso2: entry.iso2,
    city: entry.city,
    date: entry.date,
    saved: Date.now(),
  });
  store.set('gallery', items.slice(0, 200));
  toast('Saved to your gallery ⭐');
}
function renderGallery() {
  const grid = $('#gallery-grid');
  const items = galleryItems();
  const key = apiKey();
  if (!items.length) {
    grid.innerHTML = '<p class="g-empty">Nothing saved yet. Open <b>Share</b> and press <b>Save to my gallery</b> on a view you like.</p>';
    return;
  }
  grid.innerHTML = items
    .map((g, i) => {
      const title = [g.desc, g.city].filter(Boolean).join(', ') || 'Unnamed road';
      const thumb = key
        ? `https://maps.googleapis.com/maps/api/streetview?${new URLSearchParams({ size: '400x225', pano: g.pano, heading: Math.round(g.heading), pitch: Math.round(g.pitch), key })}`
        : '';
      return `<div class="g-card">
        <div class="g-thumb" ${thumb ? `data-src="${esc(thumb)}"` : ''}>${g.iso2 ? flag(g.iso2) : '🌍'}</div>
        <div class="g-body"><span class="g-title" title="${esc(title)}">${esc(title)}</span>
        <span class="g-sub">${esc(g.country || '')}${g.date ? ' · ' + esc(fmtDate(g.date)) : ''}</span></div>
        <div class="g-actions"><button class="btn btn-small" data-open="${i}">Open</button><button class="btn btn-small" data-remove="${i}">Remove</button></div>
      </div>`;
    })
    .join('');
  // Thumbnails need a key with the Street View Static API; otherwise the flag stays.
  $$('.g-thumb[data-src]', grid).forEach((el) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 100) {
        el.style.backgroundImage = `url("${img.src}")`;
        el.textContent = '';
      }
    };
    img.src = el.dataset.src;
  });
}
async function openGalleryItem(i) {
  const g = galleryItems()[i];
  if (!g || !state.ready) return;
  $('#gallery-dialog').close();
  const data = (await panoById(g.pano)) || (await panoNear(g.lat, g.lng, 100, { indoor: true }));
  if (!data) return toast('That view is no longer available.', true);
  openAt(data, { heading: g.heading, pitch: g.pitch, zoom: g.zoom });
}

/* ---------------------------------------------------------------- area picker */
let areaMap;
function openAreaPicker() {
  toggleDrawer(null);
  $('#area-dialog').showModal();
  const center = miniMap.getCenter();
  const zoom = Math.max(3, miniMap.getZoom());
  if (!areaMap) areaMap = baseMap('area-map', center, zoom);
  else areaMap.setView(center, zoom);
  requestAnimationFrame(() => areaMap.invalidateSize());
}
function useArea() {
  const b = areaMap.getBounds();
  let w = b.getWest(), e = b.getEast();
  if (e - w >= 360) [w, e] = [-180, 180];
  else [w, e] = [wrapLng(w), wrapLng(e)];
  state.area = { s: Math.max(-85, b.getSouth()), w, n: Math.min(85, b.getNorth()), e };
  store.set('area', state.area);
  $('#area-dialog').close();
  setMode('area');
  go();
}

/* ---------------------------------------------------------------- city search */
const city = { items: [], active: -1, ctrl: null, timer: null };

function renderSuggestions() {
  const ul = $('#city-suggest');
  const input = $('#city-input');
  if (!city.items.length) {
    ul.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    return;
  }
  ul.innerHTML = city.items
    .map((s, i) =>
      s.empty
        ? `<li class="s-empty">${esc(s.empty)}</li>`
        : s.countryOf
        ? `<li role="option" id="sugg-${i}" data-i="${i}" aria-selected="${i === city.active}">
          <span class="s-flag">${flag(s.countryOf.iso2)}</span>
          <span class="s-main"><span class="s-name">${esc(s.countryOf.name)}</span><span class="s-sub">Anywhere in this country</span></span>
          <span class="s-kind country">Country</span></li>`
        : `<li role="option" id="sugg-${i}" data-i="${i}" aria-selected="${i === city.active}">
          <span class="s-flag">${s.countryCode?.length === 2 ? flag(s.countryCode) : '📍'}</span>
          <span class="s-main"><span class="s-name">${esc(s.name)}</span><span class="s-sub">${esc([s.state, s.country].filter(Boolean).join(', '))}</span></span>
          <span class="s-kind">${esc(s.kind)}</span></li>`,
    )
    .join('');
  ul.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-activedescendant', city.active >= 0 ? `sugg-${city.active}` : '');
}

function closeSuggestions() {
  city.items = [];
  city.active = -1;
  renderSuggestions();
}

/** Countries with Street View whose name (or code) matches the query, best matches first. */
function matchCountries(q) {
  const ql = q.toLowerCase();
  const starts = COUNTRIES.filter((c) => c.name.toLowerCase().startsWith(ql) || c.iso2.toLowerCase() === ql);
  const inside = COUNTRIES.filter((c) => !starts.includes(c) && c.name.toLowerCase().includes(ql));
  return [...starts, ...inside].slice(0, 3).map((c) => ({ countryOf: c }));
}

function onCityInput() {
  const q = $('#city-input').value.trim();
  clearTimeout(city.timer);
  city.ctrl?.abort();
  if (q.length < 2) return closeSuggestions();
  // Countries show up straight away; cities follow from Photon.
  const countries = matchCountries(q);
  city.items = countries;
  city.active = countries.length ? 0 : -1;
  renderSuggestions();
  city.timer = setTimeout(async () => {
    city.ctrl = new AbortController();
    try {
      const items = [...countries, ...(await suggestCities(q, city.ctrl.signal))];
      city.items = items.length ? items : [{ empty: 'No matching places — press Enter to search anyway.' }];
      city.active = items.length ? 0 : -1;
      renderSuggestions();
    } catch (e) {
      if (e.name !== 'AbortError' && !countries.length) {
        city.items = [{ empty: 'Suggestions unavailable — press Enter to search.' }];
        city.active = -1;
        renderSuggestions();
      }
    }
  }, 250);
}

async function chooseCity(suggestion, { fromDice = false } = {}) {
  if (suggestion?.countryOf) return chooseCountry(suggestion.countryOf);
  // A suggestion request still in flight would otherwise reopen the list.
  clearTimeout(city.timer);
  city.ctrl?.abort();
  closeSuggestions();
  const input = $('#city-input');
  const typedText = typeof suggestion === 'string' ? suggestion : null;
  const label = typedText || [suggestion.name, suggestion.country].filter(Boolean).join(', ');
  input.value = label;
  input.blur();
  toggleDrawer(null);
  cancelSearch();
  stopAutoTimer();
  const token = startSearch();
  setStatus(`Finding a street in ${typedText || suggestion.name}…`);
  try {
    // Typed and submitted without picking a suggestion: take the best match from the fast autocomplete.
    if (typedText) {
      const [top] = await suggestCities(typedText).catch(() => []);
      if (token.cancelled) return;
      if (top) suggestion = top;
    }
    // The boundary lookup (Nominatim, about a request a second) runs alongside a quick first drop near the
    // centre found through Photon, which has no such wait.
    const resolving = resolveCity(suggestion).catch(() => null);
    const quick = typeof suggestion === 'object' ? await quickCityDrop(suggestion, token) : null;
    if (token.cancelled) return;
    const sug = suggestion;
    if (quick) {
      endSearch(token);
      const name = sug.name;
      const cityLabel = [name, sug.state && sug.state !== name ? sug.state : '', sug.country].filter(Boolean).join(', ');
      state.city = { pending: sug, name, label: cityLabel, country: sug.country };
      store.set('city', { name, label: cityLabel, osmType: sug.osmType, osmId: sug.osmId });
      setMode('city');
      showResult({ data: quick.data });
      miniMap.setView([currentEntry().lat, currentEntry().lng], 13);
      loadSights(currentEntry());
      input.value = '';
    }
    const c = await resolving;
    if (quick && state.city?.pending !== sug) return; // moved on in the meantime
    if (!c) {
      if (quick) return; // keep exploring; the next drop tries the lookup again
      if (fromDice) return randomCity();
      endSearch(token);
      toast(`Couldn't find a place called “${label}”.`, true);
      return;
    }
    if (quick) c.pool.push(...quick.pois.filter((q) => inCity(c, q.lat, q.lng)));
    c.fromDice = fromDice;
    setCity(c);
    input.value = '';
    if (quick) {
      rememberCity(c);
      return;
    }
    endSearch(token);
    if (state.ready) go();
  } catch (e) {
    if (fromDice) return randomCity();
    endSearch(token);
    toast(`City lookup failed (${e.message}). Please try again in a moment.`, true, 5000);
  }
}

/**
 * A first street for a newly chosen city, found without waiting for its boundary: random spots near the
 * centre, checked for shops and cafés through Photon, then the nearest official Street View to one of them.
 */
async function quickCityDrop(sug, token) {
  if (!state.ready || !Number.isFinite(sug.lat) || !Number.isFinite(sug.lng)) return null;
  const e = sug.extent; // [minLon, maxLat, maxLon, minLat]
  const span = e ? distance({ lat: e[3], lng: e[0] }, { lat: e[1], lng: e[2] }) : 8000;
  const sigma = clamp(span * 0.12, 400, 3500);
  const pois = [];
  for (let attempt = 0; attempt < 3 && !token.cancelled; attempt++) {
    const p = offset(sug.lat, sug.lng, gaussian() * sigma, gaussian() * sigma);
    const found = await photonPOIs(p.lat, p.lng).catch(() => []);
    pois.push(...found);
    if (!found.length || token.cancelled) continue;
    const data = await Promise.any(
      sample(found, 4).map(async (q) => {
        const j = offset(q.lat, q.lng, gaussian() * 40, gaussian() * 40);
        const d = await panoNear(j.lat, j.lng, 120, state.opts);
        if (!d) throw new Error('none');
        return d;
      }),
    ).catch(() => null);
    if (data) return { data, pois };
  }
  return null;
}

/**
 * 🎲 A random big city that Street View covers. Only cities in covered countries are considered, and each
 * candidate is checked for official Street View near its centre before it is picked. If one still fails
 * later, another is picked quietly.
 */
const dice = { tries: 0, busy: false };
function freshRandomCity() {
  dice.tries = 0; // a click starts over; quiet retries count up from here
  randomCity();
}
const COVERED = new Set(COUNTRIES.map((c) => c.iso2));
async function randomCity() {
  if (dice.busy || !state.ready) return;
  if (++dice.tries > 4) {
    dice.tries = 0;
    setStatus(null);
    toast('Couldn’t reach Street View just now — please try again in a moment.', true);
    return;
  }
  dice.busy = true;
  toggleDrawer(null);
  cancelSearch();
  stopAutoTimer();
  try {
    setStatus('Picking a city with Street View…');
    const places = await loadPlaces();
    const big = places.filter((p) => p.pop >= 1_000_000 && COVERED.has(p.iso2));
    const current = state.city?.name;
    let chosen = null;
    for (let round = 0; round < 4 && !chosen; round++) {
      const batch = sample(big.filter((p) => p.name !== current), 4);
      if (!batch.length) break;
      chosen = await new Promise((resolve) => {
        let left = batch.length;
        for (const p of batch)
          panoNear(p.lat, p.lng, 1500, {}).then((data) => {
            if (data) resolve({ p, data });
            else if (--left === 0) resolve(null);
          });
      });
    }
    if (!chosen) throw new Error('no covered city found');
    dice.busy = false;
    const { p, data } = chosen;
    const country = p.country || COUNTRIES.find((c) => c.iso2 === p.iso2)?.name || '';
    const pending = { name: p.name, country, countryCode: p.iso2, lat: p.lat, lng: p.lng, kind: 'city' };
    // The coverage check already found official Street View in the city's central area: show it straight
    // away, and look up the city's outline in the background for the next drops.
    state.city = { pending, name: p.name, label: [p.name, country].filter(Boolean).join(', '), country, fromDice: true };
    dice.tries = 0;
    store.set('city', { name: p.name, label: state.city.label });
    setMode('city');
    setStatus(null);
    showResult({ data });
    miniMap.setView([currentEntry().lat, currentEntry().lng], 12);
    loadSights(currentEntry());
    resolveCity(pending)
      .then((c) => {
        if (!c || state.city?.pending !== pending) return;
        setCity(c, { recent: !state.opts.stealth });
        rememberCity(c);
      })
      .catch(() => {});
  } catch {
    dice.busy = false;
    setStatus(null);
    toast('Couldn’t pick a city just now — please try again.', true);
  }
}

/* ---------------------------------------------------------------- key dialog (optional) */
function openKeyDialog(message, isError = false) {
  const dlg = $('#key-dialog');
  const msg = $('#key-msg');
  if (message) msg.textContent = message;
  msg.classList.toggle('error', isError);
  $('#key-input').value = store.get('apiKey', '') || window.WANDERDROP_CONFIG?.googleMapsApiKey || '';
  $('#key-remove').hidden = !store.get('apiKey', '');
  if (!dlg.open) dlg.showModal();
}

/* ---------------------------------------------------------------- wiring */
function wire() {
  $('#go-btn').addEventListener('click', go);
  $('#stop-btn').addEventListener('click', stopAll);
  $('#status-cancel').addEventListener('click', cancelSearch);
  $('#prev-btn').addEventListener('click', () => gotoIndex(state.index - 1));
  $('#next-btn').addEventListener('click', () => gotoIndex(state.index + 1));
  $('#where-btn').addEventListener('click', () => ($('#where-drawer').classList.contains('open') ? toggleDrawer(null) : openFilters()));
  $('#modes-btn').addEventListener('click', () => toggleDrawer('modes'));
  $('#share-btn').addEventListener('click', () => toggleDrawer('share'));
  $$('[data-drawer-close]').forEach((b) => b.addEventListener('click', () => toggleDrawer(null)));
  $('#scope-change').addEventListener('click', openFilters);
  $('#area-btn').addEventListener('click', openAreaPicker);
  $('#area-use').addEventListener('click', useArea);
  $('#scope-clear').addEventListener('click', () => {
    cancelSearch();
    setMode('countries');
  });
  $('#guess-btn').addEventListener('click', openGuess);
  $('#top-btn').addEventListener('click', () => (spots.kind === 'top' ? endTour() : startTopSpots()));
  $('#rec-btn').addEventListener('click', startRecommend);
  $('#spot-prev').addEventListener('click', () => gotoSpot(spots.i - 1, -1));
  $('#spot-next').addEventListener('click', () => gotoSpot(spots.i + 1, 1));
  $('#spot-close').addEventListener('click', endTour);
  $('#spot-more').addEventListener('click', toggleSpotbar);
  $('#spot-info').addEventListener('click', toggleSpotbar);
  window.addEventListener('resize', () => { if (spots.kind) fitSpotbar(); });
  $('#help-btn-2').addEventListener('click', () => $('#about-dialog').showModal());
  $('#guess-lock').addEventListener('click', lockGuess);
  $('#guess-next').addEventListener('click', () => {
    $('#guess-dialog').close();
    go();
  });
  $('#copy-coords').addEventListener('click', async () => {
    const entry = currentEntry();
    if (!entry) return;
    const text = `${entry.lat.toFixed(6)}, ${entry.lng.toFixed(6)}`;
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${text}`);
    } catch {
      toast(text, false, 6000);
    }
  });
  $('#reveal-btn').addEventListener('click', () => {
    state.opts.stealth = false;
    $('#opt-stealth').checked = false;
    store.set('stealth', false);
    applyStealth();
  });
  $('#minimap-toggle').addEventListener('click', () => {
    $('#minimap').classList.toggle('big');
    setTimeout(() => miniMap.invalidateSize(), 230);
  });

  // Share
  $('#share-hidden').addEventListener('change', renderShare);
  $('#copy-btn').addEventListener('click', async () => {
    const input = $('#share-url');
    try {
      await navigator.clipboard.writeText(input.value);
    } catch {
      input.select();
      document.execCommand?.('copy');
    }
    toast('Link copied');
  });
  $('#save-btn').addEventListener('click', saveToGallery);

  // Dialogs
  $$('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
  $('#about-btn').addEventListener('click', () => $('#about-dialog').showModal());
  $('#gallery-btn').addEventListener('click', () => {
    renderGallery();
    $('#gallery-dialog').showModal();
  });
  $('#gallery-grid').addEventListener('click', (e) => {
    const open = e.target.closest('[data-open]');
    const rm = e.target.closest('[data-remove]');
    if (open) openGalleryItem(Number(open.dataset.open));
    if (rm) {
      const items = galleryItems();
      items.splice(Number(rm.dataset.remove), 1);
      store.set('gallery', items);
      renderGallery();
    }
  });
  $('#key-btn').addEventListener('click', () => openKeyDialog());
  $('#key-form').addEventListener('submit', (e) => {
    const key = $('#key-input').value.trim();
    if (!key) {
      e.preventDefault();
      $('#key-input').focus();
      return;
    }
    store.set('apiKey', key);
    location.reload();
  });
  $('#key-remove').addEventListener('click', () => {
    store.set('apiKey', '');
    location.reload();
  });

  // City search
  const input = $('#city-input');
  input.addEventListener('input', onCityInput);
  input.addEventListener('focus', () => toggleDrawer(null)); // keep the suggestions visible
  input.addEventListener('keydown', (e) => {
    const n = city.items.filter((s) => !s.empty).length;
    if (e.key === 'ArrowDown' && n) {
      e.preventDefault();
      city.active = (city.active + 1) % n;
      renderSuggestions();
    } else if (e.key === 'ArrowUp' && n) {
      e.preventDefault();
      city.active = (city.active - 1 + n) % n;
      renderSuggestions();
    } else if (e.key === 'Escape') {
      closeSuggestions();
      input.blur();
    }
  });
  input.addEventListener('blur', () => setTimeout(closeSuggestions, 150));
  $('#city-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = input.value.trim();
    const chosen = city.items[city.active];
    if (chosen && !chosen.empty) chooseCity(chosen);
    else if (q.length >= 2) chooseCity(q);
    else input.focus();
  });
  $('#city-suggest').addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-i]');
    if (!li) return;
    e.preventDefault();
    chooseCity(city.items[Number(li.dataset.i)]);
  });
  $('#city-dice').addEventListener('click', freshRandomCity);
  $('#sights-cats').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    state.sightsCat = b.dataset.cat;
    renderSights();
  });

  // Sights list
  setSightsExpanded(store.get('sightsPanel', null) ?? !matchMedia('(max-width: 760px)').matches);
  $('#sights-toggle').addEventListener('click', () => setSightsExpanded($('#sights-toggle').getAttribute('aria-expanded') !== 'true', true));
  $('.sights-sort').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sort]');
    if (!b) return;
    state.sightsSort = b.dataset.sort;
    store.set('sightsSort', state.sightsSort);
    renderSights();
  });
  $('#sights-body').addEventListener('click', (e) => {
    const walk = e.target.closest('[data-walk]');
    const drop = e.target.closest('[data-drop]');
    const main = e.target.closest('.sight-main');
    if (e.target.closest('#sights-retry')) {
      const s = currentEntry()?.sights;
      if (s) fetchSights(s);
    } else if (walk) startNav(sightAt(Number(walk.dataset.walk)));
    else if (drop) dropAtSight(sightAt(Number(drop.dataset.drop)));
    else if (main) openSight(Number(main.closest('.sight').dataset.i));
  });

  // Walking guide
  $('#nav-face').addEventListener('click', () => {
    const entry = currentEntry();
    if (entry && nav.target) turnView(bearing(entry, nav.target));
  });
  $('#nav-drop').addEventListener('click', () => dropAtSight(nav.target));
  $('#nav-end').addEventListener('click', stopNav);
  $('#nav-auto').addEventListener('click', () => setAutoWalk(!nav.auto));

  // Keyboard shortcuts (they work while focus is on this page, not inside the Street View frame)
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
    if (e.key === 'Escape') {
      toggleDrawer(null);
      closeSuggestions();
      $('#minimap').classList.remove('big');
      return;
    }
    if (typing || $('dialog[open]')) return;
    if (currentEntry() && /^Arrow(Up|Down|Left|Right)$/.test(e.key)) {
      // Walk with the keys: every step is tracked (address, mini map, history and share link follow you).
      e.preventDefault();
      pressArrow(e);
      return;
    }
    const k = e.key.toLowerCase();
    if (k === 'n') go();
    else if (k === 's') stopAll();
    else if (k === 'k') gotoIndex(state.index - 1);
    else if (k === 'j') gotoIndex(state.index + 1);
    else if (k === 'f' || k === 'w') $('#where-btn').click();
    else if (k === 'm') toggleDrawer('modes');
    else if (k === 'g' && state.opts.stealth) openGuess();
    else if (k === 't') $('#top-btn').click();
    else if (k === 'r') startRecommend();
    else if (e.key === '[' && spots.kind) gotoSpot(spots.i - 1, -1);
    else if (e.key === ']' && spots.kind) gotoSpot(spots.i + 1, 1);
    else if (e.key === '?') $('#about-dialog').showModal();
    else if (k === '/' || k === 'c') {
      e.preventDefault();
      input.focus();
    }
  });

  // Google's free viewer takes the keyboard once you click into it, and the page can't see where you walk
  // there. Hand the keyboard back to the page so ↑ ↓ ← → keep walking through the tracked path.
  window.addEventListener('blur', () =>
    setTimeout(() => {
      const a = document.activeElement;
      if (state.free && a?.tagName === 'IFRAME' && a.closest('#pano')) {
        nav.lookedAround = true; // the picture may now face another way than the keys think
        $('#focus-sink').focus({ preventScroll: true });
      }
    }, 0),
  );

  initDragLook();

}

/* ---------------------------------------------------------------- start */
function restoreMode() {
  const saved = store.get('city', null);
  // A remembered city comes straight from this browser; otherwise it is resolved on the first drop.
  if (saved?.name) state.city = cachedCity(saved) || { pending: saved, name: saved.name, label: saved.label || saved.name };
  state.area = store.get('area', null);
  const mode = store.get('mode', 'countries');
  state.mode = ['countries', 'city', 'area'].includes(mode) ? mode : 'countries';
  showFilterTab(state.mode);
  renderScope();
  renderCityPane();
  renderAreaPane();
  drawModeOnMap();
}

buildWhere();
buildModes();
initMiniMap();
wire();
restoreMode();
renderInfo();
document.body.classList.toggle('stealth', state.opts.stealth);
$('#minimap').classList.toggle('stealth', state.opts.stealth);
requestAnimationFrame(tourLoop);
boot(apiKey());
