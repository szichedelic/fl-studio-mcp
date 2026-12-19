import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile, readFile } from 'node:fs/promises';
import {
  fixture,
  project,
  channel,
  event,
  word,
  dword,
  note,
  clip,
  controlId,
  control,
  mixer,
  byte,
  textEvent,
} from './fixtures.mjs';
import { hash } from '../dist/project/files.js';
import { parseSavedProject as parse } from '../dist/project/saved-project.js';
import { compareSavedProjects as compare } from '../dist/project/project-report.js';
import { offline } from './offline.mjs';

const pattern = (id, ...notes) => [event(65, word(id)), event(224, Buffer.concat(notes))];
const playlist = (...clips) => [event(99, word(0)), event(233, Buffer.concat(clips))];
function pairs(x, y, opts) {
  return compare(parse(x, 'a'), parse(y, 'b'), {
    referenceHash: hash(x),
    targetHash: hash(y),
    scope: 'used',
    includeDetails: false,
    ...opts,
  });
}
test('01 MCP compares sounding voices across lanes, preserving source multiplicity and rests', async (t) => {
  const song = (add, fix = false) =>
    project(
      event(156, dword(168000)),
      ...channel(1),
      ...channel(2),
      ...channel(3),
      ...pattern(1, note(0, 1), note(40, 2, 90), note(160, 1), note(202, 3), note(202, 3), note(250, 1)),
      ...pattern(
        2,
        note(fix ? 32 : 1, 1),
        note(50, 2, 40, fix ? 61 : 60),
        note(fix ? 140 : 155, 1, 2, 64),
        note(184, 1),
        note(250, 2)
      ),
      ...playlist(
        clip(0, 0, 384),
        clip(384, 0, 384),
        clip(0, 0, 384, 20481, 2, true),
        ...(add ? [clip(0, 0, 384, 20482, 3)] : [])
      )
    );
  const a = song(false),
    b = song(true),
    { projectPath, dir } = await fixture(t, a),
    targetPath = join(dir, 'b.flp');
  await writeFile(targetPath, b);
  const call = await offline(t),
    conflicts = { toleranceTicks: 5, drumChannels: [1], tracks: [3] };
  const args = {
    referencePath: projectPath,
    targetPath,
    referenceHash: hash(a),
    targetHash: hash(b),
    conflicts,
  };
  const r = await call('compare_saved_projects', args, 'conflicts');
  const f = r.conflicts.findings;
  assert.deepEqual(f.map((x) => x.kind).sort(), ['drum-timing', 'same-key', 'same-key']);
  assert.equal(f.find((x) => x.tick === 1).overlapTicks, 23);
  assert.equal(f.find((x) => x.tick === 50).second.track, 3);
  assert.equal(pairs(a, song(true, true), { conflicts }).conflicts.findings.length, 0);
  await assert.rejects(
    call('compare_saved_projects', { ...args, targetHash: hash(a) }, 'targetHash'),
    /stale/
  );
  assert.deepEqual(await readFile(projectPath), a);
  assert.deepEqual(await readFile(targetPath), b);
});

import { curve } from './fixtures.mjs';
test('02 local and global automation, shifted throw, doubled tom and changed link', async (t) => {
  const song = (at, late = 0) =>
    project(
      ...channel(1),
      ...channel(2),
      ...curve(5, controlId(1, 0x2002), [
        [0, 0],
        [48, 1],
        [96, 0],
      ]),
      ...curve(6, controlId(1, 0x1fc0), [
        [0, 0],
        [at + 96, 1],
        [at + 1536, 0],
      ]),
      ...pattern(1, note(40, 1), note(40, 2), ...(late ? [note(40, 1)] : [])),
      ...playlist(clip(at, 0, 1536), clip(at + late, 0, 96, 5, 2), clip(0, 0, at + 1536, 6, 3))
    );
  const x = song(3456),
    y = song(384),
    z = song(384, 384);
  const opts = { sections: [{ sourceStart: 3456, targetStart: 384, lengthTicks: 1536 }] };
  const [w] = pairs(x, y, opts).revision.windows;
  assert.equal(w.notes.retained, 2);
  assert.equal(w.automation.retained, 4);
  assert.equal(w.automation.changed.length, 0);
  const { projectPath, dir } = await fixture(t, x),
    targetPath = join(dir, 'late.flp');
  await writeFile(targetPath, z);
  const call = await offline(t),
    r = await call(
      'compare_saved_projects',
      { referencePath: projectPath, targetPath, referenceHash: hash(x), targetHash: hash(z), ...opts },
      'sections'
    );
  const [bad] = r.revision.windows;
  assert.equal(bad.shiftedControls.length, 1);
  assert.equal(bad.shiftedControls[0].actualTick, 768);
  assert.equal(bad.duplicates.length, 1);
  assert.equal(bad.duplicates[0].duplicate.tick, 424);
  assert.deepEqual(
    bad.automation.moved.map((m) => m.offsetTicks),
    [384, 384, 384]
  );
  assert.equal(bad.automation.moved[1].expectedTick, 432);
  const altered = parse(y, 'b');
  altered.links.set(5, [123]);
  altered.arrangement.clips[1].offsetBeats = 2;
  const report = compare(parse(x, 'a'), altered, {
    ...opts,
    referenceHash: hash(x),
    targetHash: hash(y),
  }).revision;
  assert.equal(report.targetChanges.length, 1);
  assert.equal(report.windows[0].unresolved.target.length, 1);
  assert.deepEqual(await readFile(projectPath), x);
  assert.deepEqual(await readFile(targetPath), z);
});
test('02 insertions retain edited pitches and levels, detect stale and omitted notes', () => {
  const make = (shift, stale = false, drop = false) =>
    project(
      ...channel(1),
      event(219, Buffer.concat([dword(0), dword(stale ? 6800 : 3929)])),
      ...pattern(1, ...[0, 20, 40, 60, ...(drop ? [] : [60])].map((t) => note(t, 1, 10, stale ? 62 : 63))),
      ...pattern(2, note(0, 1)),
      ...playlist(clip(96 + shift), clip(192 + shift), ...(shift ? [clip(96, 0, 96, 20482)] : []))
    );
  const a = make(0),
    b = make(4608),
    opts = { insertions: [{ sourceTick: 96, lengthTicks: 4608 }] };
  const good = pairs(a, b, opts).revision;
  assert.equal(good.windows[0].notes.retained, 10);
  assert.equal(good.windows[0].notes.added.length, 1);
  assert.deepEqual(good.levelChanges, []);
  const bad = pairs(a, make(4608, true), opts).revision;
  assert.equal(bad.levelChanges[0].target, 6800);
  assert.equal(bad.windows[0].notes.changed.length, 10);
  assert.equal(pairs(a, make(4608, false, true), opts).revision.windows[0].notes.missing.length, 2);
  assert.throws(() => pairs(a, b, { ...opts, referenceHash: hash(b) }), /stale/);
  const other = Buffer.from(b);
  other.writeUInt16LE(192, 12);
  assert.throws(() => pairs(a, other, opts), /PPQ/);
});

import { reportSavedProject } from '../dist/project/project-report.js';
function effectSong({
  fx = true,
  feed = true,
  muted = false,
  disabled = false,
  late = false,
  send = 0,
  reroute = false,
  mutedNote = false,
} = {}) {
  const mix = mixer(
    [[], feed ? [2] : [], reroute ? [] : [0], []],
    [control(controlId(1, 0x2002), send), ...(fx ? [control(controlId(2, 0x1f00), disabled ? 0 : 1)] : [])]
  );
  let idx = 0;
  for (let i = 0; i < mix.length; i++)
    if (mix[i][0] === 98 && idx++ === 2) {
      if (fx) mix.splice(i, 0, textEvent(201, 'Test Delay'), event(213, Buffer.from([1])));
      break;
    }
  return project(
    event(156, dword(144000)),
    ...channel(1),
    ...channel(2, 2),
    ...curve(4, controlId(1, 0x2002), [
      [0, 0],
      [96, 1],
      [768, 0],
    ]),
    ...curve(5, controlId(2, 0x1fc0), [
      [0, 1],
      [768, 1],
    ]),
    ...curve(6, controlId(2, 0x1f01), [
      [0, 0],
      [24, 1],
      [late ? 480 : 384, 0],
      [768, 0],
    ]),
    ...curve(7, controlId(2, 3), [
      [0, 0],
      [384, 0.75],
      [768, 1],
    ]),
    ...pattern(1, note(24, 1, 94), note(100, 2)),
    ...playlist(
      clip(0, -1, 768, 20481, 1, mutedNote),
      clip(768, 24, 80),
      clip(0, 0, 768, 4, 2, muted),
      clip(0, 0, 768, 5),
      clip(0, 0, 768, 6),
      clip(0, 0, 768, 7)
    ),
    ...mix
  );
}
test('03 disconnected returns, initially zero sends, bypass and release on downbeat', async (t) => {
  const routing = { expectedReturn: { insert: 2, inputs: [1], slot: 0, effect: 'Test Delay' } };
  function codes(opts) {
    const p = parse(effectSong(opts), 'fixture');
    p.channels.get(2).enabled = false;
    return reportSavedProject(p, { scope: 'used', projectHash: p.sha256, routing }).routing.issues.map(
      (i) => i.code
    );
  }
  const broken = codes({ fx: false, feed: false });
  assert.ok(broken.includes('missing-slot') && broken.includes('no-feed'));
  assert.deepEqual(codes({}), []);
  assert.ok(codes({ muted: true }).includes('no-feed'));
  assert.ok(codes({ muted: true }).includes('muted-automation'));
  assert.ok(codes({ disabled: true }).includes('disabled-slot'));
  assert.ok(codes({ reroute: true }).includes('no-master-path'));
  const x = effectSong({ fx: false }),
    y = effectSong();
  const { projectPath, dir } = await fixture(t, x),
    targetPath = join(dir, 'fx.flp');
  await writeFile(targetPath, y);
  const call = await offline(t);
  const inspect = await call(
    'inspect_saved_project',
    { path: targetPath, projectHash: hash(y), routing },
    'routing'
  );
  assert.deepEqual(inspect.routing.returns.masterPath, [2, 0]);
  const effectCheck = {
    insert: 2,
    allowedSlots: [0],
    newChannels: [],
    releases: [{ insert: 2, slot: 0, param: 0x1f01, channel: 6, tick: 384, value: 0 }],
  };
  const args = {
    referencePath: projectPath,
    targetPath,
    referenceHash: hash(x),
    targetHash: hash(y),
    effectCheck,
  };
  const r = await call('compare_saved_projects', args, 'effectCheck');
  assert.deepEqual(r.effects.changes, []);
  assert.equal(r.effects.releaseChecks[0].status, 'pass');
  assert.equal(r.effects.notes.retained, 4);
  assert.ok(r.effects.controls.find((c) => c.channel === 6).windows.some((w) => w.playing.includes(2)));
  const diff = (opts) => pairs(x, effectSong(opts), { effectCheck }).effects;
  assert.equal(diff({ late: true }).releaseChecks[0].status, 'mismatch');
  for (const [opts, code] of [
    [{ send: 12 }, 'mixer-value'],
    [{ reroute: true }, 'routing'],
    [{ mutedNote: true }, 'placements'],
  ])
    assert.ok(diff(opts).changes.some((c) => c.code === code));
  assert.deepEqual(await readFile(projectPath), x);
  assert.deepEqual(await readFile(targetPath), y);
});

test('02 identical notes in inserted bars remain additions even if an old onset went missing', () => {
  const make = (tick) => project(...channel(3), ...pattern(1, note()), ...playlist(clip(tick)));
  const r = pairs(make(96), make(96), {
    insertions: [{ sourceTick: 96, lengthTicks: 384 }],
    includeDetails: true,
  });
  const n = r.revision.windows[0].notes;
  assert.equal(n.missing.length, 1);
  assert.equal(n.added.length, 1);
  assert.equal(n.moved.length, 0);
});
test('03 allowed effect and two new lanes with dry cutoff, explicit release and unchanged requested parameter', () => {
  const make = (add, late = false) => {
    const m = mixer([[], [0], []]);
    let count = 0;
    const index = m.findIndex((e) => e[0] === 98 && ++count === 2);
    if (add) m.splice(index, 0, textEvent(201, 'Test Filter'), event(213, Buffer.from([7])));
    return project(
      event(156, dword(144000)),
      ...channel(1),
      ...pattern(1, note(0, 1), note(100, 1)),
      ...(add
        ? [
            ...curve(6, controlId(1, 0x1f01), [
              [0, 0],
              [28800, 0.8],
              [late ? 29280 : 29184, 0],
              [30000, 0],
            ]),
            ...curve(7, controlId(1, 0x8000), [
              [0, 0.1],
              [29184, 0.8],
              [30000, 0.1],
            ]),
          ]
        : []),
      ...playlist(
        clip(28800, -1, 768),
        clip(29600, 50, 300),
        ...(add ? [clip(0, 0, 30000, 6), clip(0, 0, 30000, 7)] : [])
      ),
      ...m
    );
  };
  const x = make(false),
    y = make(true);
  const effectCheck = {
    insert: 1,
    allowedSlots: [0],
    newChannels: [6, 7],
    parameters: [{ channel: 7, slot: 0, param: 0x8000 }],
    releases: [{ channel: 6, insert: 1, slot: 0, param: 0x1f01, tick: 29184, value: 0 }],
  };
  const ok = pairs(x, y, { effectCheck }).effects;
  assert.deepEqual(ok.changes, []);
  assert.equal(ok.notes.retained, 3);
  assert.equal(ok.releaseChecks[0].actual, 0);
  assert.equal(ok.slots[0].blend, 'automated');
  assert.equal(ok.slots[0].wetWindows.at(-1).endTick, 29184);
  assert.ok(ok.slots[0].wetWindows.some((w) => w.playing.length));
  assert.equal(pairs(x, make(true, true), { effectCheck }).effects.releaseChecks[0].status, 'mismatch');
  const stale = pairs(y, y, { effectCheck: { ...effectCheck, newChannels: [] } }).effects;
  assert.ok(stale.changes.some((c) => c.code === 'parameter-not-changed'));
});
