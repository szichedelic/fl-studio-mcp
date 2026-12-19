import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import {
  fixture,
  project,
  channel,
  clip,
  event,
  word,
  curve,
  note,
  controlId,
  control,
  mixer,
  wave,
} from './fixtures.mjs';
import { hash } from '../dist/project/files.js';
import { offline } from './offline.mjs';
import { stageRender } from '../dist/project/stage-render.js';
import { checkSplit } from '../dist/audio/split.js';
function routed(offset = 0) {
  const pass = 8 * 384;
  return project(
    ...channel(3),
    ...channel(4, 3),
    ...curve(7, controlId(1, 0x2000), [
      [0, 0],
      [384, 0],
      [384, 1],
      [pass + 384, 1],
      [pass + 384, 0],
      [pass + 768, 0],
    ]),
    ...curve(8, controlId(1, 0x2002), [
      [0, 1],
      [384, 1],
      [384, 0],
      [pass + 384, 0],
      [pass + 384, 1],
      [pass + 768, 1],
    ]),
    event(65, word(1)),
    event(
      224,
      Buffer.concat([note(offset), note(offset + 120), note(offset + 384), note(offset + 900), note(0, 4)])
    ),
    event(99, word(0)),
    event(233, Buffer.concat([clip(0, 0, pass + 768), clip(0, 0, pass + 768, 7), clip(0, 0, pass + 768, 8)])),
    ...mixer([[], [0, 2], [0], [2], []], [control(controlId(1, 0x2000), 0)])
  );
}
test('06 native wet split requires a fresh receipt, complete bus and direct path, closed files and neutral master', async (t) => {
  const body = routed(),
    { dir, projectPath } = await fixture(t, body),
    call = await offline(t);
  const outputDir = join(dir, 'stage'),
    sourceHash = hash(body);
  const files = [
    { file: 'Bus.wav', insertId: 2 },
    { file: 'Direct.wav', insertId: 4 },
  ];
  const split = { sourceHash, sampleRate: 8000, frames: 160000, master: 'Master.wav', files };
  const args = { projectPath, outputDir, mode: 'wetPreMaster', split };
  const s = await call('stage_render_project', args, 'split');
  const check = {
    outputDir,
    split: {
      receiptHash: s.split.receiptHash,
      sourceHash,
      stagedHash: s.projectHash,
      samePassAndGain: true,
      writerClosed: true,
    },
  };
  const poll = () => checkSplit(outputDir, check.split);
  assert.equal(s.split.map[1].originalId, 1);
  await assert.rejects(stageRender(args), /EEXIST/);
  await assert.rejects(
    stageRender({ ...args, outputDir: join(dir, 'bad'), split: { ...split, files: files.slice(0, 1) } }),
    /Missing required/
  );
  const print = (file, data) => writeFile(join(s.split.renderDir, file), data);
  const direct = (i) => (i >= 16000 && i < 144000 ? 0.125 : 0);
  const bus = wave(0.25, 160000, 32, true),
    part = wave(direct, 160000, 32, true);
  await print(
    'Master.wav',
    wave((i) => 0.25 + direct(i), 160000, 32, true)
  );
  assert.equal((await poll()).state, 'waiting-for-splits');
  await print('Bus.wav', bus);
  assert.equal((await poll()).state, 'waiting-for-splits');
  await print('Direct.wav', part.subarray(0, -4));
  assert.equal((await poll()).state, 'pending');
  await print('Direct.wav', part);
  const ok = await call('check_render_batch', check, 'split');
  assert.equal(ok.state, 'complete', JSON.stringify(ok.report?.issues));
  assert.equal(ok.report.comparison.windows.length, 20);
  assert.ok(ok.receipt.manifest.expected.every((e) => e.sha256));
  assert.equal(ok.master.sha256, ok.receipt.manifest.expected.at(-1).sha256);
  await print('Bus.wav', wave(0.5, 160000, 32, true));
  const bad = await poll();
  assert.equal(bad.state, 'failed');
  assert.ok(!bad.report.comparison.pass);
  assert.ok(!bad.receipt);
  assert.deepEqual(await readFile(projectPath), body);
  await writeFile(projectPath, routed(4));
  await assert.rejects(poll(), /stale/);
});
test('06 individual original channel identity stays distinct from staged insert', async (t) => {
  const body = routed(),
    { dir, projectPath } = await fixture(t, body);
  const result = await stageRender({
    projectPath,
    outputDir: join(dir, 'iso'),
    mode: 'individual',
    split: {
      sourceHash: hash(body),
      sampleRate: 8000,
      master: 'Ref.wav',
      files: [
        { channelId: 3, file: 'A.wav' },
        { channelId: 4, file: 'B.wav' },
      ],
    },
  });
  assert.deepEqual(
    result.split.map.map((m) => [m.originalId, m.stagedInsertId]),
    [
      [3, 1],
      [4, 2],
    ]
  );
});
