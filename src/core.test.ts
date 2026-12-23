import { describe, expect, it } from 'vitest';
import { decodeState, encodeState, findNumber, matchStreets, orderByNumber, meters, NEEDS, normStreet, parseQuery, reachRadius, summarize, walkMinutes, type Place, type Street } from './core';

const FIVE_POINTS: [number, number] = [-84.39147, 33.75391];
const GEORGIA_STATE: [number, number] = [-84.3865, 33.7505]; // the next MARTA stop east, about 580 m away

describe('walking model', () => {
  it('measures real distance', () => {
    expect(meters(FIVE_POINTS, GEORGIA_STATE)).toBeGreaterThan(500);
    expect(meters(FIVE_POINTS, GEORGIA_STATE)).toBeLessThan(650);
  });
  it('errs long: walk time is straight line plus a detour', () => {
    const m = meters(FIVE_POINTS, GEORGIA_STATE);
    expect(walkMinutes(m)).toBeGreaterThan(m / 80);
    expect(walkMinutes(1000)).toBe(16);
  });
  it('the map circle matches the minutes', () => expect(walkMinutes(reachRadius(15))).toBe(15));
});

describe('summarize', () => {
  const near = (dLat: number): [number, number] => [FIVE_POINTS[0], FIVE_POINTS[1] + dLat];
  const places: Record<string, Place[]> = {
    grocery: [['Far Publix', ...near(0.03)]], corner: [['Corner Mart', ...near(0.002)]],
    pharmacy: [['CVS', ...near(0.003)], ['Walgreens', ...near(0.004)]], transit: [['Five Points station', ...FIVE_POINTS]],
  };
  it('finds the nearest place per need and counts those within the walk', () => {
    const s = summarize(FIVE_POINTS, places, 15);
    const ph = s.results.find(r => r.key === 'pharmacy')!;
    expect(ph.nearest?.name).toBe('CVS'); expect(ph.within).toBe(2); expect(ph.met).toBe(true);
    expect(s.results.find(r => r.key === 'transit')!.nearest?.minutes).toBe(0);
  });
  it('a corner market does not count as a supermarket, but it is reported', () => {
    const s = summarize(FIVE_POINTS, places, 15);
    expect(s.results.find(r => r.key === 'grocery')!.met).toBe(false);
    expect(s.groceryNote).toMatch(/only 1 corner market/);
  });
  it('a need with no data is unmet, not an error', () => {
    const s = summarize(FIVE_POINTS, places, 15);
    expect(s.results.find(r => r.key === 'laundry')).toMatchObject({ nearest: null, met: false });
  });
  it('scores only the needs the user counts', () => {
    expect(summarize(FIVE_POINTS, places, 15).counted).toBe(NEEDS.length);
    const s = summarize(FIVE_POINTS, places, 15, ['pharmacy', 'transit']);
    expect(s).toMatchObject({ met: 2, counted: 2 });
  });
});

describe('address search', () => {
  const streets: Street[] = [
    ['Peachtree Street NE', 1, 900, ['30308']], ['Peachtree Road NE', 2, 700, ['30305']],
    ['Peachtree Circle NE', 3, 40, ['30309']], ['Ponce De Leon Avenue NE', 4, 500, ['30306']],
    ['Martin Luther King Jr Drive SW', 5, 800, ['30314']],
  ];
  it('expands the abbreviations people type', () => {
    expect(normStreet('Peachtree St. N.E.')).toBe('peachtree street n e');
    expect(parseQuery('675 Ponce De Leon Ave NE, Atlanta, GA')).toEqual({ number: '675', street: 'ponce de leon avenue ne' });
    expect(parseQuery('MLK Jr Dr SW')).toEqual({ number: null, street: 'martin luther king jr drive sw' });
  });
  it('matches on word prefixes and ranks bigger streets first', () => {
    expect(matchStreets('peachtree', streets).map(s => s[0])).toEqual(['Peachtree Street NE', 'Peachtree Road NE', 'Peachtree Circle NE']);
    expect(matchStreets('peachtree road', streets).map(s => s[0])).toEqual(['Peachtree Road NE']);
    expect(matchStreets(parseQuery('100 MLK Jr Dr').street, streets)[0][0]).toBe('Martin Luther King Jr Drive SW');
    expect(matchStreets('', streets)).toEqual([]);
  });
  it('finds the exact number, else the nearest one on the same side', () => {
    const addrs: [string, number, number][] = [['100', 0, 0], ['102', 1, 1], ['105', 2, 2], ['110', 3, 3]];
    expect(findNumber(addrs, '102')).toEqual({ addr: ['102', 1, 1], exact: true });
    expect(findNumber(addrs, '104')).toEqual({ addr: ['102', 1, 1], exact: false });
    expect(findNumber(addrs, '107')).toEqual({ addr: ['105', 2, 2], exact: false });
    expect(findNumber([], '1')).toBeNull();
  });
  it('never moves the pin more than about a block: 675 is not 411', () => {
    const addrs: [string, number, number][] = [['411', 0, 0], ['1100', 1, 1]];
    expect(findNumber(addrs, '675')).toBeNull();
    expect(findNumber([['590', 0, 0]], '675')).toEqual({ addr: ['590', 0, 0], exact: false });
  });
  it('puts the streets that have the typed number first, keeping the rest in order', () => {
    const have: Record<string, 'exact' | 'near' | 'none'> = { decatur: 'none', ne: 'exact', east: 'near', west: 'none' };
    expect(orderByNumber(['decatur', 'ne', 'east', 'west'], s => have[s])).toEqual(['ne', 'east', 'decatur', 'west']);
  });
});

describe('shareable link', () => {
  it('round-trips two pins, the walk time and the counted needs', () => {
    const s = { pins: [{ label: '675 Ponce De Leon Ave NE', at: [-84.3654, 33.7726] as [number, number] }, { label: 'Dropped pin', at: FIVE_POINTS }], minutes: 20, counted: ['grocery', 'transit'] as const };
    expect(decodeState(encodeState({ ...s, counted: [...s.counted] }))).toEqual({ ...s, counted: [...s.counted], pins: s.pins.map(p => ({ ...p, at: p.at.map(x => +x.toFixed(5)) })) });
  });
  it('ignores junk in a hand-edited link', () => {
    expect(decodeState('a=nope&t=99&n=pizza')).toEqual({ pins: [], minutes: 15, counted: NEEDS.map(n => n.key) });
  });
});
