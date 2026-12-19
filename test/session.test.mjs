import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import {
  fixture,
  project,
  channel,
  event,
  textEvent,
  dword,
  word,
  clip,
  note,
  mixer,
  wave,
  basic,
} from './fixtures.mjs';
import { readSavedProject } from '../dist/project/saved-project.js';
import { collectProject } from '../dist/project/flp-copy.js';
import { packageSession } from '../dist/project/package.js';
import { verifyZip } from '../dist/project/archive.js';
import { runBatch, batchStatus } from '../dist/audio/native-batch.js';
import { fileHash, hash } from '../dist/project/files.js';

test('collection resolves same names by content and rejects missing samples', async (t) => {
  const bytes = project(
    ...['one', 'two', 'three'].flatMap((s, i) => [...channel(i), textEvent(196, s + '/same.wav')]),
    event(99, word(0)),
    event(233, clip())
  );
  const { dir, projectPath } = await fixture(t, bytes);
  for (const name of ['one', 'two', 'three']) {
    await mkdir(join(dir, name));
    await writeFile(join(dir, name, 'same.wav'), wave(name === 'two' ? 0.5 : 0.1));
  }
  const moved = await collectProject(bytes, projectPath, join(dir, 'copy'));
  assert.equal(moved.references, 3);
  assert.equal(moved.samples.length, 2);
  const p = await readSavedProject(moved.path);
  assert.equal(p.channels.get(0).samplePath, p.channels.get(2).samplePath);
  assert.notEqual(p.channels.get(0).samplePath, p.channels.get(1).samplePath);
  assert.deepEqual(await readFile(projectPath), bytes);
  await assert.rejects(
    collectProject(project(...channel(1), textEvent(196, 'absent.wav')), projectPath, join(dir, 'missing')),
    /Missing sample/
  );
});
test('session rechecks audio, stores exact FLP and FST, verifies ZIP and never overwrites', async (t) => {
  const o = await fixture(t);
  const outputDir = join(o.dir, 'export');
  const expected = [
    { role: 'audible', file: 'stem.wav', insertId: 1 },
    { role: 'tracking', file: 'guide.wav' },
    { role: 'mastered', file: 'master.wav' },
  ];
  for (const e of expected) await writeFile(join(o.dir, e.file), wave());
  const manifest = {
    ...o,
    pass: 'session',
    expected,
    nullTest: { reference: 'guide.wav', sum: ['stem.wav'], samePassAndGain: true },
  };
  const receipt = await packageSession({ outputDir, manifest });
  assert.equal(receipt.notes, 1);
  assert.equal(receipt.states, 1);
  assert.equal(receipt.sha256, await fileHash(receipt.archive));
  assert.deepEqual(await readFile(join(outputDir, 'Session', 'FL', 'Original.flp')), basic());
  await assert.rejects(verifyZip(receipt.archive, new Map()), /Unexpected/);
  await assert.rejects(packageSession({ outputDir, manifest }), /EEXIST/);
  await writeFile(join(o.dir, 'stem.wav'), wave(0));
  await assert.rejects(
    packageSession({ manifest, outputDir: join(o.dir, 'bad'), acceptReview: true }),
    /not cleared/
  );
});
test('native batch requires a fresh verified file, retries in isolation and restores on exception', async (t) => {
  const { dir, projectPath } = await fixture(t);
  const outputDir = join(dir, 'batch');
  const original = await fileHash(projectPath);
  const preferences = { version: 25, processes: [], values: { mode: 'original' } };
  let restored = false,
    count = 0;
  const host = {
    async snapshot() {
      return preferences;
    },
    async restore(p) {
      assert.deepEqual(p, preferences);
      restored = true;
    },
    async render(path, timeout, notify) {
      assert.notEqual(path, projectPath);
      await notify(1);
      count++;
      if (count === 2) await writeFile(path.replace(/\.flp$/, '.wav'), wave());
      if (count === 3) throw Error('timeout');
      return 0;
    },
  };
  const job = { projectPath, mode: 'mix', sampleRate: 8000, projectHash: original };
  const status = await runBatch({ outputDir, jobs: [job], retries: 1 }, host);
  assert.equal(status.state, 'complete');
  assert.equal(count, 2);
  assert.ok(restored);
  assert.match(status.attempts[0].detail, /without the expected WAV/);
  assert.equal((await batchStatus(outputDir)).attempts[1].sha256, hash(wave()));
  restored = false;
  const failure = await runBatch({ outputDir: join(dir, 'again'), jobs: [job] }, host);
  assert.equal(failure.state, 'failed');
  assert.ok(restored);
  preferences.processes.push(1);
  await assert.rejects(runBatch({ outputDir: join(dir, 'busy'), jobs: [job] }, host), /already open/);
  assert.equal(count, 3);
  assert.equal(await fileHash(projectPath), original);
});

test('temporary float setting is verified and restored on success or a stalled host', async (t) => {
  const { dir, projectPath } = await fixture(t);
  const state = { values: { WFBox: '1' }, version: 25, processes: [] };
  let setting = '1',
    stall = false;
  const host = {
    snapshot: async () => state,
    restore: async (old) => {
      setting = old.values.WFBox;
    },
    configureFloat: async () => {
      setting = '2';
    },
    render: async (path) => {
      assert.equal(setting, '2');
      if (stall) throw Error('timeout');
      await writeFile(path.replace(/\.flp$/, '.wav'), wave(1.2, 4000, 32, true));
      return 0;
    },
  };
  const jobs = [{ projectPath, mode: 'preMaster', float32: true }];
  assert.equal((await runBatch({ outputDir: join(dir, 'float'), jobs }, host)).state, 'review');
  assert.equal(setting, '1');
  stall = true;
  assert.equal((await runBatch({ outputDir: join(dir, 'stall'), jobs }, host)).state, 'failed');
  assert.equal(setting, '1');
});
