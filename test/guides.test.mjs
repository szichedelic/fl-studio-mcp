import { runInNewContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { channel, project, event, dword, word, byte, textEvent, fixture, clip } from './fixtures.mjs';
import { offline } from './offline.mjs';
import { hash, fileHash } from '../dist/project/files.js';
import { truePeak, presence, pitches, synth, writeStereo, decodePreview } from '../dist/audio/guide-audio.js';
import { assembleGuide, readMelody } from '../dist/project/guide-score.js';
import { exportArrangement } from '../dist/project/midi-export.js';

const marker = (t, n, d) => [
  event(148, dword(0x08000000 + t)),
  byte(33, n),
  byte(34, d),
  textEvent(205, 'Section'),
];
const end = 480 + 8 * 384,
  finish = end + 288;
const score = project(
  ...channel(1),
  event(99, word(0)),
  ...marker(0, 5, 4),
  ...marker(480, 4, 4),
  ...marker(end, 6, 8),
  event(233, clip(0, 0, finish))
);
const sections = [
  { name: 'Intro', startTick: 0, endTick: 480, rest: true },
  { name: 'Refrain', startTick: 480, endTick: end, expectedFirstTick: 528, expectedCount: 8 },
  { name: 'Coda', startTick: end, endTick: finish, rest: true },
];
const notes = Array.from({ length: 8 }, (_, i) => ({
  startTick: 528 + i * 384,
  endTick: 720 + i * 384,
  key: 69 + i,
  velocity: 110,
}));
const draft = { notes, sections };
let ffmpeg = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true });
} catch {
  ffmpeg = false;
}
test('07 MCP guide, section provenance, blind matched loop and archive, restored phrase with a tail', async (t) => {
  const { projectPath, dir } = await fixture(t, score),
    call = await offline(t);
  const path = join(dir, 'band.wav'),
    rate = 32000,
    frames = rate * 21;
  await writeStereo(
    path,
    Float32Array.from(
      { length: frames * 2 },
      (_, j) => 0.08 * Math.sin((2 * Math.PI * 220 * Math.floor(j / 2)) / rate)
    ),
    rate
  );
  const other = structuredClone(draft);
  other.notes[0].key += 2;
  other.notes[0].endTick += 48;
  const guide = {
    projectHash: hash(score),
    backing: { path, frames, sampleRate: rate, sha256: await fileHash(path) },
    drafts: [draft, other],
    loop: { startBar: 2, endBar: 10 },
    mp3: ffmpeg,
    archive: true,
    order: 'BA',
  };
  const outputDir = join(dir, 'guides'),
    o = { projectPath, outputDir, guide };
  const r = await call('export_arrangement', o, 'guide');
  assert.equal(r.status, 'pass');
  assert.equal(r.comparison.differences.length, 1);
  assert.equal(r.zip.sha256, await fileHash(r.zip.archive));
  assert.equal(r.startFrame, 80000);
  assert.equal(r.previews[0].excerpt.wav.frames, 16 * rate);
  assert.equal(r.previews[0].preview.wav.frames, frames);
  assert.ok(r.previews[0].preview.wav.minimum > 0.99);
  if (ffmpeg) assert.ok(r.previews[0].preview.mp3.minimum > 0.9);
  const base = join(outputDir, 'Guides');
  assert.match(await readFile(join(base, 'Listen.html'), 'utf8'), /A plays draft 2, B plays draft 1/);
  const html = await readFile(join(base, 'Listen.html'), 'utf8');
  const result = {},
    audio = { currentTime: 1.2, play() {} };
  const sandbox = { document: { querySelector: () => audio, getElementById: () => result } };
  runInNewContext(html.split('<script>')[1].split('</script>')[0], sandbox);
  sandbox.swap(1);
  assert.equal(audio.src, 'Draft-1-loop.wav');
  assert.equal(audio.currentTime, 1.2);
  for (const v of ['A', 'B', 'Tie']) {
    sandbox.vote(v);
    assert.ok(result.textContent.startsWith(v + ' selected'));
  }
  sandbox.vote('');
  assert.equal(result.textContent, '');
  const mid = join(base, 'Draft-1.mid');
  assert.deepEqual(readMelody(await readFile(mid), 96), notes);
  const isolated = (await decodePreview(join(base, 'Draft-1.wav'), frames, rate)).data;
  assert.equal(
    isolated.findIndex((v) => v !== 0),
    2 * 88001
  );
  const copy = structuredClone(sections);
  copy[1].source = { path: mid, sha256: await fileHash(mid), startTick: 480 };
  copy[1].expectedKeys = notes.map((n) => n.key);
  copy[1].lyrics = [{ tick: 528, text: 'New' }];
  const assembled = await assembleGuide({ sections: copy }, 96, finish);
  assert.deepEqual(assembled.issues, []);
  assert.deepEqual(assembled.notes[0], { ...notes[0], lyric: 'New' });
  const restored = await exportArrangement({
    ...o,
    outputDir: join(dir, 'restored'),
    guide: { ...guide, drafts: [{ sections: copy }, draft], order: 'AB', mp3: false, archive: false },
  });
  assert.match(
    await readFile(join(restored.outputDir, 'Guides', 'Listen.html'), 'utf8'),
    /A plays draft 1, B plays draft 2/
  );
  copy[1].source.path = join(base, 'Draft-2.mid');
  await assert.rejects(assembleGuide({ sections: copy }, 96, finish), /hash/);
  copy[1].source.sha256 = await fileHash(copy[1].source.path);
  assert.match((await assembleGuide({ sections: copy }, 96, finish)).issues.join(), /pitch sequence/);
  await assert.rejects(exportArrangement(o), /EEXIST/);
  const missing = join(dir, 'missing');
  const plan = await exportArrangement({
    ...o,
    outputDir: missing,
    guide: { ...guide, planOnly: true, drafts: [{ sections }] },
  });
  assert.equal(plan.status, 'blocked');
  await assert.rejects(stat(missing), /ENOENT/);
  assert.equal(await fileHash(path), guide.backing.sha256);
});
test('07 rejects gaps, duplicate notes, shifts, octave errors, missing audio and intersample overs', async () => {
  for (const list of [
    notes.slice(0, 4),
    [notes[0], ...notes],
    notes.map((n) => ({ ...n, startTick: n.startTick + 96, endTick: n.endTick + 96 })),
  ]) {
    assert.ok((await assembleGuide({ notes: list, sections }, 96, finish)).issues.length);
  }
  const tones = [{ ...notes[0], from: 0, to: 8000 }];
  const x = synth(tones, 8000, 8000);
  assert.throws(() => pitches([{ ...tones[0], key: 81 }], x, 8000), /pitch/);
  const silence = new Float32Array(x.length);
  assert.throws(() => presence(silence, silence, x, 1, tones), /Missing/);
  const hot = Float32Array.from(
    { length: 400 },
    (_, i) => 1.15 * Math.sin(Math.PI * 0.5 * Math.floor(i / 2) + Math.PI / 4)
  );
  assert.ok(hot.every((v) => Math.abs(v) < 1));
  assert.ok(truePeak(hot) > 1.1);
});

test('07 pinned MIDI and backing with explicit tempo and mixed meters work without an FLP', async (t) => {
  const { dir } = await fixture(t, score),
    call = await offline(t);
  const path = join(dir, 'bed.wav'),
    sampleRate = 8000,
    frames = 21 * sampleRate;
  await writeStereo(
    path,
    Float32Array.from({ length: 2 * frames }, (_, j) => 0.08 * Math.sin(0.2 * Math.floor(j / 2))),
    sampleRate
  );
  const grid = {
    ppq: 96,
    endTick: finish,
    meters: [
      { tick: 0, numerator: 5, denominator: 4 },
      { tick: 480, numerator: 4, denominator: 4 },
      { tick: end, numerator: 6, denominator: 8 },
    ],
  };
  const backing = { path, sha256: await fileHash(path), sampleRate, frames };
  const o = {
    outputDir: join(dir, 'grid'),
    tempoMap: [{ tick: 0, bpm: 120 }],
    guide: { backing, grid, drafts: [draft], loop: { startBar: 2, endBar: 10 } },
  };
  const r = await call('export_arrangement', o, 'guide');
  assert.equal(r.meters.length, 3);
  assert.equal(r.startFrame, 20000);
  const midi = join(o.outputDir, 'Guides', 'Draft-1.mid');
  const mapped = structuredClone(sections);
  mapped[1].source = { path: midi, sha256: await fileHash(midi), startTick: 480 };
  const plan = await call(
    'export_arrangement',
    { ...o, guide: { ...o.guide, drafts: [{ sections: mapped }], planOnly: true } },
    'guide'
  );
  assert.deepEqual(plan.plans[0].notes, notes);
  await assert.rejects(call('export_arrangement', { ...o, tempoMap: undefined }, 'guide'), /tempoMap/);
});
