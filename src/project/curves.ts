import { clipEnabled } from './arrangement.js';
import type { SavedProject } from './saved-project.js';
export function curves(p: SavedProject) {
  return (p.arrangement?.clips ?? []).flatMap((c) => {
    if (!('channel' in c)) return [];
    const points = p.channels.get(c.channel)?.points;
    if (!points) return [];
    const offset = c.offsetBeats ?? 0,
      end = c.endBeats ?? 0;
    const invalid =
      !Number.isFinite(offset) ||
      !Number.isFinite(end) ||
      (offset !== 0 && offset !== -1) ||
      (end > 0 && Math.abs(end * p.ppq - c.lengthTicks) > 0.5);
    const knots = points.map(({ position, ...pt }) => ({
      ...pt,
      tick: c.tick + Math.round(position * p.ppq),
    }));
    const problem = invalid
      ? 'unsupported-offset-or-loop'
      : !knots.length || knots.some((x, i) => x.tick < c.tick || (i && x.tick < knots[i - 1].tick))
        ? 'invalid-curve'
        : knots.at(-1)!.tick < c.tick + c.lengthTicks - 1
          ? 'possible-loop'
          : undefined;
    return [
      {
        channel: c.channel,
        track: c.track,
        start: c.tick,
        end: c.tick + c.lengthTicks,
        enabled: clipEnabled(p, c),
        targets: p.links.get(c.channel) ?? [],
        points: knots,
        problem,
      },
    ];
  });
}
export type Curve = ReturnType<typeof curves>[number];
export function valueAt(c: Curve, tick: number): number | undefined {
  if (!c.enabled || c.problem || tick < c.start || tick > c.end) return;
  let lo = 0,
    hi = c.points.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (c.points[m].tick <= tick) lo = m + 1;
    else hi = m;
  }
  const i = lo - 1;
  const a = c.points[i],
    b = c.points[i + 1];
  if (!a) return;
  if (a.tick === tick) return a.value;
  if (!b || ![0, 0x02000000].includes(b.shape) || b.tension !== 0) return;
  return a.value + ((b.value - a.value) * (tick - a.tick)) / (b.tick - a.tick);
}
