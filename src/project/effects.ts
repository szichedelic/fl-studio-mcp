import { z } from 'zod';
import { isDeepStrictEqual as same } from 'node:util';
import { id, tick } from './conflicts.js';
import { curves, valueAt, type Curve } from './curves.js';
import { instruments } from './arrangement.js';
import { compareSections } from './sections.js';
import type { SavedProject } from './saved-project.js';

const mixId = id.max(255),
  slotId = id.max(63);
const target = { insert: mixId, slot: slotId, param: id };
export const release = z
  .object({
    ...target,
    channel: id,
    tick,
    value: z.number().min(0).max(1),
    tolerance: z.number().min(0).max(1).optional(),
  })
  .strict();
export const routing = z
  .object({
    startTick: tick.optional(),
    endTick: tick.optional(),
    expectedReturn: z
      .object({
        insert: id,
        slot: id.optional(),
        effect: z.string().optional(),
        inputs: z.array(id).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const effectCheck = z
  .object({
    insert: mixId,
    allowedSlots: z.array(slotId),
    newChannels: z.array(id),
    parameters: z.array(z.object({ channel: id, slot: slotId, param: id }).strict()).optional(),
    releases: z.array(release).optional(),
  })
  .strict();
function address(insert: number, param: number, slot = 0) {
  return ((0x7000 + 64 * insert + slot) * 65536 + param) >>> 0;
}
function describe(p: SavedProject, raw: number) {
  const dev = (raw >>> 16) - 0x7000,
    insert = dev >> 6,
    slot = dev & 63,
    param = raw & 65535;
  const m = p.mixer[insert],
    effect = m?.effects.find((e) => e.slot === slot);
  const kind =
    param === 0x1fc0
      ? 'fader'
      : param === 0x1fc1
        ? 'pan'
        : param >= 0x2000 && param < 0x3000
          ? 'send'
          : param === 0x1f01
            ? 'mix'
            : param === 0x1f00
              ? 'switch'
              : param < 0x1f00 || param >= 0x8000
                ? 'parameter'
                : 'unknown';
  const fx = ['mix', 'switch', 'parameter'].includes(kind);
  const disabled = m?.effectsEnabled === false || p.mixerValues.get(address(insert, 0x1f00, slot)) === 0;
  const destination = kind === 'send' ? param - 0x2000 : undefined;
  const issues: string[] = [];
  if (!m || kind === 'unknown') issues.push('unknown-target');
  else {
    if (m.enabled === false) issues.push('disabled-insert');
    if (fx && !effect) issues.push('missing-slot');
    else if (fx && disabled) issues.push('disabled-slot');
    if (destination !== undefined && !m.routes.includes(destination)) issues.push('missing-send');
  }
  return { raw, insert, slot, param, kind, destination, plugin: fx ? effect?.plugin : undefined, issues };
}
export function releases(p: SavedProject, checks: z.infer<typeof release>[]) {
  const all = curves(p);
  return checks.map((r) => {
    const linked = p.links.get(r.channel) ?? [];
    const targets = linked.map((t) => describe(p, t)),
      match = targets.find((t) => t.raw === address(r.insert, r.param, r.slot));
    const lanes = all.filter(
      (c) => c.channel === r.channel && c.enabled && c.start <= r.tick && c.end >= r.tick
    );
    const actual = lanes.length === 1 ? valueAt(lanes[0], r.tick) : undefined;
    const competing = all.some(
      (c) =>
        c.channel !== r.channel &&
        c.enabled &&
        c.targets.includes(address(r.insert, r.param, r.slot)) &&
        c.start <= r.tick &&
        c.end >= r.tick
    );
    const status =
      !match || match.issues.length
        ? 'invalid-target'
        : competing || actual === undefined
          ? 'unknown'
          : Math.abs(actual - r.value) > (r.tolerance ?? 1e-6)
            ? 'mismatch'
            : 'pass';
    return { expected: r, actual, targets, status };
  });
}
function activity(c: Curve, start: number, end: number) {
  const lo = Math.max(start, c.start),
    hi = Math.min(end, c.end);
  if (lo >= hi || !c.enabled) return [];
  const ticks = [lo, ...c.points.filter((k) => k.tick > lo && k.tick < hi).map((k) => k.tick), hi];
  return ticks.slice(1).flatMap((b, i) => {
    const a = ticks[i],
      x = valueAt(c, a),
      y = valueAt(c, b),
      mid = valueAt(c, (a + b) / 2);
    if (a === b || (x === 0 && y === 0 && mid === 0)) return [];
    return [{ startTick: a, endTick: b, unknown: x === undefined || y === undefined || mid === undefined }];
  });
}
export function inspectRouting(p: SavedProject, o: z.infer<typeof routing>) {
  const { startTick: start = 0, endTick: end = Infinity, expectedReturn: expected } = o;
  if (start >= end) throw Error('Invalid routing range.');
  const all = curves(p).filter((c) => c.start < end && c.end > start);
  const issues: { code: string; insert?: number; channel?: number; slot?: number; input?: number }[] = [];
  const audible = (insert: number, param: number) => {
    const target = address(insert, param),
      lanes = all.filter((c) => c.enabled && c.targets.includes(target));
    if (!lanes.length) return p.mixerValues.get(target) !== 0;
    const ranges = lanes.flatMap((c) => activity(c, start, end));
    if (ranges.some((w) => w.unknown)) issues.push({ code: 'unknown-curve', insert });
    return ranges.length > 0;
  };
  const sources = [...instruments(p).values()].filter((s) =>
    s.events.some((n) => n.tick < end && n.tick + n.durationTicks > start)
  );
  const graph = p.mixer.map((m) =>
    m.enabled === false || !audible(m.id, 0x1fc0) ? [] : m.routes.filter((to) => audible(m.id, 0x2000 + to))
  );
  const reached = new Set(sources.map((s) => s.insertId));
  for (const from of reached) for (const to of graph[from] ?? []) reached.add(to);
  function path(from: number, seen = new Set<number>()): number[] | undefined {
    if (seen.has(from) || !p.mixer[from] || p.mixer[from].enabled === false) return;
    if (!from) return [0];
    seen.add(from);
    for (const to of graph[from]) {
      const rest = path(to, seen);
      if (rest) return [from, ...rest];
    }
  }
  const network = (insert: number) => {
    const inputs = p.mixer.filter((m) => reached.has(m.id) && graph[m.id].includes(insert)).map((m) => m.id);
    const channels = sources.filter((s) => s.insertId === insert).map((s) => s.channelId);
    const masterPath = path(insert);
    return { insert, inputs, channels, masterPath };
  };
  const checked = new Set<number>();
  function check(insert: number) {
    const n = network(insert);
    const m = p.mixer[insert];
    const key =
      m?.routes.length &&
      m.routes.every((to) => p.mixerValues.get(address(insert, 0x2000 + to)) === 0) &&
      graph[insert].length === 0;
    if (!checked.has(insert)) {
      if (!n.inputs.length && !n.channels.length) issues.push({ code: 'no-feed', insert });
      if (!n.masterPath && (!key || expected?.insert === insert))
        issues.push({ code: 'no-master-path', insert });
      checked.add(insert);
    }
    return n;
  }
  const lanes = all.map((c) => {
    if (!c.enabled) issues.push({ code: 'muted-automation', channel: c.channel });
    if (!c.targets.length) issues.push({ code: 'unlinked', channel: c.channel });
    if (c.problem) issues.push({ code: c.problem, channel: c.channel });
    const targets = c.targets.map((raw) => {
      const t = describe(p, raw);
      for (const code of t.issues) issues.push({ code, channel: c.channel, insert: t.insert, slot: t.slot });
      return { ...t, route: p.mixer[t.insert] ? check(t.insert) : undefined };
    });
    return { channel: c.channel, track: c.track, enabled: c.enabled, targets };
  });
  if (expected) {
    const { insert, slot, effect } = expected,
      m = p.mixer[insert],
      n = check(insert);
    if (!m || m.enabled === false) issues.push({ code: 'disabled-or-missing-return', insert });
    if (slot !== undefined || effect) {
      const f = m?.effects.find((f) => (slot !== undefined ? f.slot === slot : f.plugin === effect));
      if (!f) issues.push({ code: 'missing-slot', insert, slot });
      else {
        if (effect && effect !== f.plugin) issues.push({ code: 'wrong-effect', insert, slot });
        if (m?.effectsEnabled === false || p.mixerValues.get(address(insert, 0x1f00, f.slot)) === 0)
          issues.push({ code: 'disabled-slot', insert, slot });
      }
    }
    for (const input of expected.inputs ?? [])
      if (!n.inputs.includes(input)) issues.push({ code: 'missing-input', insert, input });
  }
  return { lanes, returns: expected ? network(expected.insert) : undefined, issues };
}
export function compareEffects(a: SavedProject, b: SavedProject, o: z.infer<typeof effectCheck>) {
  const changes: { code: string; insert?: number; channel?: number; slot?: number; raw?: number }[] = [];
  const { insert, allowedSlots, newChannels } = o;
  const allowed = (i: number, s: number) =>
    i === insert && allowedSlots.includes(s) && !a.mixer[i]?.effects.some((f) => f.slot === s);
  for (const i of new Set([...a.mixer, ...b.mixer].map((m) => m.id))) {
    const x = a.mixer[i],
      y = b.mixer[i];
    if (
      !x ||
      !y ||
      !same(x.routes, y.routes) ||
      x.enabled !== y.enabled ||
      x.effectsEnabled !== y.effectsEnabled
    )
      changes.push({ code: 'routing', insert: i });
    if (
      !same(
        x?.effects,
        y?.effects.filter((f) => !allowed(i, f.slot))
      )
    )
      changes.push({ code: 'effect-state', insert: i });
  }
  for (const raw of new Set([...a.mixerValues.keys(), ...b.mixerValues.keys()])) {
    const t = describe(b, raw);
    if (
      a.mixerValues.get(raw) !== b.mixerValues.get(raw) &&
      !(allowed(t.insert, t.slot) && ['mix', 'switch', 'parameter'].includes(t.kind))
    )
      changes.push({ code: 'mixer-value', raw, insert: t.insert, slot: t.slot });
  }
  for (const channel of new Set([
    ...a.channels.keys(),
    ...b.channels.keys(),
    ...a.links.keys(),
    ...b.links.keys(),
    ...newChannels,
  ])) {
    const x = a.channels.get(channel),
      y = b.channels.get(channel);
    if (newChannels.includes(channel)) {
      const links = b.links.get(channel) ?? [];
      if (x || !y?.points || !links.length || links.some((raw) => describe(b, raw).insert !== insert))
        changes.push({ code: 'unexpected-controller', channel });
    } else {
      if (!same(a.links.get(channel), b.links.get(channel))) changes.push({ code: 'changed-link', channel });
      if (
        !x ||
        !y ||
        x.stateHash !== y.stateHash ||
        x.insert !== y.insert ||
        x.samplePath !== y.samplePath ||
        x.levelRaw !== y.levelRaw ||
        x.enabled !== y.enabled
      )
        changes.push({ code: 'channel-state', channel });
    }
  }
  const baseline = curves(a),
    lanes = curves(b),
    eligible = [...instruments(b).values()].filter((s) => s.insertId === insert && s.events.length);
  const controls = lanes
    .filter((c) => c.targets.some((raw) => describe(b, raw).insert === insert))
    .map((c) => {
      const targets = c.targets.map((raw) => describe(b, raw));
      const windows = activity(c, c.start, c.end).map((w) => ({
        ...w,
        playing: eligible
          .filter((s) => s.events.some((n) => n.tick < w.endTick && n.tick + n.durationTicks > w.startTick))
          .map((s) => s.channelId),
      }));
      return { channel: c.channel, enabled: c.enabled, targets, windows, problem: c.problem };
    });
  for (const channel of newChannels)
    if (!controls.some((c) => c.channel === channel && c.enabled && c.targets.every((t) => !t.issues.length)))
      changes.push({ code: 'inactive-controller', channel });
  for (const r of o.parameters ?? []) {
    const raw = address(insert, r.param, r.slot);
    const before = baseline.filter((c) => c.channel === r.channel && c.targets.includes(raw)),
      after = lanes.filter((c) => c.channel === r.channel && c.targets.includes(raw));
    if (!after.some((c) => c.enabled && !c.problem) || same(before, after) || describe(b, raw).issues.length)
      changes.push({ code: 'parameter-not-changed', channel: r.channel, slot: r.slot });
  }
  const releaseChecks = releases(b, o.releases ?? []);
  const { notes, automation } = compareSections(a, b, {}).windows[0];
  if (notes.added.length || notes.changed.length || notes.missing.length || notes.moved.length)
    changes.push({ code: 'placements' });
  for (const n of [...automation.missing, ...automation.changed, ...automation.moved])
    if (!(o.parameters ?? []).some((p) => p.channel === n.source.channel))
      changes.push({ code: 'curve-change', channel: n.source.channel });
  for (const k of automation.added)
    if (!newChannels.includes(k.channel) && !o.parameters?.some((p) => p.channel === k.channel))
      changes.push({ code: 'curve-addition', channel: k.channel });
  const slots =
    b.mixer[insert]?.effects.map((f) => {
      const related = controls.filter((c) =>
        c.targets.some(
          (t) => t.insert === insert && t.slot === f.slot && ['mix', 'parameter', 'switch'].includes(t.kind)
        )
      );
      const wet = related.filter((c) => c.targets.some((t) => t.raw === address(insert, 0x1f01, f.slot)));
      const windows = wet.flatMap((c) => c.windows);
      const state = describe(b, address(insert, 0x1f01, f.slot));
      const mixRaw = b.mixerValues.get(state.raw);
      const blend = state.issues.length
        ? 'disabled'
        : wet.length
          ? windows.some((w) => w.unknown)
            ? 'unknown'
            : windows.length
              ? 'automated'
              : 'dry'
          : mixRaw === 0
            ? 'dry'
            : mixRaw === undefined
              ? 'unknown'
              : 'static';
      return {
        slot: f.slot,
        plugin: f.plugin,
        blend,
        mixRaw,
        controllers: related.map((c) => c.channel),
        wetWindows: windows,
      };
    }) ?? [];
  return { changes, eligible: eligible.map((s) => s.channelId), controls, slots, releaseChecks, notes };
}
