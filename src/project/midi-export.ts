import type { Guide } from './guide-score.js';
import { join } from 'node:path';
import { open, readFile } from 'node:fs/promises';
import { parseMidi, writeMidi, type MidiEvent } from 'midi-file';
import { placedNotes, timeline, type Placement, type Tempo } from './arrangement.js';
import { readSavedProject, type SavedProject } from './saved-project.js';
import { freshDirectory, save, json, safeName } from './files.js';

type Signature = { tick: number; numerator: number; denominator: number };
type Pulse = { frame: number; accent: number };
export function sectionMap(project: SavedProject, sampleRate: number, tempoMap?: Tempo[]) {
  const clock = timeline(project, tempoMap);
  return meterMap(project, clock, project.arrangement!.markers, sampleRate);
}
export function meterMap(
  project: Pick<SavedProject, 'ppq' | 'numerator' | 'denominator'>,
  clock: ReturnType<typeof timeline>,
  events: NonNullable<SavedProject['arrangement']>['markers'],
  sampleRate: number
) {
  const { endTick, seconds } = clock;
  const markers = [...events].sort((a, b) => a.tick - b.tick);
  const signatures: Signature[] = [
    { tick: 0, numerator: project.numerator || 4, denominator: project.denominator || 4 },
  ];
  for (const m of markers) {
    const last = signatures.at(-1)!;
    if (
      !m.numerator ||
      !m.denominator ||
      (m.numerator === last.numerator && m.denominator === last.denominator)
    )
      continue;
    if (m.tick === last.tick) signatures.pop();
    signatures.push({ tick: m.tick, numerator: m.numerator, denominator: m.denominator });
  }
  const limit = Math.max(endTick, markers.at(-1)?.tick ?? 0);
  const bars: Array<Signature & { bar: number }> = [];
  const pulses: Pulse[] = [];
  let index = 0;
  for (let tick = 0; tick <= limit;) {
    if (signatures[index + 1]?.tick === tick) index++;
    const { numerator, denominator } = signatures[index];
    if (!numerator || !denominator || denominator & (denominator - 1)) throw Error('Invalid meter.');
    const step = (4 * project.ppq) / denominator;
    const next = Math.min(tick + step * numerator, signatures[index + 1]?.tick ?? Infinity);
    if (bars.length >= 500000 || pulses.length > 2000000) throw Error('Arrangement too long.');
    bars.push({ tick, bar: bars.length + 1, numerator, denominator });
    for (let k = 0; k < numerator; k++) {
      const beat = tick + k * step;
      if (beat >= endTick || beat >= next) break;
      const accent = k === 0 ? 2 : denominator === 8 && numerator % 3 === 0 && k % 3 === 0 ? 1 : 0;
      pulses.push({ frame: Math.round(seconds(beat) * sampleRate), accent });
    }
    tick = next;
  }
  let b = 0;
  const sections = markers.map(({ tick, name }) => {
    while (bars[b + 1]?.tick <= tick) b++;
    const { bar, numerator, denominator } = bars[b];
    return {
      name,
      tick,
      bar,
      beat: 1 + ((tick - bars[b].tick) * denominator) / (4 * project.ppq),
      numerator,
      denominator,
      seconds: seconds(tick),
      frame: Math.round(seconds(tick) * sampleRate),
    };
  });
  return { clock, limit, signatures, bars, pulses, sections };
}

async function writeClick(path: string, pulses: Pulse[], frames: number, rate: number) {
  if (frames * 6 + 36 > 0xffffffff || frames < 1) throw Error('Click exceeds RIFF limits or has no frames.');
  const h = Buffer.alloc(44);
  h.write('RIFF');
  h.writeUInt32LE(36 + frames * 6, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 6, 28);
  h.writeUInt16LE(6, 32);
  h.writeUInt16LE(24, 34);
  h.write('data', 36);
  h.writeUInt32LE(frames * 6, 40);
  const file = await open(path, 'wx+');
  try {
    await file.writeFile(h);
    const size = 32768;
    let i = 0;
    for (let start = 0; start < frames; start += size) {
      const n = Math.min(size, frames - start),
        buf = Buffer.alloc(6 * n);
      while (i < pulses.length && pulses[i].frame < start + n) {
        const { frame, accent } = pulses[i];
        const end = Math.min(frame + Math.round(rate / 30), pulses[i + 1]?.frame ?? frames, frames);
        for (let s = Math.max(start, frame); s < Math.min(start + n, end); s++) {
          const t = (s - frame) / rate;
          const value = Math.round(
            8388607 *
              [0.065, 0.095, 0.14][accent] *
              Math.cos(2 * Math.PI * [850, 1120, 1450][accent] * t) *
              Math.exp(-180 * t)
          );
          buf.writeIntLE(value, (s - start) * 6, 3);
          buf.writeIntLE(value, (s - start) * 6 + 3, 3);
        }
        if (end > start + n) break;
        i++;
      }
      await file.writeFile(buf);
    }
    if ((await file.stat()).size !== frames * 6 + 44) throw Error('Click length mismatch.');
    const probe = Buffer.alloc(6);
    for (const p of pulses) {
      if (
        (await file.read(probe, 0, 6, 44 + p.frame * 6)).bytesRead !== 6 ||
        probe.readIntLE(0, 3) !== Math.round(8388607 * [0.065, 0.095, 0.14][p.accent])
      )
        throw Error('Click pulse readback failed.');
    }
  } finally {
    await file.close();
  }
}

const midiText = (s: string) => Buffer.from(s).toString('latin1');
export function track(name: string, events: MidiEvent[], end: number) {
  const out: MidiEvent[] = [{ type: 'trackName', text: midiText(name), deltaTime: 0 }];
  let tick = 0;
  // While assembling, deltaTime holds the absolute tick. Releases precede retriggers.
  for (const e of [...events].sort(
    (a, b) => a.deltaTime - b.deltaTime || Number(b.type === 'noteOff') - Number(a.type === 'noteOff')
  )) {
    out.push({ ...e, deltaTime: e.deltaTime - tick });
    tick = e.deltaTime;
  }
  out.push({ type: 'endOfTrack', deltaTime: Math.max(0, end - tick) });
  if (out.some((e) => e.deltaTime > 0x0fffffff)) throw Error('MIDI delta outside SMF range.');
  return out;
}
export async function smf(path: string, tracks: MidiEvent[][], ppq: number) {
  if (ppq > 32767 || tracks.length > 65535) throw Error('SMF track or PPQ limit exceeded.');
  const format = tracks.length > 1 ? 1 : 0;
  const bytes = Buffer.from(
    writeMidi(
      { header: { format, numTracks: tracks.length, ticksPerBeat: ppq }, tracks },
      { useByte9ForNoteOff: false }
    )
  );
  await save(path, bytes);
  const check = parseMidi(await readFile(path));
  if (
    check.header.format !== format ||
    check.header.ticksPerBeat !== ppq ||
    check.tracks.length !== tracks.length ||
    tracks.some(
      (t, i) =>
        t.length !== check.tracks[i].length ||
        t.some((evt, j) => Object.entries(evt).some(([k, v]) => Reflect.get(check.tracks[i][j], k) !== v))
    )
  )
    throw Error('MIDI event readback mismatch.');
}
export interface ArrangementOptions {
  guide?: Guide;
  outputDir: string;
  sampleRate?: number;
  frames?: number;
  tempoMap?: Tempo[];
  includeMuted?: boolean;
}
export async function writeArrangement(project: SavedProject, options: ArrangementOptions) {
  const { outputDir, sampleRate = 48000, includeMuted = false } = options;
  const { clock, limit, signatures, pulses, sections, bars } = sectionMap(
    project,
    sampleRate,
    options.tempoMap
  );

  const frames = options.frames ?? Math.ceil(clock.seconds(clock.endTick) * sampleRate);
  if (frames < Math.floor(clock.seconds(clock.endTick) * sampleRate))
    throw Error('Click would truncate the arrangement.');
  const conductor = conductorEvents({ clock, signatures, sections });
  const tracks = [track('Tempo, meter and sections', conductor, limit)];
  const parts = new Map<number, Placement[]>();
  let notes = 0,
    muted = 0,
    overlaps = 0;
  for (const n of placedNotes(project)) {
    if (!n.enabled && !includeMuted) {
      muted++;
      continue;
    }
    if (n.key > 127 || n.velocity > 127 || !n.velocity || !n.durationTicks)
      throw Error('Unrepresentable MIDI note at tick ' + n.tick + ' on channel ' + n.channel);
    if (!parts.has(n.channel)) parts.set(n.channel, []);
    parts.get(n.channel)!.push(n);
    notes++;
  }
  await freshDirectory(outputDir);
  await smf(join(outputDir, 'Conductor.mid'), tracks, project.ppq);
  const partMap = [];
  for (const id of [...parts.keys()].sort((a, b) => a - b)) {
    const part = parts.get(id)!,
      c = project.channels.get(id);
    const name = String(id).padStart(3, '0') + ' - ' + (c?.name ?? c?.fallbackName ?? 'Channel');
    const events: MidiEvent[] = [];
    const busy = new Map<number, number[]>();
    for (const n of part.sort((a, b) => a.tick - b.tick)) {
      const ends = busy.get(n.key) ?? [];
      let channel = 0;
      while (ends[channel] > n.tick) channel++;
      if (channel > 15) throw Error('More than 16 overlapping voices on one MIDI note.');
      if (channel) overlaps++;
      ends[channel] = n.tick + n.durationTicks;
      busy.set(n.key, ends);
      events.push(
        { type: 'noteOn', deltaTime: n.tick, noteNumber: n.key, velocity: n.velocity, channel },
        { type: 'noteOff', deltaTime: ends[channel], noteNumber: n.key, velocity: 0, channel }
      );
    }
    tracks.push(track(name, events, limit));
    const file = 'Parts/' + safeName(name) + '.mid';
    await smf(join(outputDir, file), [track(name, [...conductor, ...events], limit)], project.ppq);
    partMap.push({ channelId: id, insertId: c?.insert, name, file, notes: part.length });
  }
  await smf(join(outputDir, 'Arrangement.mid'), tracks, project.ppq);
  await writeClick(join(outputDir, 'Click.wav'), pulses, frames, sampleRate);
  const report = {
    ppq: project.ppq,
    sampleRate,
    frames,
    notes,
    parts: parts.size,
    overlaps,
    excludedMuted: muted,
    clicks: pulses.length,
    endTick: clock.endTick,
    tempo: clock.changes,
    signatures,
    sections,
    warnings: clock.warnings,
    partMap,
  };
  await save(join(outputDir, 'Sections.json'), json({ ...report, bars }));
  await save(
    join(outputDir, 'Sections.csv'),
    'Bar,Beat,Meter,Tick,Seconds,Frame,Section\r\n' +
      sections
        .map((s) =>
          [
            s.bar,
            s.beat,
            s.numerator + '/' + s.denominator,
            s.tick,
            s.seconds,
            s.frame,
            '"' + s.name.replace(/^[=+@-]/, "'$&").replaceAll('"', '""') + '"',
          ].join(',')
        )
        .join('\r\n')
  );
  return { outputDir, ...report };
}
export async function exportArrangement(options: ArrangementOptions & { projectPath?: string }) {
  const p = options.projectPath ? await readSavedProject(options.projectPath) : undefined;
  if (!options.guide) {
    if (!p) throw Error('A saved projectPath is required for an arrangement.');
    return writeArrangement(p, options);
  }
  const { exportGuides } = await import('./guides.js');
  return exportGuides(p, options.guide, options);
}
export function conductorEvents({
  clock,
  signatures,
  sections,
}: Pick<ReturnType<typeof sectionMap>, 'clock' | 'signatures' | 'sections'>) {
  const conductor: MidiEvent[] = [
    ...clock.changes.map((t) => ({
      type: 'setTempo' as const,
      deltaTime: t.tick,
      microsecondsPerBeat: Math.round(60e6 / t.bpm),
    })),
    ...signatures.map((s) => ({
      type: 'timeSignature' as const,
      deltaTime: s.tick,
      numerator: s.numerator,
      denominator: s.denominator,
      metronome: s.denominator === 8 && s.numerator % 3 === 0 ? 36 : 24,
      thirtyseconds: 8,
    })),
    ...sections
      .filter((s) => s.name)
      .map((s) => ({ type: 'marker' as const, text: midiText(s.name), deltaTime: s.tick })),
  ];
  return conductor;
}
