import { z } from 'zod';
import { isDeepStrictEqual as same } from 'node:util';
import { pin, id, tick, sha256 } from './conflicts.js';
import { release, releases } from './effects.js';
import { curves, valueAt, type Curve } from './curves.js';
import { parseSavedProject, readEvents, readSavedBuffer, type SavedProject } from './saved-project.js';
import { clipEnabled, placedNotes, timeline } from './arrangement.js';
import { event, assemble } from './flp-copy.js';

const point = z.object({ tick, value: z.number().min(0).max(1) }).strict();
export const automationEdit = z
  .object({
    sourceHash: sha256,
    edits: z
      .array(
        z
          .object({ channel: id, insert: id, slot: id, param: id, points: z.array(point).min(2).max(10000) })
          .strict()
      )
      .max(128),
    releases: z.array(release).min(1).max(128),
    focus: z
      .object({
        channels: z.array(id).min(1).max(256),
        startTick: tick,
        endTick: tick,
        prerollTicks: tick.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type AutomationEdit = z.infer<typeof automationEdit>;
type Knot = z.infer<typeof point>;
function encode(data: Buffer, points: Knot[], ppq: number) {
  const n = data.readUInt32LE(17),
    out = Buffer.alloc(21 + points.length * 24);
  data.copy(out, 0, 0, 17);
  out.writeUInt32LE(points.length, 17);
  let prev = 0;
  points.forEach(({ tick, value }, i) => {
    out.writeDoubleLE((tick - prev) / ppq, 21 + i * 24);
    out.writeDoubleLE(value, 29 + i * 24);
    out.writeUInt32LE(i ? 0x02000000 : 0, 41 + i * 24);
    prev = tick;
  });
  return event(234, Buffer.concat([out, data.subarray(21 + n * 24)]));
}
function linear(c: Curve) {
  if (
    c.problem ||
    !c.enabled ||
    c.points.some(
      (k, i) => k.tension !== 0 || ![0, 0x02000000].includes(k.shape) || (i && k.tick <= c.points[i - 1].tick)
    )
  )
    throw Error('Ambiguous or unsupported linear automation on channel ' + c.channel);
}
function trim(c: Curve, start: number, end: number) {
  linear(c);
  const from = valueAt(c, start),
    to = valueAt(c, end);
  if (from === undefined || to === undefined) throw Error('Cannot interpolate automation boundaries.');
  return [
    { tick: 0, value: from },
    ...c.points
      .filter((k) => k.tick > start && k.tick < end)
      .map((k) => ({ tick: k.tick - start, value: k.value })),
    { tick: end - start, value: to },
  ];
}
function readback(p: SavedProject, expected: Map<number, Knot[]>) {
  for (const [channel, points] of expected) {
    const actual = p.channels.get(channel)?.points;
    if (
      !actual ||
      actual.length !== points.length ||
      actual.some(
        (k, i) => Math.abs(k.position * p.ppq - points[i].tick) > 1e-5 || k.value !== points[i].value
      )
    )
      throw Error('Automation point readback failed on ' + channel);
  }
}
export function automationCopy(input: Buffer, o: AutomationEdit) {
  const p = parseSavedProject(input, 'source.flp');
  pin(p, o.sourceHash);
  const events = [...readEvents(input)],
    all = curves(p),
    focus = o.focus;
  if (
    !p.version.startsWith('25.') ||
    events.filter((e) => e.id === 99).length !== 1 ||
    events.filter((e) => e.id === 233).length !== 1 ||
    timeline(p).warnings.length
  )
    throw Error('Requires one FL 25 Playlist, known tempo and explicit pattern lengths.');
  if (!focus && !o.edits.length) throw Error('No automation change or focus requested.');
  const selected = new Set(focus?.channels),
    origin = focus ? focus.startTick - (focus.prerollTicks ?? 0) : 0;
  const end = focus?.endTick ?? timeline(p).endTick;
  if (origin < 0 || end > timeline(p).endTick || (focus && focus.startTick >= end))
    throw Error('Invalid focused window.');
  if (focus) {
    if ([...selected].some((i) => !p.channels.has(i) || p.channels.get(i)?.points))
      throw Error('Invalid focused instrument.');
    if (
      p.arrangement!.markers.some(
        (m) => m.numerator && (m.numerator !== (p.numerator || 4) || m.denominator !== (p.denominator || 4))
      )
    )
      throw Error('Focus requires constant meter.');
    for (const n of placedNotes(p))
      if (n.enabled && selected.has(n.channel) && n.tick < origin && n.tick + n.durationTicks > origin)
        throw Error('Include more preroll for a held note.');
  }
  function unique(ch: number) {
    const list = all.filter((c) => c.channel === ch);
    if (list.length !== 1 || !list[0].enabled || p.channels.get(ch)?.duplicateId)
      throw Error('Select one enabled, unambiguous automation clip.');
    return list[0];
  }
  const points = new Map<number, Knot[]>();
  for (const edit of o.edits) {
    const c = unique(edit.channel);
    linear(c);
    const pts = edit.points;
    const target = ((0x7000 + 64 * edit.insert + edit.slot) * 65536 + edit.param) >>> 0;
    if (
      points.has(c.channel) ||
      c.targets.length !== 1 ||
      c.targets[0] !== target ||
      !p.mixer[edit.insert]?.effects.some((e) => e.slot === edit.slot) ||
      edit.slot >= 64 ||
      edit.insert >= 256 ||
      !(edit.param === 0x1f01 || edit.param === 0x1f00 || edit.param >= 0x8000 || edit.param < 0x1f00)
    )
      throw Error('Missing, repeated or mismatched effect link.');
    if (
      pts[0].tick !== c.start ||
      pts.at(-1)!.tick !== c.end ||
      pts.some((k, i) => i && k.tick <= pts[i - 1].tick)
    )
      throw Error('Supply ordered points including both absolute clip boundaries.');
    c.points = pts.map((k) => ({ ...k, tension: 0, shape: 0 }));
    points.set(
      c.channel,
      pts.map((k) => ({ ...k, tick: k.tick - c.start }))
    );
  }
  const clips = p.arrangement!.clips;
  function playlist(data: Buffer) {
    const size = data.length / clips.length,
      rows = [];
    for (const [i, c] of clips.entries()) {
      const start = Math.max(origin, c.tick),
        stop = Math.min(end, c.tick + c.lengthTicks);
      if (start >= stop || !clipEnabled(p, c)) continue;
      const row = Buffer.from(data.subarray(i * size, (i + 1) * size));
      row.writeUInt32LE(start - origin);
      row.writeUInt32LE(stop - start, 8);
      if ('pattern' in c) {
        const pattern = p.patterns.get(c.pattern);
        if (!pattern?.notes.some((n) => selected.has(n.channel))) continue;
        const offset = c.patternOffsetTicks + start - c.tick;
        row.writeInt32LE(offset, 24);
        row.writeInt32LE(offset + stop - start, 28);
      } else {
        if (!p.channels.get(c.channel)?.points) {
          if (selected.has(c.channel)) throw Error('Focused audio clips require native editing.');
          continue;
        }
        const lane = unique(c.channel);
        points.set(c.channel, trim(lane, start, stop));
        row.writeFloatLE(0, 24);
        row.writeFloatLE((stop - start) / p.ppq, 28);
      }
      rows.push(row);
    }
    return event(233, Buffer.concat(rows));
  }
  const list = focus ? playlist(events.find((e) => e.id === 233)!.data) : undefined;
  const body: Buffer[] = [];
  let ch = -1;
  for (const { id, raw, data } of events) {
    if (id === 64) ch = data.readUInt16LE();
    if (id === 217 || id === 242) continue;
    if (id === 234 && points.has(ch)) {
      body.push(encode(data, points.get(ch)!, p.ppq));
      continue;
    }
    if (focus) {
      if ([148, 205, 33, 34].includes(id)) continue;
      if (id === 233) {
        body.push(list!);
        continue;
      }
      if (id === 224) {
        const kept = [];
        for (let i = 0; i < data.length; i += 24)
          if (selected.has(data.readUInt16LE(i + 6))) kept.push(data.subarray(i, i + 24));
        body.push(event(id, Buffer.concat(kept)));
        continue;
      }
    }
    body.push(raw);
  }
  const buffer = assemble(input, body),
    out = parseSavedProject(buffer, 'copy.flp');
  readback(out, points);
  if (
    !same(out.links, p.links) ||
    !same(out.mixer, p.mixer) ||
    !same(out.mixerValues, p.mixerValues) ||
    (!focus && (!same(out.patterns, p.patterns) || !same(out.arrangement, p.arrangement)))
  )
    throw Error('Mixer, link or placement readback failed.');
  const wanted = [...placedNotes(p, origin, end)]
    .filter((n) => !focus || (n.enabled && selected.has(n.channel)))
    .map((n) => ({ ...n, tick: n.tick - origin }));
  const actual = [...placedNotes(out)];
  if (
    !same(wanted, actual) ||
    (focus &&
      (!actual.some((n) => n.tick >= focus.startTick - origin) || timeline(out).endTick !== end - origin))
  )
    throw Error('Empty, changed or incomplete focused placement grid.');
  const checks = releases(
    out,
    o.releases.map((r) => ({ ...r, tick: r.tick - origin }))
  );
  if (checks.some((r) => r.status !== 'pass')) throw Error('Release check failed or unresolved.');
  return {
    buffer,
    proof: {
      sourceHash: p.sha256,
      origin,
      end,
      focus,
      notes: actual.length,
      links: out.links.size,
      checks,
      curves: [...points.keys()],
      durationSeconds: timeline(out).seconds(end - origin),
    },
  };
}

export const focusProof = z
  .object({ sourcePath: z.string(), automation: automationEdit, offsetTick: tick.optional() })
  .strict();
// Compare the actual render input against the pinned edit recipe. offsetTick
// also permits checking one side of a longer native A/B print.
export async function verifyFocus(project: SavedProject, o: z.infer<typeof focusProof>) {
  if (!o.automation.focus) throw Error('Supply the original focus selection.');
  const { buffer, proof } = automationCopy(await readSavedBuffer(o.sourcePath), o.automation);
  const wanted = parseSavedProject(buffer, 'expected.flp'),
    offset = o.offsetTick ?? 0;
  const len = proof.end - proof.origin,
    clock = timeline(project);
  if (
    clock.warnings.length ||
    project.ppq !== wanted.ppq ||
    project.bpm !== wanted.bpm ||
    clock.endTick < offset + len
  )
    throw Error('Printed focus timing mismatch.');
  const notes = (p: SavedProject, start: number) =>
    [...placedNotes(p, start, start + len)]
      .filter((n) => n.enabled)
      .map((n) => [n.tick - start, n.channel, n.key, n.velocity, n.durationTicks].join('/'))
      .sort();
  if (!same(notes(wanted, 0), notes(project, offset))) throw Error('Printed focus note mismatch.');
  if (
    !same(project.links, wanted.links) ||
    !same(project.mixer, wanted.mixer) ||
    !same(project.mixerValues, wanted.mixerValues)
  )
    throw Error('Printed focus routing or effect state mismatch.');
  for (const [id, c] of wanted.channels)
    if (c.stateHash !== project.channels.get(id)?.stateHash)
      throw Error('Printed focus instrument mismatch.');
  const inRange = (p: SavedProject, at: number) =>
    curves(p).filter((c) => c.enabled && c.start < at + len && c.end > at);
  const actual = inRange(project, offset),
    expected = inRange(wanted, 0);
  if (actual.length !== expected.length) throw Error('Printed focus curve count mismatch.');
  for (const c of expected) {
    const matches = actual.filter(
      (a) =>
        a.channel === c.channel &&
        Math.max(offset, a.start) === offset + c.start &&
        Math.min(a.end, offset + len) === offset + c.end
    );
    if (matches.length !== 1) throw Error('Missing or ambiguous printed focus curve ' + c.channel);
    const a = matches[0];
    linear(a);
    const ticks = new Set([
      ...c.points.map((k) => k.tick),
      ...a.points.filter((k) => k.tick >= offset && k.tick <= offset + len).map((k) => k.tick - offset),
    ]);
    for (const t of ticks) {
      const x = valueAt(c, t),
        y = valueAt(a, t + offset);
      if (x === undefined || y === undefined || Math.abs(x - y) > 1e-6)
        throw Error('Printed focus automation mismatch on ' + c.channel + ' at ' + t);
    }
  }
  return { ...proof, offset, requiredSeconds: clock.seconds(offset + len) };
}
