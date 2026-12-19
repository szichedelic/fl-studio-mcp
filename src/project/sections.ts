import { z } from 'zod';
import { placedNotes, type Placement } from './arrangement.js';
import { curves } from './curves.js';
import type { SavedProject } from './saved-project.js';
import { tick } from './conflicts.js';

const lengthTicks = tick.positive();
export const sectionFields = {
  sections: z
    .array(z.object({ sourceStart: tick, targetStart: tick, lengthTicks }).strict())
    .min(1)
    .max(256)
    .optional(),
  insertions: z
    .array(z.object({ sourceTick: tick, lengthTicks }).strict())
    .max(256)
    .optional(),
};
type Selection = z.infer<z.ZodObject<typeof sectionFields>>;
type Event = { channel: number; tick: number };
type Expected<T> = { source: T; expectedTick: number };
// Reserve exact matches first, including repetitions. A suggested changed/moved
// pair explains a difference but never counts as a retained event.
function reconcile<T extends Event>(
  source: Expected<T>[],
  target: T[],
  identity: (n: T) => unknown[],
  inserted: (n: T) => boolean,
  details: boolean
) {
  const free = new Set(target.filter((n) => !inserted(n))),
    want = new Set(source.sort((x, y) => x.expectedTick - y.expectedTick));
  const match = (key: (v: T, t: number) => unknown[]) => {
    const buckets = new Map<string, T[]>(),
      pairs = [];
    for (const n of free) {
      const k = JSON.stringify(key(n, n.tick));
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k)!.push(n);
    }
    for (const bucket of buckets.values()) bucket.sort((x, y) => y.tick - x.tick);
    for (const n of want) {
      const actual = buckets.get(JSON.stringify(key(n.source, n.expectedTick)))?.pop();
      if (actual) {
        free.delete(actual);
        want.delete(n);
        pairs.push({ ...n, actual, offsetTicks: actual.tick - n.expectedTick });
      }
    }
    return pairs;
  };
  const retained = match((v, t) => [v.channel, t, ...identity(v)]);
  const changed = match((v, t) => [v.channel, t]);
  const moved = match((v) => [v.channel, ...identity(v)]);
  return {
    retained: retained.length,
    ...(details ? { retainedPlacements: retained } : {}),
    changed,
    moved,
    missing: [...want],
    added: [...free, ...target.filter(inserted)],
  };
}
const onset = (n: Placement) => [n.channel, n.key, n.tick].join('/');
function duplicates(notes: Placement[]) {
  const seen = new Map<string, Placement>(),
    dupes = [];
  for (const n of notes)
    if (n.enabled && n.velocity) {
      const first = seen.get(onset(n));
      if (first) dupes.push({ first, duplicate: n });
      else seen.set(onset(n), n);
    }
  return dupes;
}
function points(p: SavedProject, start: number, end: number) {
  const relevant = curves(p).filter((c) => c.start < end && start < c.end);
  return {
    unresolved: relevant.filter((c) => c.problem).map(({ points, ...rest }) => rest),
    events: relevant.flatMap((c) =>
      c.problem
        ? []
        : c.points
            .filter((k) => k.tick >= start && k.tick < end && k.tick <= c.end)
            .map((k) => ({ ...k, channel: c.channel, track: c.track, enabled: c.enabled }))
    ),
  };
}
export function compareSections(
  a: SavedProject,
  b: SavedProject,
  { sections, insertions, includeDetails = false }: Selection & { includeDetails?: boolean }
) {
  if (sections && insertions) throw Error('Choose either sections or insertions.');
  const edits = insertions ?? [];
  if (edits.some((e, i) => i > 0 && e.sourceTick <= edits[i - 1].sourceTick))
    throw Error('Insertions must be strictly ordered.');
  let shift = 0;
  const gaps = edits.map((e) => {
    const from = e.sourceTick + shift;
    shift += e.lengthTicks;
    return { from, to: from + e.lengthTicks };
  });
  const inserted = (n: Event) => gaps.some((g) => n.tick >= g.from && n.tick < g.to);
  const levelChanges = [],
    unresolved = [],
    targetChanges = [];
  for (const [channel, src] of a.channels) {
    const dst = b.channels.get(channel);
    if (src.points) continue;
    if (
      !dst ||
      dst.points ||
      dst.duplicateId ||
      src.duplicateId ||
      src.plugin !== dst.plugin ||
      src.type !== dst.type ||
      src.samplePath !== dst.samplePath
    )
      unresolved.push({ channel, reason: 'missing-or-ambiguous-identity' });
    else if (src.levelRaw === undefined || dst.levelRaw === undefined)
      unresolved.push({ channel, reason: 'level-unavailable' });
    else if (src.levelRaw !== dst.levelRaw)
      levelChanges.push({ channel, source: src.levelRaw, target: dst.levelRaw });
  }
  for (const channel of new Set([...a.links.keys(), ...b.links.keys()])) {
    const source = [...(a.links.get(channel) ?? [])].sort(),
      target = [...(b.links.get(channel) ?? [])].sort();
    if (String(source) !== String(target)) targetChanges.push({ channel, source, target });
  }
  const windows = (sections ?? [{ sourceStart: 0, targetStart: 0, lengthTicks: Infinity }]).map(
    ({ sourceStart, targetStart, lengthTicks }) => {
      const translate = <T extends Event>(source: T) => ({
        source,
        expectedTick:
          source.tick +
          targetStart -
          sourceStart +
          edits.reduce((s, e) => s + (source.tick >= e.sourceTick ? e.lengthTicks : 0), 0),
      });
      const before = [...placedNotes(a, sourceStart, sourceStart + lengthTicks)];
      const after = [...placedNotes(b, targetStart, targetStart + lengthTicks)];
      const notes = reconcile(
        before.map(translate),
        after,
        (n) => [n.key, n.velocity, n.durationTicks, n.enabled],
        inserted,
        includeDetails
      );
      const x = points(a, sourceStart, sourceStart + lengthTicks),
        y = points(b, targetStart, targetStart + lengthTicks);
      const automation = reconcile(
        x.events.map(translate),
        y.events,
        (k) => [k.value, k.tension, k.shape, k.enabled],
        inserted,
        includeDetails
      );
      const shiftedControls = new Map<
        string,
        {
          channel: number;
          track: number;
          expectedTick: number;
          actualTick: number;
          offsetTicks: number;
          points: number;
        }
      >();
      for (const { actual, expectedTick, offsetTicks } of automation.moved) {
        const key = [actual.channel, actual.track, offsetTicks].join('/');
        const prior = shiftedControls.get(key);
        if (prior) prior.points++;
        else
          shiftedControls.set(key, {
            channel: actual.channel,
            track: actual.track,
            expectedTick,
            actualTick: actual.tick,
            offsetTicks,
            points: 1,
          });
      }
      return {
        shiftedControls: [...shiftedControls.values()],
        sourceStart,
        targetStart,
        lengthTicks: Number.isFinite(lengthTicks) ? lengthTicks : null,
        notes,
        duplicates: duplicates(after),
        automation,
        unresolved: { reference: x.unresolved, target: y.unresolved },
      };
    }
  );
  return { windows, levelChanges, unresolved, targetChanges };
}
