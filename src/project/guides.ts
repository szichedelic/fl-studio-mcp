import { randomInt } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { readFile } from 'node:fs/promises';
import type { MidiEvent } from 'midi-file';
import { archive } from './archive.js';
import { fileHash, freshDirectory, json, save } from './files.js';
import { pin } from './conflicts.js';
import { assembleGuide, readMelody, type Guide } from './guide-score.js';
import { tempoClock } from './arrangement.js';
import { meterMap, sectionMap, track, smf, conductorEvents, type ArrangementOptions } from './midi-export.js';
import type { SavedProject } from './saved-project.js';
import { scanWave, samplesIn } from '../audio/wave.js';
import { loudness } from '../audio/dynamics.js';
import {
  decodePreview,
  writeStereo,
  presence,
  encodeMp3,
  truePeak,
  pitches,
  synth,
  type Tone,
} from '../audio/guide-audio.js';

function player(files: string[], order: string) {
  return `<!doctype html><meta charset="utf-8"><title>Melody comparison</title>
 <style>body{max-width:42rem;margin:10vh auto;font:18px system-ui;background:#15272b;color:#f5efde}button{padding:.7rem;margin:.3rem;background:#95decf;border:0;border-radius:.35rem}audio{width:100%}</style>
 <h1>Which phrase stays with you?</h1><audio controls loop src="${files[0]}"></audio><p>
 <button onclick="swap(0)">Play A</button><button onclick="swap(1)">Play B</button></p>
 <p>Choose a take to reveal the order.</p><button onclick="vote('A')">A</button><button onclick="vote('B')">B</button>
 <button onclick="vote('Tie')">Tie</button><button onclick="vote('')">Reset</button><p id="result"></p>
 <script>const audio=document.querySelector('audio'),files=${JSON.stringify(files)};
 function swap(i){const t=audio.currentTime;audio.src=files[i];audio.currentTime=t;audio.play()}
 function vote(v){document.getElementById('result').textContent=v?v+' selected. A plays draft ${order[0] === 'A' ? 1 : 2}, B plays draft ${order[1] === 'A' ? 1 : 2}.':''}</script>`;
}
function difference(a: Tone[], b: Tone[]) {
  const differences = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i],
      y = b[i];
    if (x?.key !== y?.key || x?.startTick !== y?.startTick || x?.endTick !== y?.endTick)
      differences.push({ index: i, first: x, second: y });
  }
  return { differences, changedCount: a.length !== b.length };
}
function guideMap(project: SavedProject | undefined, o: Guide, options: ArrangementOptions) {
  if (project) {
    if (o.grid) throw Error('Use either a saved project or a supplied grid.');
    pin(project, o.projectHash);
    return sectionMap(project, o.backing.sampleRate, options.tempoMap);
  }
  const g = o.grid;
  if (!g || o.projectHash || !options.tempoMap)
    throw Error('Guide without FLP requires a grid and tempoMap.');
  if (
    g.meters.some((m, i) => (i ? m.tick <= g.meters[i - 1].tick || m.tick >= g.endTick : m.tick !== 0)) ||
    options.tempoMap.some((t) => t.tick >= g.endTick)
  )
    throw Error('Supply an increasing meter and tempo map within the score from tick zero.');
  const clock = { ...tempoClock(g.ppq, options.tempoMap), endTick: g.endTick, warnings: [] };
  return meterMap(
    g,
    clock,
    g.meters.map((m) => ({ ...m, name: m.name ?? '' })),
    o.backing.sampleRate
  );
}

export async function exportGuides(project: SavedProject | undefined, o: Guide, options: ArrangementOptions) {
  const map = guideMap(project, o, options);
  const ppq = project?.ppq ?? o.grid!.ppq;
  const { outputDir } = options,
    { sampleRate: rate, frames, path } = o.backing;
  if (
    !isAbsolute(path) ||
    (options.frames !== undefined && options.frames !== frames) ||
    (options.sampleRate !== undefined && options.sampleRate !== rate)
  )
    throw Error('Choose an absolute backing path and matching format.');
  const scan = await scanWave(path),
    m = scan.metrics;
  if (
    m.sha256 !== o.backing.sha256 ||
    m.frames !== frames ||
    m.channels !== 2 ||
    m.sampleRate !== rate ||
    m.invalid ||
    m.rails ||
    !m.peak
  )
    throw Error('Backing hash, format, signal or alignment failed.');
  const clock = map.clock,
    at = (t: number) => Math.round(clock.seconds(t) * rate);
  if (clock.warnings.length || at(clock.endTick) > frames)
    throw Error('Unresolved clock or truncated backing.');
  const loop = o.loop ? map.bars[o.loop.startBar - 1] : undefined,
    last = o.loop ? map.bars[o.loop.endBar - 1] : undefined;
  if (o.loop && (!loop || !last || loop.tick >= last.tick || last.tick > clock.endTick))
    throw Error('Invalid guide loop bars.');
  const start = loop ? at(loop.tick) : 0,
    end = last ? at(last.tick) : frames;
  const plans = await Promise.all(o.drafts.map((d) => assembleGuide(d, ppq, clock.endTick)));
  const issues = plans.flatMap((p) => p.issues);
  if (o.planOnly) return { status: issues.length ? 'blocked' : 'planned', issues, plans };
  if (issues.length) throw Error('Guide coverage failed. ' + issues.join(', '));
  const scores = plans.map((p) => p.notes.map((n) => ({ ...n, from: at(n.startTick), to: at(n.endTick) })));
  const comparison = scores.length === 2 ? difference(scores[0], scores[1]) : undefined;
  const order = o.order ?? (randomInt(2) ? 'AB' : 'BA');
  const band = await samplesIn(scan, 0, frames);
  await freshDirectory(outputDir);
  const dir = join(outputDir, 'Guides');
  await freshDirectory(dir);
  const results = [],
    warnings: string[] = [];
  if (comparison?.changedCount) warnings.push('Draft syllable counts differ.');
  const mixes = [];
  for (const [i, notes] of scores.entries()) {
    const label = 'Draft-' + (i + 1),
      file = join(dir, label + '.mid');
    const midi: MidiEvent[] = conductorEvents(map);
    for (const n of notes) {
      if (n.lyric)
        midi.push({ type: 'lyrics', text: Buffer.from(n.lyric).toString('latin1'), deltaTime: n.startTick });
      midi.push(
        { type: 'noteOn', channel: 0, noteNumber: n.key, velocity: n.velocity, deltaTime: n.startTick },
        { type: 'noteOff', channel: 0, noteNumber: n.key, velocity: 0, deltaTime: n.endTick }
      );
    }
    await smf(file, [track('Guide', midi, clock.endTick)], ppq);
    const decoded = readMelody(await readFile(file), ppq);
    if (
      decoded.length !== notes.length ||
      decoded.some(
        (n, j) =>
          n.key !== notes[j].key ||
          n.startTick !== notes[j].startTick ||
          n.endTick !== notes[j].endTick ||
          n.velocity !== notes[j].velocity
      )
    )
      throw Error('Guide MIDI readback mismatch.');
    const audio = synth(notes, frames, rate),
      wav = join(dir, label + '.wav');
    await writeStereo(wav, audio, rate);
    const read = await decodePreview(wav, frames, rate);
    const measured = pitches(notes, read.data, rate);
    if (measured.some((m) => m.status !== 'pass'))
      warnings.push(label + ' has notes too short for stable pitch checks.');
    if (read.data.some((x, j) => Math.abs(x - audio[j]) > 2e-7))
      throw Error('Guide audio timing or level mismatch.');
    const mixed = band.map((v, j) => v + audio[j]);
    const region = mixed.subarray(2 * start, 2 * end);
    const level = loudness(region, rate).integratedLUFS;
    if (level === null) throw Error('Guide excerpt too short or silent for matching.');
    const peak = truePeak(mixed);
    mixes.push({ label, notes, audio, mixed, level, peak });
    results.push({ label, measured, isolated: read.metrics });
  }
  // Keep the exact backing samples. Apply one scalar to the whole mix per draft.
  const target = Math.min(-18, ...mixes.map((m) => m.level + 20 * Math.log10(Math.min(1, 0.72 / m.peak))));
  const previews = [];
  for (const mix of mixes) {
    const gain = 10 ** ((target - mix.level) / 20);
    const render = async (label: string, lo: number, hi: number) => {
      const path = join(dir, label + '.wav');
      await writeStereo(
        path,
        mix.mixed.subarray(2 * lo, 2 * hi).map((v) => v * gain),
        rate
      );
      const check = async (path: string, mp3: boolean) => {
        const { data, metrics } = await decodePreview(path, hi - lo, rate, mp3);
        const checked = presence(data, band, mix.audio, gain, mix.notes, lo);
        return { ...metrics, ...checked };
      };
      const wav = await check(path, false);
      let mp3;
      if (o.mp3) {
        if (![32000, 44100, 48000].includes(rate)) throw Error('MP3 requires 32, 44.1 or 48 kHz.');
        const encoded = join(dir, label + '.mp3');
        await encodeMp3(path, encoded);
        mp3 = await check(encoded, true);
      }
      return { file: label + '.wav', wav, mp3 };
    };
    const preview = await render(mix.label + '-preview', 0, frames);
    const excerpt = o.loop ? await render(mix.label + '-loop', start, end) : preview;
    previews.push({ gain, preview, excerpt });
  }
  if (comparison) {
    for (const format of o.mp3 ? (['wav', 'mp3'] as const) : (['wav'] as const)) {
      const levels = previews.map((p) => p.excerpt[format]?.integratedLUFS);
      if (levels.some((v) => v == null) || Math.abs(levels[0]! - levels[1]!) > 0.2)
        throw Error('Decoded guide loudness differs by more than 0.2 LU.');
    }
    const files = previews.map((p) => p.excerpt.file);
    await save(join(dir, 'Listen.html'), player(order === 'AB' ? files : files.reverse(), order));
  }
  if ((project && (await fileHash(project.path)) !== project.sha256) || (await fileHash(path)) !== m.sha256)
    throw Error('Guide inputs changed during export.');
  for (const draft of o.drafts) {
    for (const src of new Map(
      draft.sections.flatMap((s) => (s.source ? [[s.source.path, s.source] as const] : []))
    ).values()) {
      if ((await fileHash(src.path)) !== src.sha256) throw Error('MIDI source changed during export.');
    }
  }
  const report = {
    status: warnings.length ? 'review' : 'pass',
    warnings,
    projectHash: project?.sha256,
    ppq,
    tempos: clock.changes,
    meters: map.signatures,
    backingHash: m.sha256,
    frames,
    sampleRate: rate,
    startFrame: start,
    endFrame: end,
    plans,
    results,
    previews,
    comparison,
  };
  await save(join(dir, 'Guide.json'), json(report));
  const zip = o.archive ? await archive(dir, join(outputDir, 'Guides.zip')) : undefined;
  return { outputDir, zip, ...report };
}
