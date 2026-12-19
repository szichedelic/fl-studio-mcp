import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { parseMidi } from 'midi-file';
import {
  byte,
  event,
  word,
  textEvent,
  dword,
  note,
  clip,
  channel,
  mixer,
  fixture,
  project,
  control,
  controlId,
} from './fixtures.mjs';
import { parseSavedProject, readEvents } from '../dist/project/saved-project.js';
import { exportArrangement } from '../dist/project/midi-export.js';
import { timeline, placedNotes } from '../dist/project/arrangement.js';
import { renderCopy } from '../dist/project/stage-render.js';
import { planStems } from '../dist/project/stems.js';

function marker(tick, num, den, name) {
  return [event(148, dword(tick + 0x08000000)), byte(33, num), byte(34, den), textEvent(205, name)];
}
test('offsets, same-pitch overlap, repeat and meter map put bar 55 exactly at 90 seconds', async (t) => {
  // 18 bars of each signature = 216 beats at 144 BPM.
  const body = project(
    event(156, dword(144000)),
    ...channel(3),
    event(65, word(1)),
    event(224, Buffer.concat([note(), note(30, 3, 30), note(42, 3, 36, 60, 115)])),
    event(99, word(0)),
    ...marker(0, 5, 4, 'A'),
    ...marker(90 * 96, 4, 4, 'B'),
    ...marker(162 * 96, 6, 8, 'C'),
    ...marker(216 * 96, 4, 4, 'Return'),
    event(
      233,
      Buffer.concat([clip(0, 24), clip(96, 24), clip(216 * 96, 0), clip(300, 0, 96, 20481, 1, true)])
    )
  );
  const o = await fixture(t, body),
    outputDir = join(o.dir, 'MIDI');
  const r = await exportArrangement({ ...o, outputDir, sampleRate: 8000 });
  assert.equal(r.sections.at(-1).seconds, 90);
  assert.equal(r.sections.at(-1).bar, 55);
  assert.equal(r.overlaps, 3);
  assert.equal(r.excludedMuted, 3);
  assert.equal(r.clicks, 271);
  const all = parseMidi(await readFile(join(outputDir, 'Arrangement.mid')));
  const single = parseMidi(await readFile(join(outputDir, r.partMap[0].file)));
  assert.equal(all.header.format, 1);
  assert.equal(single.header.format, 0);
  const on = [];
  let tick = 0;
  for (const m of all.tracks[1]) {
    tick += m.deltaTime;
    if (m.type === 'noteOn') on.push([tick, m.channel, m.velocity]);
  }
  assert.deepEqual(on.slice(0, 4), [
    [6, 0, 92],
    [18, 1, 115],
    [102, 0, 92],
    [114, 1, 115],
  ]);
  const wav = await readFile(join(outputDir, 'Click.wav'));
  assert.ok(wav.readIntLE(44 + 720000 * 6, 3) > 1000000);
  await assert.rejects(exportArrangement({ ...o, outputDir }), /EEXIST/);
});
test('explicit pattern loop length, track mutes and unresolved tempo automation', () => {
  const lane = Buffer.alloc(13);
  lane.writeUInt32LE(1);
  const p = parseSavedProject(
    project(
      ...channel(3),
      event(65, word(1)),
      byte(26, 1),
      event(164, dword(48)),
      event(224, note(1)),
      event(223, Buffer.alloc(12)),
      event(99, word(0)),
      event(238, lane),
      event(233, clip(0, 0, 144))
    ),
    'test'
  );
  assert.deepEqual(
    [...placedNotes(p)].map((n) => [n.tick, n.enabled]),
    [
      [1, false],
      [49, false],
      [97, false],
    ]
  );
  assert.match(timeline(p).warnings[0], /tempo/);
  const time = timeline(p, [
    { tick: 0, bpm: 120 },
    { tick: 96, bpm: 60 },
  ]);
  assert.equal(time.seconds(192), 1.5);
  assert.deepEqual(time.warnings, []);
});
function routing() {
  const lanes = [];
  for (const [id, to, values] of [
    [8, 0, [0, 0, 0.8, 0.8, 0, 0]],
    [9, 2, [0.8, 0.8, 0, 0, 0.8, 0.8]],
  ]) {
    const points = Buffer.alloc(21 + 24 * 6);
    points.writeUInt32LE(6, 17);
    [0, 144, 0, 32, 0, 16].forEach((delta, i) => {
      points.writeDoubleLE(delta, 21 + i * 24);
      points.writeDoubleLE(values[i], 29 + i * 24);
    });
    lanes.push(
      ...channel(id),
      event(234, points),
      event(227, Buffer.concat([dword(id << 16), dword(0), dword(controlId(1, 0x2000 + to))]))
    );
  }
  return project(
    ...channel(3),
    ...lanes,
    event(216, Buffer.concat([control(controlId(1, 0x1fc0), 0), control(0x30000, 1)])),
    event(65, word(1)),
    event(224, note()),
    event(99, word(0)),
    event(233, Buffer.concat([clip(), clip(0, 0, 192 * 96, 8), clip(0, 0, 192 * 96, 9)])),
    ...mixer(
      [[], [0, 2, 3], [0], [1], []],
      [control(controlId(1, 0x2000), 0), control(controlId(3, 0x2001), 0)],
      true
    )
  );
}
test('automated direct passage coexists with bus. Isolation removes only mixer initializers', () => {
  const bytes = routing(),
    p = parseSavedProject(bytes, 'fixture'),
    plan = planStems(p);
  assert.deepEqual(plan.keys, [3]);
  assert.deepEqual(plan.importTogether, [2, 4]);
  assert.deepEqual(plan.passages[0].windows, [{ startTick: 144 * 96, endTick: 176 * 96 }]);
  assert.deepEqual(plan.substitutions, [{ mute: [2, 4], replaceWith: [1] }]);
  const wet = parseSavedProject(renderCopy(bytes, 'wet').buffer, 'wet');
  assert.deepEqual(wet.mixer[1].routes, [2, 3, 4]);
  assert.equal(wet.mixer.length, 6);
  assert.deepEqual(wet.links.get(8), [controlId(1, 0x2004)]);
  const iso = renderCopy(bytes, 'individual');
  assert.equal(iso.removedInitializers, 1);
  const events = [...readEvents(iso.buffer)];
  assert.equal(events.find((e) => e.id === 103).data.readUInt16LE(), 3);
  assert.equal(events.find((e) => e.id === 147).data.readUInt32LE(), 2);
  assert.equal(events.find((e) => e.id === 216).data.readUInt32LE(4), 0x30000);
  const flat = parseSavedProject(iso.buffer, 'iso');
  assert.equal(flat.links.size, 0);
  assert.equal(flat.mixer.length, 3);
  const pre = parseSavedProject(renderCopy(bytes, 'preMaster').buffer, 'pre');
  assert.equal(pre.mixer[0].effects.length, 0);
  assert.equal(p.mixer[0].effects.length, 1);
  assert.deepEqual(pre.links, p.links);
  const combined = parseSavedProject(renderCopy(bytes, 'wetPreMaster').buffer, 'combined');
  assert.equal(combined.mixer[0].effects.length, 0);
  assert.equal(combined.mixerValues.get(controlId(4, 0x1fc0)), 12800);
  assert.deepEqual(combined.links, wet.links);
  assert.deepEqual(combined.mixer[1].routes, [2, 3, 4]);
});
