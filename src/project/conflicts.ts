import { z } from 'zod';
import { placedNotes, type Placement } from './arrangement.js';
import { sectionMap } from './midi-export.js';
import type { SavedProject } from './saved-project.js';

export const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const tick = z.number().int().min(0).max(0xffffffff);
export const id = z.number().int().min(0).max(65535);
export const conflicts = z
  .object({
    tracks: z.array(id).min(1).optional(),
    patterns: z.array(id).min(1).optional(),
    drumChannels: z.array(id).optional(),
    toleranceTicks: tick.optional(),
  })
  .strict();
export function pin(p: SavedProject, expected?: string) {
  if (!expected || expected !== p.sha256) throw Error('Missing or stale project hash for ' + p.path);
}

// Match preserved voices before assigning a new copy of an identical note.
// A changed velocity alone does not create another attack.
export function checkConflicts(a: SavedProject, b: SavedProject, o: z.infer<typeof conflicts>) {
  const { clock, bars } = sectionMap(b, 48000);
  const audible = (n: Placement) => n.enabled && n.velocity > 0 && n.durationTicks > 0;
  const key = (n: Placement) => [n.channel, n.tick, n.key, n.durationTicks].join('/');
  const loc = (n: Placement) => key(n) + '/' + n.track + '/' + n.pattern;
  const old = new Map<string, number>(),
    exact = new Map<string, number>();
  for (const n of placedNotes(a))
    if (audible(n)) {
      for (const [map, k] of [
        [old, key(n)],
        [exact, loc(n)],
      ] as const)
        map.set(k, (map.get(k) ?? 0) + 1);
    }
  const all = [...placedNotes(b)].filter(audible).map((n) => ({ ...n, origin: 'new' }));
  for (const n of all)
    if (exact.get(loc(n))) {
      n.origin = 'source';
      exact.set(loc(n), exact.get(loc(n))! - 1);
      old.set(key(n), old.get(key(n))! - 1);
    }
  for (const n of all)
    if (n.origin === 'new' && old.get(key(n))) {
      n.origin = 'source';
      old.set(key(n), old.get(key(n))! - 1);
    }
  type Voice = (typeof all)[number];
  const selected = (n: Voice) =>
    n.origin === 'new' &&
    (!o.tracks || o.tracks.includes(n.track)) &&
    (!o.patterns || o.patterns.includes(n.pattern));
  const findings = [];
  const drums = new Set(o.drumChannels),
    tolerance = o.toleranceTicks ?? 5;
  let active: Voice[] = [],
    bar = 0,
    pairs = 0;
  for (const n of all.sort((x, y) => x.channel - y.channel || x.tick - y.tick)) {
    const drum = drums.has(n.channel);
    if (active[0]?.channel !== n.channel) {
      active = [];
      bar = 0;
    }
    while (bars[bar + 1]?.tick <= n.tick) bar++;
    active = active.filter(
      (x) => x.tick + x.durationTicks > n.tick || (drum && n.tick - x.tick <= tolerance)
    );
    for (const prev of active) {
      if (++pairs > 10000000 || findings.length >= 10000)
        throw Error('Too many simultaneous notes to compare.');
      if (!selected(prev) && !selected(n)) continue;
      const separationTicks = n.tick - prev.tick;
      const overlapTicks = Math.max(0, Math.min(prev.tick + prev.durationTicks - n.tick, n.durationTicks));
      if (prev.key === n.key ? !overlapTicks : !drum || separationTicks > tolerance) continue;
      const ch = b.channels.get(n.channel);
      findings.push({
        kind: prev.key === n.key ? 'same-key' : 'drum-timing',
        severity: 'review',
        channel: n.channel,
        instrument: ch?.name ?? ch?.fallbackName ?? ch?.plugin,
        first: prev,
        second: n,
        bar: bars[bar].bar,
        tick: n.tick,
        tickInBar: n.tick - bars[bar].tick,
        seconds: clock.warnings.length ? null : clock.seconds(n.tick),
        separationTicks,
        overlapTicks,
      });
    }
    active.push(n);
  }
  return { findings, warnings: clock.warnings };
}
