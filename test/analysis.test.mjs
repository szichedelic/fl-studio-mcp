import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import {
  project,
  fixture,
  stereo,
  curve,
  clip,
  controlId,
  mixer,
  channel,
  event,
  dword,
  word,
  textEvent,
  byte,
} from './fixtures.mjs';
import { hash } from '../dist/project/files.js';
import { verifyRenderSet } from '../dist/audio/verify.js';
import { offline } from './offline.mjs';

const rate = 48000,
  frames = 240000,
  pi = 2 * Math.PI;
function mix(gain = 0, loss = 0, masked = false, fixed = false) {
  return stereo(frames, (t, c) => {
    const chirp = 0.01 * 10 ** (gain / 20) * Math.sin(pi * (300 * t + 170 * t * t));
    const low = 0.1 * Math.sin(pi * 60 * t) * 10 ** ((t >= 1 && t < 2 ? -loss : 0) / 20);
    const mask = masked ? 0.09 * Math.cos(pi * (300 * t + 170 * t * t)) : 0;
    return (c ? -low : low) + chirp + mask + (fixed ? 0.1 * Math.sin(pi * 420 * t) : 0);
  });
}
function song(late = false, unknown = false) {
  const m = mixer([[], [0], []]);
  let n = 0;
  const idx = m.findIndex((e) => e[0] === 98 && ++n === 2);
  m.splice(idx, 0, textEvent(201, 'Synthetic'));
  return project(
    event(156, dword(144000)),
    ...curve(4, controlId(1, 0x1f01), [
      [0, 1],
      [late ? 1056 : 960, 0],
      [1152, 0],
    ]),
    ...(unknown ? [event(223, Buffer.alloc(12))] : []),
    event(99, word(0)),
    event(233, clip(0, 0, 1152, 4)),
    ...m
  );
}
test('04 stereo trajectory, masked and stationary boosts, brief loss, release, silence and stale WAV', async (t) => {
  const p = song(),
    { projectPath, dir } = await fixture(t, p),
    call = await offline(t);
  const ref = join(dir, 'ref.wav'),
    candidate = join(dir, 'out.wav');
  async function run(x, y, body = p, via = false) {
    await Promise.all([writeFile(ref, x), writeFile(candidate, y), writeFile(projectPath, body)]);
    const o = {
      projectPath,
      projectHash: hash(body),
      pass: 'mix',
      renderDir: dir,
      expected: [{ file: 'out.wav', role: 'mastered', sha256: hash(y) }],
      analysis: {
        reference: { projectPath, projectHash: hash(body), file: 'ref.wav', renderDir: dir, sha256: hash(x) },
        kind: 'full',
        candidateFile: 'out.wav',
        windows: [{ name: 'Return', startBar: 1, endBar: 4 }],
        anchors: [
          { tick: 0, hz: 300 },
          { tick: 1152, hz: 2000 },
        ],
        maxLossDb: 0.5,
        minSweepDb: 6,
        releases: [{ tick: 960, insert: 1, slot: 0, param: 0x1f01, channel: 4, value: 0 }],
      },
    };
    return via ? call('verify_render_set', o, 'analysis') : verifyRenderSet(o);
  }
  const a = mix(),
    b = mix(9);
  const good = await run(a, b, p, true),
    w = good.measurements.windows[0];
  assert.equal(good.status, 'pass', JSON.stringify(good.issues));
  assert.ok(Math.abs(w.sweep.medianDb - 9) < 0.2);
  assert.ok(Math.abs(w.low.deltaDb) < 0.2);
  assert.ok(w.loudness.candidate.median3sLUFS < -10);
  assert.equal(good.measurements.tails.reference.frames, frames);
  await writeFile(ref, b);
  await assert.rejects(verifyRenderSet(good.manifest), /Stale/);
  assert.ok((await run(a, mix(9, 6))).measurements.windows[0].low.worstDb < -5.9);
  assert.equal((await run(a, b, song(true))).measurements.checks[0].status, 'mismatch');
  assert.equal((await run(a, b, song(false, true))).measurements.status, 'unknown');
  assert.equal((await run(mix(0, 0, true), mix(9, 0, true))).status, 'fail');
  assert.equal((await run(a, mix(0, 0, false, true))).status, 'fail');
  assert.equal(
    (
      await run(
        stereo(frames, () => 0),
        b
      )
    ).measurements.status,
    'unknown'
  );
  await assert.rejects(
    run(
      a,
      stereo(frames - 1, () => 0.1)
    ),
    /aligned/
  );
  assert.deepEqual(await readFile(projectPath), p);
});

test('05 pitched sample, filtered ping-pong repeats, missing, late, periodic, changed source', async (t) => {
  let seed = 37,
    prev = 0;
  const sample = Float32Array.from({ length: 4096 }, (_, i) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (prev = 0.84 * prev + 0.32 * (seed / 2 ** 32 - 0.5));
  });
  const ratio = 2 ** (2 / 12),
    tone = (t) => 0.08 * Math.sin(pi * 480 * t);
  const body = project(
    event(156, dword(144000)),
    ...channel(3),
    textEvent(196, 'call.wav'),
    event(99, word(0)),
    event(233, clip(0, 0, 384))
  );
  const { projectPath, dir } = await fixture(t, body),
    call = await offline(t);
  const source = stereo(sample.length, (t, c, i) => sample[i]),
    src = join(dir, 'call.wav'),
    dst = join(dir, 'mix.wav');
  await writeFile(src, source);
  const pitched = (i) => {
    const k = Math.floor(i * ratio);
    return k >= 0 && k + 1 < sample.length ? sample[k] + (sample[k + 1] - sample[k]) * (i * ratio - k) : 0;
  };
  const render = async (delay = 0, via = false, periodic = false) => {
    const data = stereo(68000, (t, c, i) => {
      if (periodic) return tone(t);
      const j = i - 20000 - (c ? 30000 : 15000 + delay);
      return 0.1 * tone(t) + pitched(i - 20000) + 0.2 * (pitched(j) + pitched(j - 1));
    });
    await writeFile(dst, data);
    const o = {
      projectPath,
      projectHash: hash(body),
      renderDir: dir,
      pass: 'mix',
      expected: [
        {
          role: 'mastered',
          file: 'mix.wav',
          sha256: hash(data),
          cues: [
            {
              channelId: 3,
              sourceHash: hash(periodic ? period : source),
              onsetTick: 96,
              playbackRatio: periodic ? 1 : ratio,
              repeatTicks: 72,
              repeats: 2,
              toleranceFrames: 100,
              sides: ['either', 'left', 'right'],
            },
          ],
        },
      ],
    };
    const r = via ? await call('verify_render_set', o, 'expected') : await verifyRenderSet(o);
    return r.cueChecks[0].events;
  };
  const events = await render(0, true);
  assert.deepEqual(
    events.map((e) => e.status),
    ['match', 'match', 'match']
  );
  assert.deepEqual(
    events.slice(1).map((e) => e.side),
    ['left', 'right']
  );
  assert.ok(events.every((e) => Math.abs(e.offsetFrames) <= 1));
  const late = await render(600);
  assert.equal(late[1].status, 'mistimed');
  assert.ok(Math.abs(late[1].offsetFrames - 600) <= 1);
  assert.equal((await render(100000))[1].status, 'missing-or-masked');
  assert.deepEqual(await readFile(src), source);
  const period = stereo(4096, tone);
  await writeFile(src, period);
  await assert.rejects(render(), /hash/);
  assert.equal((await render(0, false, true))[0].status, 'ambiguous');
  assert.deepEqual(await readFile(projectPath), body);
});

test('05 longer matched filter separates a pitched onset under a loud low bed', async (t) => {
  const body = project(
    ...channel(3),
    textEvent(196, 'source.wav'),
    event(99, word(0)),
    event(233, clip(0, 0, 384))
  );
  const { projectPath, dir } = await fixture(t, body);
  const voice = (t) =>
    t < 0 || t >= 0.4 ? 0 : 0.12 * Math.sin(pi * (310 * t + 2100 * t * t)) * (1 - Math.exp(-t * 200));
  const source = stereo(19200, voice);
  const sample = stereo(72000, (t) => voice(t - 0.5) + 0.65 * Math.sin(pi * 57 * t));
  await writeFile(join(dir, 'source.wav'), source);
  await writeFile(join(dir, 'candidate.wav'), sample);
  const r = await verifyRenderSet({
    projectPath,
    projectHash: hash(body),
    renderDir: dir,
    pass: 'mix',
    expected: [
      {
        role: 'mastered',
        file: 'candidate.wav',
        sha256: hash(sample),
        cues: [
          { channelId: 3, sourceHash: hash(source), onsetTick: 96, playbackRatio: 1, toleranceFrames: 20 },
        ],
      },
    ],
  });
  const e = r.cueChecks[0].events[0];
  assert.equal(e.status, 'match', JSON.stringify(e.sides));
  assert.equal(e.sides[0].method, 'weighted');
  assert.ok(Math.abs(e.offsetFrames) < 5);
});
