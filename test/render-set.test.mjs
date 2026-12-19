import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { verifyRenderSet } from '../dist/audio/verify.js';
import { fixture, wave } from './fixtures.mjs';

test('distinguishes silence, quiet parts, mute, rails, pending data, offsets and one-frame truncation', async (t) => {
  const o = await fixture(t);
  const waves = {
    silent: wave(0),
    quiet: wave(0.00002, 4000, 24),
    muted: wave(0),
    float: wave(10 ** (1.53 / 20), 4000, 32, true),
    clipped: wave((i) => (i < 96 ? -1 : 0)),
    pending: wave().subarray(0, -2),
    short: wave(0.2, 3999),
    invalid: wave(NaN, 4000, 32, true),
    late: wave((i) => (i < 500 ? 0 : 0.1)),
    other: wave(),
  };
  for (const [name, b] of Object.entries(waves)) await writeFile(join(o.dir, name + '.wav'), b);
  const expected = [
    'silent',
    'quiet',
    'float',
    'clipped',
    'pending',
    'short',
    'missing',
    'invalid',
    'late',
  ].map((name) => ({
    role: 'audible',
    file: name + '.wav',
    ...(name === 'late' ? { firstFrame: 0 } : name === 'silent' ? { channelId: 3 } : {}),
  }));
  expected.push({ file: 'muted.wav', channelId: 4, role: 'key' });
  const r = await verifyRenderSet({ ...o, expected, pass: 'selection' });
  assert.equal(r.status, 'fail');
  assert.deepEqual(r.missing, ['missing.wav']);
  assert.deepEqual(r.unexpected, ['other.wav']);
  const codes = (name) => r.issues.filter((e) => e.file === name + '.wav').map((e) => e.code);
  for (const [k, v] of Object.entries({
    quiet: 'quiet',
    silent: 'silent',
    clipped: 'integer-rail',
    float: 'float-over',
    pending: 'pending',
    short: 'truncated',
    invalid: 'invalid-samples',
    late: 'offset',
  }))
    assert.ok(codes(k).includes(v), k);
  assert.deepEqual(codes('muted'), []);
  assert.equal(r.files[2].metrics.peakDb, 1.53);
  assert.equal(r.files[3].metrics.rails, 96);
  assert.equal(r.disabledEffects[0].reason, 'saved bypass');
  for (const [index, status] of [
    [1, 'review'],
    [2, 'review'],
    [4, 'pending'],
  ])
    assert.equal(
      (await verifyRenderSet({ ...o, expected: [expected[index]], pass: 'selection' })).status,
      status
    );
});
test('independent pre-master null rejects doubled members and mastered references', async (t) => {
  const o = await fixture(t);
  for (const [k, v] of [
    ['bus', 0.25],
    ['member', 0.125],
    ['pre', 0.25],
  ])
    await writeFile(join(o.dir, k + '.wav'), wave(v));
  const expected = [
    { file: 'bus.wav', role: 'bus' },
    { file: 'member.wav', role: 'audible' },
    { file: 'pre.wav', role: 'nativePreMaster' },
  ];
  const options = {
    ...o,
    pass: 'selection',
    expected,
    nullTest: { reference: 'pre.wav', sum: ['bus.wav'], samePassAndGain: true },
  };
  const r = await verifyRenderSet(options);
  assert.equal(r.status, 'pass');
  assert.equal(r.comparison.peak, 0);
  assert.equal(r.comparison.independent, true);
  options.nullTest.sum.push('member.wav');
  assert.equal((await verifyRenderSet(options)).status, 'fail');
  expected[2].role = 'mastered';
  await assert.rejects(verifyRenderSet(options), /Null test/);
  await assert.rejects(verifyRenderSet({ ...options, projectHash: '0'.repeat(64) }), /hash/);
  await assert.rejects(verifyRenderSet({ ...options, expected: [expected[0], expected[0]] }), /Duplicate/);
  await assert.rejects(
    verifyRenderSet({ ...options, expected: [{ file: '../outside.wav', role: 'audible' }] }),
    /relative/
  );
});
test('complete passes require played channels and master destinations', async (t) => {
  const o = await fixture(t);
  await writeFile(join(o.dir, 'part.wav'), wave());
  const options = { ...o, pass: 'individual', expected: [{ file: 'part.wav', channelId: 4, role: 'key' }] };
  assert.ok((await verifyRenderSet(options)).issues.some((i) => i.code === 'unassigned'));
  options.pass = 'wet';
  assert.ok((await verifyRenderSet(options)).issues.some((i) => i.code === 'missing-route'));
});

test('replay manifest detects swapped audio and a project saved after verification', async (t) => {
  const { projectPath, renderDir } = await fixture(t);
  const { appendFile } = await import('node:fs/promises');
  const path = join(renderDir, 'stem.wav');
  await writeFile(path, wave());
  const verified = await verifyRenderSet({
    projectPath,
    renderDir,
    pass: 'selection',
    expected: [{ file: 'stem.wav', role: 'audible' }],
  });
  assert.equal(verified.manifest.projectHash, verified.projectHash);
  await writeFile(path, wave(0.25));
  const stale = await verifyRenderSet(verified.manifest);
  assert.equal(stale.status, 'fail');
  assert.equal(stale.manifest, undefined);
  assert.ok(stale.issues.some((i) => i.code === 'digest'));
  await appendFile(projectPath, Buffer.alloc(1));
  await assert.rejects(verifyRenderSet(verified.manifest), /Project hash changed/);
});
