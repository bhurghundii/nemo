/**
 * Motion kit available to promo compositions as methods on window.NEMO.
 *
 * It films a UI built in HTML the way a screen-recording editor films a
 * capture: a camera with weight that pans between nearby targets, and a cursor
 * that glides, leans and presses. Everything is a pure function of time, so
 * frames can be captured in any order.
 */

export interface Shot {
  /** Second at which the camera starts moving to this framing. */
  at: number;
  /** Point on the stage to centre, in stage pixels. */
  x: number;
  y: number;
  zoom: number;
  /** Seconds to settle. Default 1. */
  duration?: number;
}

export interface CursorStop {
  /** Second at which the cursor arrives. */
  at: number;
  x: number;
  y: number;
  click?: boolean;
}

interface Timeline {
  time(): number;
  to(target: object, vars: object, position: number): unknown;
}

export interface MotionKit {
  spring(progress: number): number;
  cameraState(shots: Shot[], t: number): { x: number; y: number; zoom: number };
  cursorState(stops: CursorStop[], t: number): { x: number; y: number; lean: number; press: number; ripple: number; clickX: number; clickY: number };
  follow(stops: CursorStop[], opts: { zoom: number; safe?: number; duration?: number }): Shot[];
  camera(tl: Timeline, stage: HTMLElement, shots: Shot[], opts?: { blur?: number; bounds?: boolean }): void;
  cursor(tl: Timeline, stage: HTMLElement, stops: CursorStop[], opts?: { size?: number; fill?: string; stroke?: string; ripple?: string }): HTMLElement;
  clip(tl: Timeline, img: HTMLImageElement, name: string, opts?: { at?: number; from?: number; speed?: number }): void;
}

/** A video clip stored as numbered JPEGs: `<path>/00001.jpg` and so on. */
export interface ClipInfo { frames: number; fps: number }

/**
 * Serialized with toString() into each take's nemo.js, so it must stay
 * self-contained: no imports and no references to module scope.
 */
export function createMotionKit(frame: { width: number; height: number; duration: number; clips?: Record<string, ClipInfo> }): MotionKit {
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

  // Critically damped spring released from rest: quick departure, long soft
  // landing, no overshoot. Rescaled so it lands exactly on 1.
  const STIFFNESS = 8;
  const settle = (p: number) => 1 - (1 + STIFFNESS * p) * Math.exp(-STIFFNESS * p);
  const spring = (p: number) => (p <= 0 ? 0 : p >= 1 ? 1 : settle(p) / settle(1));

  // Each shot adds its own spring on top of the last. A shot that begins before
  // the previous one lands therefore bends the move instead of restarting it,
  // and nearby targets connect without zooming out in between. Zoom is summed
  // in log space so that it feels equally fast at every magnification.
  const cameraState = (shots: Shot[], t: number) => {
    const s = [...shots].sort((a, b) => a.at - b.at);
    let { x, y } = s[0];
    let logZoom = Math.log(s[0].zoom);
    for (let i = 1; i < s.length; i++) {
      const k = spring((t - s[i].at) / (s[i].duration ?? 1));
      x += (s[i].x - s[i - 1].x) * k;
      y += (s[i].y - s[i - 1].y) * k;
      logZoom += Math.log(s[i].zoom / s[i - 1].zoom) * k;
    }
    return { x, y, zoom: Math.exp(logZoom) };
  };

  const cursorPosition = (s: CursorStop[], t: number) => {
    let i = 0;
    while (i < s.length - 1 && t >= s[i + 1].at) i++;
    const from = s[i];
    const to = s[i + 1];
    if (!to || t <= from.at) return { x: from.x, y: from.y };
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);
    // Longer trips take longer, but far less than proportionally.
    const travel = Math.min(to.at - from.at, clamp(0.25 + distance / 1600, 0.3, 0.95));
    const p = clamp((t - (to.at - travel)) / travel, 0, 1);
    // Minimum-jerk easing, the profile of a real hand reaching for a target,
    // along a slight arc that alternates sides.
    const k = p * p * p * (10 - 15 * p + 6 * p * p);
    const bow = Math.sin(Math.PI * k) * Math.min(60, distance * 0.08) * (i % 2 ? -1 : 1);
    const n = distance || 1;
    return { x: from.x + dx * k - (dy / n) * bow, y: from.y + dy * k + (dx / n) * bow };
  };

  const cursorState = (stops: CursorStop[], t: number) => {
    const s = [...stops].sort((a, b) => a.at - b.at);
    const here = cursorPosition(s, t);
    const before = cursorPosition(s, t - 0.04);
    const after = cursorPosition(s, t + 0.04);
    const lean = 14 * Math.tanh((after.x - before.x) / 0.08 / 1500);
    // Press down just before the click lands, release just after.
    let press = 0;
    let ripple = 0;
    let clicked = here;
    for (const c of s) {
      if (!c.click) continue;
      const d = t - c.at;
      if (d > -0.09 && d <= 0) press = 1 + d / 0.09;
      if (d > 0 && d < 0.28) press = 1 - spring(d / 0.28);
      if (d > 0 && d < 0.55) {
        ripple = d / 0.55;
        clicked = c;
      }
    }
    return { ...here, lean, press, ripple, clickX: clicked.x, clickY: clicked.y };
  };

  // Hold the framing while the cursor stays in the middle of the view, and
  // move only when its next stop would leave that area. Leaves with the cursor.
  const follow = (stops: CursorStop[], opts: { zoom: number; safe?: number; duration?: number }): Shot[] => {
    const s = [...stops].sort((a, b) => a.at - b.at);
    const halfW = (frame.width / opts.zoom / 2) * (opts.safe ?? 0.5);
    const halfH = (frame.height / opts.zoom / 2) * (opts.safe ?? 0.5);
    const shots: Shot[] = [];
    for (const stop of s) {
      const last = shots[shots.length - 1];
      if (last && Math.abs(stop.x - last.x) <= halfW && Math.abs(stop.y - last.y) <= halfH) continue;
      const duration = opts.duration ?? 1;
      shots.push({ at: last ? Math.max(last.at, stop.at - duration * 0.6) : stop.at, x: stop.x, y: stop.y, zoom: opts.zoom, duration });
    }
    return shots;
  };

  const drive = (tl: Timeline, apply: (t: number) => void) => {
    apply(0);
    tl.to({}, { duration: frame.duration, ease: 'none', onUpdate: () => apply(tl.time()) }, 0);
  };

  const camera: MotionKit['camera'] = (tl, stage, shots, opts = {}) => {
    if (!shots.length) return;
    const SVG = 'http://www.w3.org/2000/svg';
    const id = `nemo-blur-${document.querySelectorAll('[data-nemo-blur]').length + 1}`;
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('data-nemo-blur', '');
    svg.setAttribute('style', 'position:absolute;width:0;height:0');
    const filter = document.createElementNS(SVG, 'filter');
    filter.setAttribute('id', id);
    filter.setAttribute('color-interpolation-filters', 'sRGB');
    const blur = document.createElementNS(SVG, 'feGaussianBlur');
    filter.append(blur);
    svg.append(filter);
    document.body.append(svg);

    const width = stage.offsetWidth;
    const height = stage.offsetHeight;
    stage.style.transformOrigin = '0 0';
    const place = (t: number) => {
      const s = cameraState(shots, t);
      let { x, y } = s;
      if (opts.bounds !== false) {
        const w = frame.width / s.zoom / 2;
        const h = frame.height / s.zoom / 2;
        x = w * 2 >= width ? width / 2 : clamp(x, w, width - w);
        y = h * 2 >= height ? height / 2 : clamp(y, h, height - h);
      }
      return { x, y, zoom: s.zoom };
    };
    drive(tl, (t) => {
      const c = place(t);
      stage.style.transform = `translate(${frame.width / 2 - c.x * c.zoom}px, ${frame.height / 2 - c.y * c.zoom}px) scale(${c.zoom})`;
      // Blur along the direction of travel by the distance covered in half a
      // 30fps frame, like a 180-degree shutter. In stage pixels, because the
      // filter runs before the zoom is applied.
      const a = place(t - 1 / 120);
      const b = place(t + 1 / 120);
      const strength = (opts.blur ?? 1) * 0.3;
      const bx = Math.min(24, Math.abs(b.x - a.x) * strength);
      const by = Math.min(24, Math.abs(b.y - a.y) * strength);
      if (Math.max(bx, by) * c.zoom < 0.6) {
        stage.style.filter = 'none';
      } else {
        blur.setAttribute('stdDeviation', `${bx.toFixed(2)} ${by.toFixed(2)}`);
        stage.style.filter = `url(#${id})`;
      }
    });
  };

  const cursor: MotionKit['cursor'] = (tl, stage, stops, opts = {}) => {
    const size = opts.size ?? 44;
    const layer = document.createElement('div');
    layer.setAttribute('style', 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483000;pointer-events:none');
    const ring = document.createElement('div');
    ring.setAttribute('style', `position:absolute;width:${size * 2}px;height:${size * 2}px;margin:${-size}px 0 0 ${-size}px;border-radius:50%;box-sizing:border-box`);
    ring.style.border = `${Math.max(2, size * 0.09)}px solid ${opts.ripple ?? opts.fill ?? '#fff'}`;
    const arrow = document.createElement('div');
    arrow.setAttribute('style', `position:absolute;width:${size}px;height:${size}px;transform-origin:0 0;filter:drop-shadow(0 ${size * 0.06}px ${size * 0.1}px rgba(0,0,0,.35))`);
    arrow.innerHTML = '<svg viewBox="0 0 24 24" width="100%" height="100%" style="overflow:visible;display:block"><path d="M0 0 L0 18.5 L4.9 14.2 L8.2 21.6 L11.6 20.1 L8.3 12.9 L14.8 12.9 Z" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    const path = arrow.querySelector('path')!;
    path.setAttribute('fill', opts.fill ?? '#fff');
    path.setAttribute('stroke', opts.stroke ?? '#111');
    layer.append(ring, arrow);
    stage.append(layer);
    if (stops.length) {
      drive(tl, (t) => {
        const c = cursorState(stops, t);
        arrow.style.transform = `translate(${c.x}px, ${c.y}px) rotate(${c.lean}deg) scale(${1 - 0.2 * c.press})`;
        ring.style.transform = `translate(${c.clickX}px, ${c.clickY}px) scale(${0.2 + spring(c.ripple)})`;
        ring.style.opacity = c.ripple > 0 ? String((1 - c.ripple) * 0.9) : '0';
      });
    }
    return layer;
  };

  // Holds the first frame before `at` and the last one after the clip runs out.
  const clip: MotionKit['clip'] = (tl, img, name, opts = {}) => {
    const info = frame.clips?.[name];
    if (!info) throw new Error(`NEMO.clip: no clip called "${name}"`);
    let shown = 0;
    drive(tl, (t) => {
      const sec = (opts.from ?? 0) + Math.max(0, t - (opts.at ?? 0)) * (opts.speed ?? 1);
      // GSAP rounds its clock, so a frame boundary can arrive a hair early.
      const n = clamp(Math.floor(sec * info.fps + 0.01) + 1, 1, info.frames);
      if (n === shown) return;
      shown = n;
      img.src = `${name}/${String(n).padStart(5, '0')}.jpg`;
    });
  };

  return { spring, cameraState, cursorState, follow, camera, cursor, clip };
}
