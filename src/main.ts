import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource, MapMouseEvent } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// MapLibre 6 looks for its worker next to its own module; a bundler moves it, so hand it the bundled worker's URL.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import './style.css';
import { decodeState, encodeState, findNumber, matchStreets, orderByNumber, NEEDS, parseQuery, reachRadius, summarize, type Address, type LonLat, type NeedKey, type Place, type State, type Street, type Summary } from './core';

maplibregl.setWorkerUrl(workerUrl);
const BASE = import.meta.env.BASE_URL;
const COLORS = ['#2563eb', '#ea580c'];
const BOUNDS: [LonLat, LonLat] = [[-84.56, 33.64], [-84.25, 33.90]]; // the extract; outside it the answer would be wrong, not empty
const $ = <T extends HTMLElement>(s: string) => document.querySelector(s) as T;

let places: Record<string, Place[]> = {};
let streets: Street[] = [];
const shards = new Map<number, Promise<Record<string, Address[]>>>();
let state: State = decodeState(location.search);

// ---------- map ----------
// The map is a nice-to-have: the answer is the card. If WebGL is missing or the tile server is down, search and the
// cards keep working and the map area says why it is blank.
let map: maplibregl.Map | null = null;
let mapReady = false;
const ready = new Promise<void>(resolve => {
  const give = (why: string) => { if (!mapReady) { $('#map').innerHTML = `<p class="nomap">${why}</p>`; map = null; } resolve(); };
  try {
    const m = new maplibregl.Map({
      container: 'map', style: 'https://tiles.openfreemap.org/styles/positron',
      center: [-84.388, 33.765], zoom: 11.6, maxBounds: [[-84.75, 33.5], [-84.05, 34.05]], attributionControl: { compact: true },
    });
    map = m;
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    m.on('load', () => {
      m.addSource('reach', { type: 'geojson', data: empty() });
      m.addLayer({ id: 'reach-fill', type: 'fill', source: 'reach', paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.08 } });
      m.addLayer({ id: 'reach-line', type: 'line', source: 'reach', paint: { 'line-color': ['get', 'color'], 'line-width': 1.5, 'line-dasharray': [2, 2] } });
      m.addSource('bounds', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[BOUNDS[0], [BOUNDS[1][0], BOUNDS[0][1]], BOUNDS[1], [BOUNDS[0][0], BOUNDS[1][1]], BOUNDS[0]]] } } });
      m.addLayer({ id: 'bounds', type: 'line', source: 'bounds', paint: { 'line-color': '#64748b', 'line-width': 1, 'line-dasharray': [4, 3], 'line-opacity': 0.6 } });
      mapReady = true; resolve();
    });
    m.on('click', (e: MapMouseEvent) => addPin({ label: 'Dropped pin', at: [e.lngLat.lng, e.lngLat.lat] }));
    setTimeout(() => give('The map could not load (tile server slow or down). Search still works.'), 10000);
  } catch {
    give('This browser cannot draw the map (no WebGL). Search and the results still work.');
  }
});
const fit = (duration: number) => {
  if (!map || !state.pins.length) return;
  const b = new maplibregl.LngLatBounds(); state.pins.forEach(p => b.extend(p.at));
  map.fitBounds(b, { padding: 120, maxZoom: 14.5, duration });
};

function empty(): GeoJSON.FeatureCollection { return { type: 'FeatureCollection', features: [] }; }
function circle([lon, lat]: LonLat, m: number, color: string): GeoJSON.Feature {
  const pts: LonLat[] = [];
  for (let i = 0; i <= 64; i++) { const a = (i / 64) * 2 * Math.PI;
    pts.push([lon + (m / (111320 * Math.cos((lat * Math.PI) / 180))) * Math.cos(a), lat + (m / 110540) * Math.sin(a)]); }
  return { type: 'Feature', properties: { color }, geometry: { type: 'Polygon', coordinates: [pts] } };
}

let markers: maplibregl.Marker[] = [];
function drawMap(sums: Summary[]) {
  markers.forEach(m => m.remove()); markers = [];
  if (!map || !mapReady) return;
  const mp = map;
  (mp.getSource('reach') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: state.pins.map((p, i) => circle(p.at, reachRadius(state.minutes), COLORS[i])) });
  state.pins.forEach((p, i) => {
    const el = document.createElement('div'); el.className = 'pin'; el.style.background = COLORS[i]; el.textContent = 'AB'[i];
    markers.push(new maplibregl.Marker({ element: el }).setLngLat(p.at).setPopup(new maplibregl.Popup({ offset: 14 }).setText(p.label)).addTo(mp));
    for (const r of sums[i].results) {
      if (!r.nearest || !state.counted.includes(r.key)) continue;
      const need = NEEDS.find(n => n.key === r.key)!;
      const d = document.createElement('div'); d.className = 'poi' + (r.met ? '' : ' far'); d.textContent = need.icon; d.title = `${r.nearest.name}: ${r.nearest.minutes} min`;
      d.dataset.k = `${i}-${r.key}`;
      markers.push(new maplibregl.Marker({ element: d }).setLngLat(r.nearest.at).setPopup(new maplibregl.Popup({ offset: 12 }).setHTML(`<b>${esc(r.nearest.name)}</b><br>${need.label}, about ${r.nearest.minutes} min walk from ${'AB'[i]}`)).addTo(mp));
    }
  });
}

// ---------- render ----------
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function verdict(s: Summary) {
  const r = s.met / Math.max(s.counted, 1);
  return r >= 0.85 ? ['Car optional', 'good'] : r >= 0.6 ? ['Mostly walkable', 'ok'] : r >= 0.3 ? ['Some errands on foot', 'meh'] : ['Plan on driving', 'bad'];
}

function render() {
  history.replaceState(null, '', state.pins.length || state.minutes !== 15 ? `?${encodeState(state)}` : location.pathname);
  document.querySelectorAll<HTMLButtonElement>('.seg button').forEach(b => b.setAttribute('aria-checked', String(+b.dataset.min! === state.minutes)));
  $('#needs').innerHTML = NEEDS.map(n => `<label class="chip"><input type="checkbox" value="${n.key}" ${state.counted.includes(n.key) ? 'checked' : ''}> ${n.icon} ${n.label}</label>`).join('');
  $('#empty').hidden = state.pins.length > 0;
  $('#hint').textContent = state.pins.length === 0 ? 'Or click anywhere on the map. Add a second address to compare.'
    : state.pins.length === 1 ? 'Add a second address (or click the map) to compare.' : 'Click the map or search to replace B.';

  const sums = state.pins.map(p => summarize(p.at, places, state.minutes, state.counted));
  $('#cards').innerHTML = state.pins.map((p, i) => card(p.label, sums[i], i)).join('');
  const cmp = $('#compare');
  if (sums.length === 2) {
    const [a, b] = sums, d = a.met - b.met;
    cmp.hidden = false;
    cmp.innerHTML = d === 0 ? `<b>A and B tie</b> at ${a.met} of ${a.counted} needs within ${state.minutes} min.`
      : `<b style="color:${COLORS[d > 0 ? 0 : 1]}">${d > 0 ? 'A' : 'B'}</b> puts <b>${Math.abs(d)} more</b> daily need${Math.abs(d) > 1 ? 's' : ''} within a ${state.minutes} min walk.`;
  } else cmp.hidden = true;
  drawMap(sums);
}

function card(label: string, s: Summary, i: number) {
  const [word, cls] = verdict(s);
  const rows = s.results.filter(r => state.counted.includes(r.key)).map(r => {
    const n = NEEDS.find(x => x.key === r.key)!;
    const detail = r.nearest ? `${esc(r.nearest.name)} · <b>${r.nearest.minutes} min</b>${r.within > 1 ? ` · ${r.within} within ${state.minutes}` : ''}` : 'None in the area';
    return `<li class="${r.met ? 'met' : 'miss'}" data-k="${i}-${r.key}" tabindex="0"><span class="ic">${n.icon}</span><span class="nm">${n.label}</span><span class="dt">${detail}</span><span class="ck">${r.met ? '✓' : '✕'}</span></li>`;
  }).join('');
  return `<section class="card" style="--c:${COLORS[i]}">
    <div class="head"><span class="badge">${'AB'[i]}</span><span class="label" title="${esc(label)}">${esc(label)}</span><button class="x" data-rm="${i}" aria-label="Remove ${'AB'[i]}">×</button></div>
    <div class="score"><span class="big">${s.met}<small>/${s.counted}</small></span><span class="word ${cls}">${word}</span>
      <span class="bar"><i style="width:${(100 * s.met) / Math.max(s.counted, 1)}%"></i></span></div>
    <p class="sub">daily needs within a ${state.minutes} min walk</p>
    ${s.groceryNote && state.counted.includes('grocery') ? `<p class="note">⚠ ${s.groceryNote}</p>` : ''}
    <ul class="rows">${rows}</ul>
  </section>`;
}

// ---------- pins ----------
function inBounds([lon, lat]: LonLat) { return lon >= BOUNDS[0][0] && lon <= BOUNDS[1][0] && lat >= BOUNDS[0][1] && lat <= BOUNDS[1][1]; }
function addPin(pin: { label: string; at: LonLat }) {
  if (!inBounds(pin.at)) { flash('Doorstep covers the City of Atlanta and nearby (the dashed box). That spot is outside it.'); return; }
  state.pins = state.pins.length < 2 ? [...state.pins, pin] : [state.pins[0], pin];
  render(); fit(600);
}

let flashT = 0;
function flash(msg: string) { const h = $('#hint'); h.textContent = msg; h.classList.add('warn'); clearTimeout(flashT); flashT = window.setTimeout(() => { h.classList.remove('warn'); render(); }, 4000); }

// ---------- search ----------
const shard = (b: number) => { if (!shards.has(b)) shards.set(b, fetch(`${BASE}data/addr/${b}.json`).then(r => r.json())); return shards.get(b)!; };
const input = $<HTMLInputElement>('#q'), list = $<HTMLUListElement>('#suggest');
type Found = 'exact' | 'near' | 'none';
let options: { street: Street; number: string | null; found?: Found }[] = [], active = -1;

let token = 0, pending: Promise<unknown> = Promise.resolve(); // Enter waits for the number-aware re-rank
function suggest() {
  const { number, street } = parseQuery(input.value), mine = ++token;
  options = street.length < 2 ? [] : matchStreets(street, streets).map(s => ({ street: s, number, found: undefined as Found | undefined }));
  draw();
  if (!number || !options.length) return;
  // Look the number up on each candidate street (one small file each, cached), then re-rank and label.
  pending = Promise.all(options.map(async o => { o.found = (r => (r ? (r.exact ? 'exact' : 'near') : 'none') as Found)(findNumber((await shard(o.street[1]))[o.street[0]] || [], number)); }))
    .then(() => { if (mine === token) { options = orderByNumber(options, o => o.found!); draw(); } });
}
function draw() {
  active = options.length ? 0 : -1;
  list.hidden = !options.length;
  list.innerHTML = options.map((o, i) => `<li role="option" data-i="${i}" aria-selected="${i === active}"><span class="st">${o.number ? `<b>${esc(o.number)}</b> ` : ''}${esc(o.street[0])}${o.found === 'none' ? ' <em>(no such number)</em>' : ''}</span><span>${o.street[3].join(', ')}</span></li>`).join('');
}

async function choose(i: number) {
  const o = options[i]; if (!o) return;
  list.hidden = true;
  if (!o.number) { input.value = `${o.street[0]}`; input.focus(); flash('Add the street number in front, like "675 Ponce De Leon Avenue NE".'); return; }
  const addrs = (await shard(o.street[1]))[o.street[0]] || [];
  const hit = findNumber(addrs, o.number);
  if (!hit) { flash(`No ${o.number} on ${o.street[0]} in the address data. Check the number, or click the spot on the map.`); return; }
  input.value = '';
  addPin({ label: `${hit.addr[0]} ${o.street[0]}`, at: [hit.addr[1], hit.addr[2]] });
  if (!hit.exact) flash(`No ${o.number} on record; showing ${hit.addr[0]}, the closest number on that side of the street.`);
}

input.addEventListener('input', suggest);
input.addEventListener('keydown', e => {
  if (list.hidden && e.key === 'Enter' && input.value.trim()) { suggest(); pending.then(() => choose(0)); return; }
  if (list.hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); active = (active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    list.querySelectorAll('li').forEach((li, i) => li.setAttribute('aria-selected', String(i === active))); }
  else if (e.key === 'Enter') { e.preventDefault(); const i = active; pending.then(() => choose(i)); }
  else if (e.key === 'Escape') list.hidden = true;
});
list.addEventListener('mousedown', e => { const li = (e.target as HTMLElement).closest('li'); if (li) { e.preventDefault(); choose(+li.dataset.i!); } });
input.addEventListener('blur', () => setTimeout(() => (list.hidden = true), 100));

// ---------- controls ----------
document.querySelectorAll<HTMLButtonElement>('.seg button').forEach(b => b.addEventListener('click', () => { state.minutes = +b.dataset.min!; render(); }));
$('#needs').addEventListener('change', e => {
  const t = e.target as HTMLInputElement;
  const next = t.checked ? [...state.counted, t.value as NeedKey] : state.counted.filter(k => k !== t.value);
  if (!next.length) { t.checked = true; return; } // keep at least one
  state.counted = NEEDS.map(n => n.key).filter(k => next.includes(k)); render();
});
$('#cards').addEventListener('click', e => {
  const t = e.target as HTMLElement;
  if (t.dataset.rm) { state.pins.splice(+t.dataset.rm, 1); render(); return; }
  const li = t.closest<HTMLElement>('li[data-k]'); if (!li) return;
  const m = markers.find(mk => mk.getElement().dataset.k === li.dataset.k);
  if (m && map) { map.flyTo({ center: m.getLngLat(), zoom: Math.max(map.getZoom(), 14.5) }); m.togglePopup(); }
});
$('#cards').addEventListener('keydown', e => { if (e.key === 'Enter') (e.target as HTMLElement).click(); });
document.querySelectorAll<HTMLButtonElement>('.examples button').forEach(b => b.addEventListener('click', () => { input.value = b.dataset.q!; suggest(); pending.then(() => choose(0)); }));

// ---------- boot ----------
(async () => {
  const [n, s] = await Promise.all([fetch(`${BASE}data/needs.json`).then(r => r.json()), fetch(`${BASE}data/streets.json`).then(r => r.json())]);
  places = n.places; streets = s; $('#release').textContent = n.release;
  render();          // cards first; the map catches up when it is ready
  await ready;
  render(); fit(0);
})();
