// Doorstep's logic, kept free of the DOM and the map so it can be tested on its own.

export type LonLat = [number, number];
export type Place = [name: string, lon: number, lat: number];
export type NeedKey = 'grocery' | 'pharmacy' | 'transit' | 'park' | 'coffee' | 'gym' | 'doctor' | 'laundry';

/** The daily needs that make up the score, in the order the card lists them. */
export const NEEDS: { key: NeedKey; label: string; icon: string }[] = [
  { key: 'grocery', label: 'Supermarket', icon: '🛒' },
  { key: 'pharmacy', label: 'Pharmacy', icon: '💊' },
  { key: 'transit', label: 'MARTA rail', icon: '🚆' },
  { key: 'park', label: 'Park', icon: '🌳' },
  { key: 'doctor', label: 'Doctor or urgent care', icon: '🩺' },
  { key: 'laundry', label: 'Laundromat', icon: '🧺' },
  { key: 'coffee', label: 'Coffee', icon: '☕' },
  { key: 'gym', label: 'Gym', icon: '🏋️' },
];

// Walking model. Straight-line distance times a detour factor, at an easy walking pace. A street-network route would be
// more exact; this is within a few minutes on Atlanta's grid and errs long, never short, on purpose (README: trade-offs).
export const WALK_M_PER_MIN = 80; // about 4.8 km/h
export const DETOUR = 1.3;

export function meters(a: LonLat, b: LonLat): number {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export const walkMinutes = (m: number) => Math.round((m * DETOUR) / WALK_M_PER_MIN);
/** Straight-line radius of the area reachable in `min` minutes, for drawing on the map. */
export const reachRadius = (min: number) => (min * WALK_M_PER_MIN) / DETOUR;

export interface NeedResult { key: NeedKey; nearest: { name: string; at: LonLat; minutes: number } | null; within: number; met: boolean }
export interface Summary { results: NeedResult[]; met: number; counted: number; groceryNote: string | null }

export function summarize(at: LonLat, places: Record<string, Place[]>, minutes: number, counted: NeedKey[] = NEEDS.map(n => n.key)): Summary {
  const results = NEEDS.map(({ key }) => {
    let best: NeedResult['nearest'] = null, within = 0;
    for (const [name, lon, lat] of places[key] || []) {
      const m = walkMinutes(meters(at, [lon, lat]));
      if (m <= minutes) within++;
      if (!best || m < best.minutes) best = { name, at: [lon, lat], minutes: m };
    }
    return { key, nearest: best, within, met: !!best && best.minutes <= minutes };
  });
  const scored = results.filter(r => counted.includes(r.key));
  // Groceries are where a straight count misleads most: a corner market is not a supermarket, but it is not nothing.
  let groceryNote: string | null = null;
  const g = results.find(r => r.key === 'grocery')!;
  if (!g.met) {
    const corner = (places.corner || []).filter(([, lon, lat]) => walkMinutes(meters(at, [lon, lat])) <= minutes).length;
    groceryNote = corner ? `No supermarket within ${minutes} min, only ${corner} corner market${corner > 1 ? 's' : ''}.` : `No supermarket or corner market within ${minutes} min.`;
  }
  return { results, met: scored.filter(r => r.met).length, counted: scored.length, groceryNote };
}

// ---------- address search ----------
export type Street = [name: string, bucket: number, count: number, zips: string[]];
export type Address = [number: string, lon: number, lat: number];

const ABBR: Record<string, string> = {
  st: 'street', str: 'street', ave: 'avenue', av: 'avenue', rd: 'road', dr: 'drive', blvd: 'boulevard', ln: 'lane', ct: 'court',
  pl: 'place', cir: 'circle', pkwy: 'parkway', hwy: 'highway', ter: 'terrace', trl: 'trail', sq: 'square', aly: 'alley', way: 'way',
  north: 'n', south: 's', east: 'e', west: 'w', northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
  mlk: 'martin luther king', jr: 'jr', 'jr.': 'jr',
};
export const normStreet = (s: string) => s.toLowerCase().replace(/[.,#]/g, ' ').split(/\s+/).filter(Boolean).map(w => ABBR[w] ?? w).join(' ');

/** "123 Peachtree St NE, Atlanta" -> { number: "123", street: "peachtree street ne" } */
export function parseQuery(q: string): { number: string | null; street: string } {
  const s = q.replace(/,.*$/, '').trim();
  const m = s.match(/^(\d+[a-z]?)\s+(.*)$/i);
  return m ? { number: m[1], street: normStreet(m[2]) } : { number: null, street: normStreet(s) };
}

/** Streets whose words start with every typed word, ranked: exact, then prefix, then by how many addresses they hold. */
export function matchStreets(query: string, streets: Street[], limit = 6): Street[] {
  const words = query.split(' ').filter(Boolean); if (!words.length) return [];
  const scored: [number, Street][] = [];
  for (const st of streets) {
    const n = normStreet(st[0]), parts = n.split(' ');
    if (!words.every(w => parts.some(p => p.startsWith(w)))) continue;
    const score = (n === query ? 0 : n.startsWith(query) ? 1 : 2) * 1e6 - st[2];
    scored.push([score, st]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, limit).map(x => x[1]);
}

/** Farthest a typed number may be from the one we show: about one Atlanta block. Past that it is a different place. */
export const MAX_NUMBER_GAP = 100;

/** The exact street number if it exists, else the closest number on the same side of the street (same parity) within
 *  MAX_NUMBER_GAP. Null when nothing is close: better to say "not found" than to drop the pin somewhere else. */
export function findNumber(addrs: Address[], number: string): { addr: Address; exact: boolean } | null {
  if (!addrs.length) return null;
  const exact = addrs.find(a => a[0].toLowerCase() === number.toLowerCase());
  if (exact) return { addr: exact, exact: true };
  const n = parseInt(number, 10); if (Number.isNaN(n)) return null;
  const nums = addrs.map(a => [parseInt(a[0], 10), a] as const).filter(([x]) => !Number.isNaN(x) && Math.abs(x - n) <= MAX_NUMBER_GAP);
  const same = nums.filter(([x]) => x % 2 === n % 2), pool = same.length ? same : nums;
  pool.sort((a, b) => Math.abs(a[0] - n) - Math.abs(b[0] - n));
  return pool.length ? { addr: pool[0][1], exact: false } : null;
}

/** Atlanta has five "Ponce De Leon Avenue"s. When a number was typed, the streets where it exists go first. */
export function orderByNumber<T>(items: T[], found: (t: T) => 'exact' | 'near' | 'none'): T[] {
  const rank = { exact: 0, near: 1, none: 2 };
  return items.map((t, i) => [rank[found(t)], i, t] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
}

// ---------- shareable state ----------
export interface Pin { label: string; at: LonLat }
export interface State { pins: Pin[]; minutes: number; counted: NeedKey[] }

export function encodeState(s: State): string {
  const p = new URLSearchParams();
  s.pins.forEach((pin, i) => p.set(i ? 'b' : 'a', `${pin.at[0].toFixed(5)},${pin.at[1].toFixed(5)},${pin.label}`));
  if (s.minutes !== 15) p.set('t', String(s.minutes));
  if (s.counted.length !== NEEDS.length) p.set('n', s.counted.join('.'));
  return p.toString();
}

export function decodeState(qs: string): State {
  const p = new URLSearchParams(qs), pins: Pin[] = [];
  for (const k of ['a', 'b']) {
    const v = p.get(k); if (!v) continue;
    const [lon, lat, ...rest] = v.split(','); const at: LonLat = [Number(lon), Number(lat)];
    if (at.every(Number.isFinite)) pins.push({ at, label: rest.join(',') || 'Dropped pin' });
  }
  const t = Number(p.get('t')); const keys = NEEDS.map(n => n.key);
  const n = p.get('n')?.split('.').filter((k): k is NeedKey => (keys as string[]).includes(k));
  return { pins, minutes: [10, 15, 20].includes(t) ? t : 15, counted: n && n.length ? n : keys };
}
