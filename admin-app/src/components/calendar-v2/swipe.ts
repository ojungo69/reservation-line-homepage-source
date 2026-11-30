// The touch thresholds of interactions.md INT-13: starting values for the
// real-device evaluation, kept in one place so they are tuned together.
const LOCK_PX = 12;
const DOMINANCE = 1.5;
const COMMIT_SHARE = 0.2;
const COMMIT_MIN_PX = 64;
const COMMIT_MAX_PX = 120;
const FLICK_MIN_PX = 24;
const FLICK_PX_PER_MS = 0.3;
const BACK_PX_PER_MS = 0.1;
const VELOCITY_WINDOW_MS = 100;
// A finger whose last move came longer ago than this before it lifted had stopped.
const STOPPED_MS = 40;
// A critically damped spring that settles in about this long (DESIGN.md §8).
const SPRING_RESPONSE_MS = 300;
const SPRING_MAX_MS = 1000;
const WHEEL_STEP_PX = 80;
// DOM_DELTA_LINE: a line taken as one 16px line of text.
const LINE_PX = 16;
// INT-13-06: momentum keeps 50–98% of its pace from one input to the next; four
// such inputs in a row are momentum. A push in it is two inputs in a row faster
// than 1.5 times its slowest pace, the second at least 0.3px/ms.
const MOMENTUM_INPUTS = 4;
const FADE_MIN = 0.5;
const FADE_MAX = 0.98;
const PUSH_SPEEDUP = 1.5;

/** One frame of a 60 Hz display, the step of a glide's keyframes. */
export const FRAME_MS = 1000 / 60;

export type Sample = Readonly<{ x: number; t: number }>;

/**
 * The axis a touch takes once it has moved 12px: sideways when the horizontal
 * movement is at least 1.5 times the vertical one, otherwise the browser's own
 * vertical scroll. Null until then; the axis never changes afterwards.
 */
export function swipeAxis(dx: number, dy: number): "x" | "y" | null {
  if (Math.hypot(dx, dy) < LOCK_PX) return null;
  return Math.abs(dx) >= DOMINANCE * Math.abs(dy) ? "x" : "y";
}

/**
 * The period a released sideways swipe moves to, from how far the content was
 * moved (dx) and the finger's speed as it lifted (px/ms, rightwards positive).
 * Content sent to the left goes forward. It goes once it is 20% of the swiped
 * width away, held between 64px and 120px, or when a flick of at least 24px
 * lifts still moving that way at 0.3px/ms; a finger already moving back at
 * 0.1px/ms keeps the shown period.
 */
export function swipeStep(dx: number, width: number, velocity = 0): -1 | 0 | 1 {
  const along = Math.sign(dx) * velocity;
  if (dx === 0 || along <= -BACK_PX_PER_MS) return 0;
  const commitPx = Math.min(COMMIT_MAX_PX, Math.max(COMMIT_MIN_PX, width * COMMIT_SHARE));
  const flick = Math.abs(dx) >= FLICK_MIN_PX && along >= FLICK_PX_PER_MS;
  if (Math.abs(dx) < commitPx && !flick) return 0;
  return dx < 0 ? 1 : -1;
}

/**
 * The finger's speed (px/ms) as it lifted at liftAt, in the steps of INT-13-03:
 * (1) the end is the last record where x changed; (2) a lift more than 40ms
 * after it is a stopped finger, 0 (it may have drifted up or down since); (3)
 * the move into the end always counts; (4) going further back, stop before a
 * record more than 100ms before the end, one at the same x (held), one more
 * than 40ms back crossed slower than a flick (a moving finger sends a move
 * every frame, so that was a hold), or one past a turn; (5) the speed is the
 * average from there to the end. Sparse records give the least speed they
 * allow. The lift only ends the track: it often comes a frame or two after the
 * last move, which is no sign of the finger slowing down.
 */
export function releaseVelocity(samples: readonly Sample[], liftAt: number): number {
  let moved = samples.length - 1;
  while (moved > 0 && samples[moved - 1].x === samples[moved].x) moved--;
  const end = samples[moved];
  if (!end || liftAt - end.t > STOPPED_MS) return 0;
  let first = end;
  for (let index = moved - 1; index >= 0; index--) {
    const sample = samples[index];
    const way = Math.sign(end.x - first.x);
    const turned = way !== 0 && Math.sign(first.x - sample.x) === -way;
    const gap = first.t - sample.t;
    const held = sample.x === first.x || (gap > STOPPED_MS && Math.abs(first.x - sample.x) < FLICK_PX_PER_MS * gap);
    if (first !== end && (end.t - sample.t > VELOCITY_WINDOW_MS || held || turned)) break;
    first = sample;
  }
  return end.t > first.t ? (end.x - first.x) / (end.t - first.t) : 0;
}

/**
 * The positions, one per frame, of a glide from `from` to `to` on a critically
 * damped spring that starts at `velocity` (px/ms), so the motion carries on at
 * the finger's speed. A start toward `to` faster than the spring's own pace is
 * held to it, so the glide never passes `to` into the period beyond.
 */
export function springFrames(from: number, to: number, velocity: number): number[] {
  const omega = (2 * Math.PI) / SPRING_RESPONSE_MS;
  const x0 = from - to;
  // Already there: any speed would only carry it past.
  if (x0 === 0) return [from, to];
  const v0 = Math.sign(velocity) === -Math.sign(x0) ? Math.sign(velocity) * Math.min(Math.abs(velocity), omega * Math.abs(x0)) : velocity;
  const frames = [from];
  for (let t = FRAME_MS; t < SPRING_MAX_MS; t += FRAME_MS) {
    const x = (x0 + (v0 + omega * x0) * t) * Math.exp(-omega * t);
    if (Math.abs(x) < 0.5) break;
    frames.push(to + x);
  }
  frames.push(to);
  return frames;
}

/** Where a glide of `frames` is `ms` after it started. */
export function frameAt(frames: readonly number[], ms: number): number {
  const at = Math.min(Math.max(ms / FRAME_MS, 0), frames.length - 1);
  const before = Math.floor(at);
  const after = Math.min(before + 1, frames.length - 1);
  return frames[before] + (frames[after] - frames[before]) * (at - before);
}

/** A wheel event's amount on one axis in px (deltaMode: pixels, lines or pages of pagePx). */
export function wheelPx(delta: number, deltaMode: number, pagePx: number): number {
  if (deltaMode === 1) return delta * LINE_PX;
  if (deltaMode === 2) return delta * pagePx;
  return delta;
}

/** A wheel gesture's last input: when, how fast (px/ms), and what its momentum showed. */
export type WheelMotion = Readonly<{ at: number; px: number; speed: number; fading: number; slowest: number; rising: number; gaps: readonly number[] }>;

// The gesture's input interval: one 60Hz frame or its half or quarter (120Hz,
// 240Hz), whichever is nearest by ratio to the shortest of its last eight gaps.
// Pace is px/ms over the whole intervals an input spans, so timestamp wobble does
// not count, and an input that came late or that a busy page merged with others
// keeps the pace of the inputs it carries.
// shortcut: made for 60, 120 and 240Hz with timestamps within about 1.2ms of their
// frame. More wobble, or about 1ms of it at rates in between (75, 90, 144, 165Hz),
// can hide the momentum, so a quick next flick may not move, and at 165Hz a flick
// rarely moves twice. Merged inputs need no wobble: a merged pair reads at 2/3 of
// the pace at 90Hz, which can hide the momentum, and at twice the pace at 165Hz,
// where two pairs merged in a row in a slow fade usually move a flick twice. The
// shortest gap cannot tell 165Hz from 120Hz with a stamp 2ms early. Estimate the
// interval from the gaps if a real Mac shows it.
const RECENT_GAPS = 8;
const paceOf = (px: number, gap: number, gaps: readonly number[]) => {
  // A gap below 0 (an input stamped before the last: a script's event among the browser's) counts as 0.
  const interval = FRAME_MS / 2 ** Math.min(2, Math.max(0, Math.round(Math.log2(FRAME_MS / Math.max(0, Math.min(...gaps))))));
  return { pace: px / (Math.max(1, Math.round(gap / interval)) * interval), interval };
};

/**
 * Tells a new push from the momentum of the last one in wheel input without a
 * gap (INT-13-06): px is the input's length, at its timestamp. Momentum only
 * slows down: once four inputs in a row each kept 50–98% of the pace before,
 * two inputs in a row faster than 1.5 times the slowest pace since, the second
 * at least a flick's 0.3px/ms, are a finger on the trackpad again. They start a
 * new gesture, so flicks in quick succession each move a period. The browser
 * does not say when a finger lifts, so a finger held down that slows for four
 * inputs and then speeds up starts one too. Pace counts the gesture's own input
 * interval (paceOf), and the slowest pace is the higher of two inputs in a row:
 * a late input, merged inputs or the gap as a finger lifts do not make a flick
 * move twice.
 */
export function wheelMotion(previous: WheelMotion | null, px: number, at: number): { motion: WheelMotion; push: boolean } {
  if (!previous) return { motion: { at, px, speed: px / FRAME_MS, fading: 0, slowest: Infinity, rising: 0, gaps: [] }, push: false };
  const gaps = [...previous.gaps, at - previous.at].slice(-RECENT_GAPS);
  const { pace: speed, interval } = paceOf(px, at - previous.at, gaps);
  const momentum = previous.slowest !== Infinity;
  const rising = momentum && speed > PUSH_SPEEDUP * previous.slowest ? previous.rising + 1 : 0;
  if (rising >= 2 && speed >= FLICK_PX_PER_MS) {
    return { motion: { at, px, speed, fading: 0, slowest: Infinity, rising: 0, gaps }, push: true };
  }
  // The fade is judged per 60Hz frame, so 120 and 240Hz input fades by the same
  // share of its pace a second. A notch wheel repeats its px and only spaces out: not a fade.
  const ratio = (speed / previous.speed) ** (FRAME_MS / interval);
  const fading = px !== previous.px && ratio >= FADE_MIN && ratio <= FADE_MAX ? previous.fading + 1 : 0;
  // One slow input (a late frame) does not set the slowest pace: the higher of two in a row does.
  const pace = Math.max(speed, previous.speed);
  const slowest = momentum ? Math.min(previous.slowest, pace) : fading >= MOMENTUM_INPUTS ? pace : Infinity;
  return { motion: { at, px, speed, fading, slowest, rising, gaps }, push: false };
}

/**
 * The period a wheel gesture moves to once its signed horizontal sum reaches
 * 80px (INT-13-05): content moving left (a positive sum) goes forward.
 */
export function wheelStep(sum: number): -1 | 0 | 1 {
  if (Math.abs(sum) < WHEEL_STEP_PX) return 0;
  return sum > 0 ? 1 : -1;
}
