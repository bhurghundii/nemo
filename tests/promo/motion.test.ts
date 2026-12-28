import { describe, expect, it } from 'vitest';
import { createMotionKit } from '../../src/promo/motion.js';

const kit = createMotionKit({ width: 1080, height: 1920, duration: 10 });
const times = (from: number, to: number, step = 0.01) =>
  Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => from + i * step);

describe('spring', () => {
  it('starts at rest, never overshoots and lands exactly', () => {
    const v = times(0, 1).map(kit.spring);
    expect(v[0]).toBe(0);
    expect(v[v.length - 1]).toBe(1);
    v.slice(1).forEach((x, i) => { expect(x).toBeGreaterThanOrEqual(v[i]); expect(x).toBeLessThanOrEqual(1); });
    expect(v[1]).toBeLessThan(0.01);
  });
});

describe('camera', () => {
  const shots = [
    { at: 0, x: 500, y: 500, zoom: 1 },
    { at: 1, x: 200, y: 300, zoom: 2.5 },
    { at: 1.4, x: 900, y: 700, zoom: 2.5 }, // interrupts the push-in
    { at: 4, x: 300, y: 1200, zoom: 2.5 },
  ];

  it('settles on each framing', () => {
    expect(kit.cameraState(shots, 0)).toEqual({ x: 500, y: 500, zoom: expect.closeTo(1) });
    expect(kit.cameraState(shots, 3)).toEqual({ x: 900, y: 700, zoom: expect.closeTo(2.5) });
    expect(kit.cameraState(shots, 9)).toEqual({ x: 300, y: 1200, zoom: expect.closeTo(2.5) });
  });

  it('pans between close-ups without zooming out', () => {
    for (const t of times(3, 6)) expect(kit.cameraState(shots, t).zoom).toBeCloseTo(2.5);
  });

  it('has no jump in speed when one move interrupts another', () => {
    const v = (t: number) => (kit.cameraState(shots, t + 1e-4).x - kit.cameraState(shots, t - 1e-4).x) / 2e-4;
    expect(Math.abs(v(1.4 + 2e-4) - v(1.4 - 2e-4))).toBeLessThan(30);
  });
});

describe('cursor', () => {
  const stops = [{ at: 0, x: 100, y: 100 }, { at: 2, x: 900, y: 400, click: true }, { at: 4, x: 200, y: 400 }];

  it('arrives on time, exactly on target, and only then clicks', () => {
    expect(kit.cursorState(stops, 1)).toMatchObject({ x: 100, y: 100, lean: 0, press: 0 });
    const hit = kit.cursorState(stops, 2);
    expect(hit.x).toBeCloseTo(900);
    expect(hit.y).toBeCloseTo(400);
    expect(hit.press).toBeCloseTo(1);
    expect(kit.cursorState(stops, 2.2)).toMatchObject({ clickX: 900, clickY: 400 });
    expect(kit.cursorState(stops, 3)).toMatchObject({ press: 0, ripple: 0 });
  });

  it('leans into the direction of travel', () => {
    expect(kit.cursorState(stops, 1.65).lean).toBeGreaterThan(3);
    expect(kit.cursorState(stops, 3.65).lean).toBeLessThan(-3);
  });

  it('is followed only when it leaves the middle of the view', () => {
    const shots = kit.follow([
      { at: 0, x: 500, y: 500 }, { at: 1, x: 560, y: 540 }, { at: 3, x: 1500, y: 500 },
    ], { zoom: 2 });
    expect(shots.map((s) => s.x)).toEqual([500, 1500]);
    expect(shots[1].at).toBeLessThan(3);
  });
});
