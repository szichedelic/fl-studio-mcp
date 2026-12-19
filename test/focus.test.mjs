import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { readFile, writeFile, stat } from 'node:fs/promises';
import {
  fixture,
  project,
  curve,
  event,
  note,
  clip,
  word,
  channel,
  controlId,
  mixer,
  textEvent,
  stereo,
} from './fixtures.mjs';
import { offline } from './offline.mjs';
import { readSavedProject } from '../dist/project/saved-project.js';
import { placedNotes } from '../dist/project/arrangement.js';
import { automationCopy, verifyFocus } from '../dist/project/automation-edit.js';
import { curves, valueAt } from '../dist/project/curves.js';
import { hash } from '../dist/project/files.js';
import { runBatch } from '../dist/audio/native-batch.js';

function source() {
  const m = mixer([[], [0, 2], [0], []]);
  let n = 0;
  const slot = m.findIndex((e) => e[0] === 98 && ++n === 2);
  m.splice(slot, 0, textEvent(201, 'Delay'), event(213, Buffer.from([1, 2, 3])));
  return project(
    ...channel(2),
    ...channel(3, 2),
    ...curve(5, controlId(1, 0x1f01), [
      [0, 0],
      [288, 0.9],
      [480, 0.6],
      [768, 0],
    ]),
    ...curve(6, controlId(1, 0x2002), [
      [0, 0],
      [192, 1],
      [480, 0],
    ]),
    event(65, word(1)),
    event(224, Buffer.concat([note(0, 2), note(226, 2), note(260, 3), note(312, 2), note(390, 2)])),
    event(99, word(0)),
    event(233, Buffer.concat([clip(0, -1, 768), clip(0, 0, 768, 5, 2), clip(96, 0, 480, 6, 3)])),
    ...m
  );
}
const body = source(),
  sourceHash = hash(body);
const target = { channel: 5, insert: 1, slot: 0, param: 0x1f01 };
const automation = {
  sourceHash,
  edits: [
    {
      ...target,
      points: [
        { tick: 0, value: 0 },
        { tick: 288, value: 0.75 },
        { tick: 480, value: 0 },
        { tick: 768, value: 0 },
      ],
    },
  ],
  releases: [{ ...target, tick: 480, value: 0 }],
  focus: { channels: [2], startTick: 288, endTick: 576, prerollTicks: 96 },
};
test('08 focused copy rebases pickups, local sends and releases. Printed audio requires the correct automation', async (t) => {
  const { projectPath, dir } = await fixture(t, body),
    outputDir = join(dir, 'focus'),
    call = await offline(t);
  const args = { projectPath, outputDir, mode: 'mix', automation };
  const stage = await call('stage_render_project', args, 'automation');
  assert.equal(stage.automation.origin, 192);
  const p = await readSavedProject(stage.path);
  assert.deepEqual(
    [...placedNotes(p)].map((n) => n.tick),
    [34, 120, 198]
  );
  assert.equal(
    valueAt(
      curves(p).find((c) => c.channel === 6),
      0
    ),
    0.5
  );
  assert.equal(
    valueAt(
      curves(p).find((c) => c.channel === 5),
      288
    ),
    0
  );
  assert.deepEqual(p.links, (await readSavedProject(projectPath)).links);
  const wav = stereo(16000, (t) => 0.1 * Math.sin(440 * t), 8000);
  await writeFile(join(dir, 'solo.wav'), wav);
  const focusProof = { sourcePath: projectPath, automation };
  const check = {
    pass: 'mix',
    renderDir: dir,
    projectPath: stage.path,
    projectHash: stage.projectHash,
    focusProof,
    expected: [{ file: 'solo.wav', sha256: hash(wav), role: 'mastered' }],
  };
  const r = await call('verify_render_set', check, 'focusProof');
  assert.equal(r.status, 'pass');
  assert.equal(r.focus.links, 2);
  const bad = structuredClone(automation);
  bad.edits[0].points[1].value = 0.12;
  await assert.rejects(verifyFocus(p, { sourcePath: projectPath, automation: bad }), /automation mismatch/);
  p.arrangement.clips = p.arrangement.clips.filter((c) => c.channel !== 6);
  await assert.rejects(verifyFocus(p, focusProof), /curve count/);
  const short = stereo(12000, (t) => 0.1 * Math.sin(440 * t), 8000);
  await writeFile(join(dir, 'solo.wav'), short);
  check.expected[0].sha256 = hash(short);
  const failed = await call('verify_render_set', check, 'focusProof');
  assert.equal(failed.status, 'fail');
  assert.ok(!failed.manifest);
  assert.throws(() => automationCopy(body, { ...automation, edits: [] }), /Release/);
  const badTarget = structuredClone(automation);
  badTarget.edits[0].slot++;
  const unused = join(dir, 'unused');
  await assert.rejects(
    call('stage_render_project', { ...args, automation: badTarget, outputDir: unused }, 'automation'),
    /link/
  );
  await assert.rejects(stat(unused), /ENOENT/);
  await assert.rejects(call('stage_render_project', args, 'automation'), /EEXIST/);
  assert.deepEqual(await readFile(projectPath), body);
});
test('08 native focus host validates the staged recipe before issuing a manifest', async (t) => {
  const { projectPath, dir } = await fixture(t, body),
    outputDir = join(dir, 'native');
  const jobs = [{ projectPath, mode: 'mix', automation, sampleRate: 8000 }];
  const host = {
    snapshot: async () => ({ processes: [], values: { InputFXBox: '1', MasterFXBox: '1', BatchBox: '0' } }),
    restore: async () => {},
    render: async (file) => {
      await writeFile(
        file.replace('.flp', '.wav'),
        stereo(16000, (t) => 0.1 * Math.sin(440 * t), 8000)
      );
      return 0;
    },
  };
  const r = await runBatch({ jobs, outputDir }, host);
  assert.equal(r.state, 'complete', r.attempts[0].detail);
  const receipt = JSON.parse(await readFile(join(outputDir, 'job-1-attempt-1.json')));
  assert.equal(receipt.report.focus.notes, 3);
  assert.deepEqual(receipt.report.manifest.focusProof.automation, automation);
  assert.deepEqual(await readFile(projectPath), body);
});
