import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, open, stat, unlink } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { parseSavedProject, readEvents, readSavedBuffer, readSavedProject } from './saved-project.js';
import type { SavedProject } from './saved-project.js';

interface DrumMapping {
  source: number;
  target: number;
  label?: string;
  timingAmount: number;
  velocityAmount: number;
  maxShiftMs: number;
  anchorEveryBeats?: number;
}

interface EditOptions {
  referencePath: string;
  targetPath: string;
  outputPath: string;
  mappings: DrumMapping[];
  laneNames?: Array<{ track: number; name: string }>;
}

type Placement = { shift: number; start: number; end: number; track: number };
type GrooveHit = { subdivision: number; offsetBeats: number; velocity: number };

function placements(project: SavedProject) {
  const byPattern = new Map<number, Placement[]>();
  for (const clip of project.arrangement?.clips ?? []) {
    if (!('pattern' in clip)) continue;
    const group = byPattern.get(clip.pattern) ?? [];
    group.push({ shift: clip.tick - clip.patternOffsetTicks, start: clip.patternOffsetTicks,
      end: clip.patternOffsetTicks + clip.lengthTicks, track: clip.track });
    byPattern.set(clip.pattern, group);
  }
  for (const group of byPattern.values()) group.sort((a, b) => a.shift - b.shift);
  return byPattern;
}

function referenceGrooves(project: SavedProject, ids: Set<number>) {
  const grooves = new Map<number, Array<GrooveHit & { tick: number }>>();
  const clips = placements(project);
  let count = 0;
  for (const [id, windows] of clips) {
    const pattern = project.patterns.get(id);
    if (!pattern) continue;
    for (const note of pattern.notes) {
      if (!ids.has(note.channel)) continue;
      const group = grooves.get(note.channel) ?? [];
      if (pattern.looped) throw new Error('The selected reference drums use a looped pattern. Use explicit pattern placements.');
      for (const window of windows) {
        if (note.tick < window.start || note.tick >= window.end) continue;
        const tick = note.tick + window.shift;
        const beat = tick / project.ppq;
        const step = Math.round(beat * 4);
        group.push({ tick, subdivision: step % 16, offsetBeats: beat - step / 4, velocity: note.velocity });
        if (++count > 2_000_000) throw new Error('Too many reference drum placements.');
      }
      grooves.set(note.channel, group);
    }
  }
  for (const group of grooves.values()) group.sort((a, b) => a.tick - b.tick);
  return grooves;
}

// Match the position in the four-beat phrase first, then the subdivision within a beat.
// Cycle through played hits in order so the same accent can vary between phrases.
function groovePool(hits: GrooveHit[]) {
  return Array.from({ length: 16 }, (_, step) => {
    const exact = hits.filter(hit => hit.subdivision === step);
    if (exact.length) return exact;
    const phase = hits.filter(hit => hit.subdivision % 4 === step % 4);
    return phase.length ? phase : hits;
  });
}

function stringEvent(id: number, value: string) {
  const data = Buffer.from(value + '\0', 'utf16le');
  let length = data.length;
  const prefix = [id];
  while (length >= 128) {
    prefix.push((length % 128) | 128);
    length = Math.floor(length / 128);
  }
  return Buffer.concat([Buffer.from([...prefix, length]), data]);
}

async function prepareMappings(reference: SavedProject, target: SavedProject, mappings: DrumMapping[]) {
  const grooves = referenceGrooves(reference, new Set(mappings.map(row => row.source)));
  const prepared = new Map<number, {
    settings: DrumMapping; path: string; label: string; pools: GrooveHit[][]; cursors: number[]; hits: number;
  }>();
  for (const settings of mappings) {
    const source = reference.channels.get(settings.source);
    const destination = target.channels.get(settings.target);
    const hits = grooves.get(settings.source);
    if (!source?.samplePath || source.type !== 0 || !destination?.samplePath || destination.type !== 0) {
      throw new Error('Both mapped channel IDs must identify native Sampler channels with saved sample paths.');
    }
    if (!hits?.length) throw new Error(`Reference channel ${settings.source} has no placed drum hits.`);
    if (prepared.has(settings.target)) throw new Error(`Duplicate target channel ${settings.target}.`);
    const path = resolve(dirname(reference.path), source.samplePath);
    if (!(await stat(path)).isFile()) throw new Error(`Missing reference sample: ${path}`);
    prepared.set(settings.target, { settings, path, label: settings.label ?? source.name ?? source.fallbackName ?? 'Drum',
      pools: groovePool(hits), cursors: Array(16).fill(0), hits: 0 });
  }
  return prepared;
}

function reshapeNotes(data: Buffer, pattern: number, target: SavedProject,
  windows: Placement[], mapped: Awaited<ReturnType<typeof prepareMappings>>) {
  const result = Buffer.from(data);
  let changed = false;
  for (let i = 0; i < result.length; i += 24) {
    const entry = mapped.get(result.readUInt16LE(i + 6));
    if (!entry) continue;
    const tick = result.readUInt32LE(i);
    // Keep each hit on its original side of every clip trim, including reused slices.
    let appearance: Placement | undefined;
    let min = 0;
    let max = 0xffffffff;
    for (const window of windows) {
      if (tick < window.start) max = Math.min(max, window.start - 1);
      else if (tick >= window.end) min = Math.max(min, window.end);
      else {
        appearance ??= window;
        min = Math.max(min, window.start);
        max = Math.min(max, window.end - 1);
      }
    }
    if (!appearance) continue;
    if (target.patterns.get(pattern)?.looped) throw new Error('Selected target drums use a looped pattern.');
    const { settings, pools, cursors } = entry;
    const absolute = tick + appearance.shift;
    const step = Math.round(absolute * 4 / target.ppq);
    const phase = step % 16;
    const pool = pools[phase];
    const donor = pool[cursors[phase]++ % pool.length];
    const desired = (step / 4 + donor.offsetBeats) * target.ppq;
    const limit = Math.floor(settings.maxShiftMs * target.ppq * target.bpm! / 60000);
    const change = Math.round(Math.max(-limit, Math.min(limit, (desired - absolute) * settings.timingAmount)));
    const anchored = settings.anchorEveryBeats && absolute % (settings.anchorEveryBeats * target.ppq) === 0;
    const velocity = result[i + 21];
    result.writeUInt32LE(Math.max(min, Math.min(max, tick + (anchored ? 0 : change))), i);
    result[i + 21] = Math.round(velocity + (donor.velocity - velocity) * settings.velocityAmount);
    entry.hits++;
    changed = true;
  }
  if (!changed) return data;
  const notes: Buffer[] = [];
  for (let i = 0; i < result.length; i += 24) notes.push(result.subarray(i, i + 24));
  return Buffer.concat(notes.sort((a, b) => a.readUInt32LE() - b.readUInt32LE()));
}

export async function editSavedDrumGroove(options: EditOptions) {
  const { referencePath, targetPath, outputPath, mappings } = options;
  if (!isAbsolute(outputPath) || extname(outputPath).toLowerCase() !== '.flp' ||
      dirname(resolve(outputPath)) !== dirname(resolve(targetPath))) {
    throw new Error('Choose a new absolute .flp path alongside the target to preserve its relative media paths.');
  }
  const [reference, original] = await Promise.all([readSavedProject(referencePath), readSavedBuffer(targetPath)]);
  const target = parseSavedProject(original, targetPath);
  if (!target.bpm || !target.arrangement) throw new Error('The target needs a saved tempo and playlist.');
  const mapped = await prepareMappings(reference, target, mappings);
  const clips = placements(target);
  const renamed = new Map(options.laneNames?.map(lane => [lane.track, lane.name]));
  for (const lane of renamed.keys()) {
    if (!target.arrangement.tracks.get(lane)?.name) throw new Error(`Expected an existing named playlist lane ${lane}.`);
  }
  const patternNames = new Map<number, string>();
  for (const [id, windows] of clips) {
    const track = windows[0].track;
    const old = target.arrangement.tracks.get(track)?.name;
    const label = target.patterns.get(id)?.name;
    if (old && label?.startsWith(old + ' / ') && renamed.has(track) && windows.every(item => item.track === track)) {
      patternNames.set(id, renamed.get(track)! + label.slice(old.length));
    }
  }
  let channel = -1, pattern = -1, arrangement = -1, lane = -1;
  const chunks: Buffer[] = [Buffer.from(original.subarray(0, 22))];
  for (const { id, data, raw } of readEvents(original)) {
    let next = raw;
    if (id === 64) channel = data.readUInt16LE();
    if (id === 65) pattern = data.readUInt16LE();
    if (id === 99) { arrangement = data.readUInt16LE(); channel = -1; lane = -1; }
    if (id === 238) lane = data.readUInt32LE();
    const entry = mapped.get(channel);
    if (id === 196 && entry) next = stringEvent(id, entry.path);
    if ((id === 203 || id === 192) && entry) next = stringEvent(id, entry.label);
    if (id === 193 && patternNames.has(pattern)) next = stringEvent(id, patternNames.get(pattern)!);
    if (id === 239 && arrangement === target.arrangement.id && renamed.has(lane)) next = stringEvent(id, renamed.get(lane)!);
    if (id === 224 && clips.has(pattern)) {
      const notes = reshapeNotes(data, pattern, target, clips.get(pattern)!, mapped);
      if (notes !== data) next = Buffer.concat([raw.subarray(0, raw.length - data.length), notes]);
    }
    chunks.push(next);
  }
  for (const entry of mapped.values()) {
    if (!entry.hits) throw new Error(`Target channel ${entry.settings.target} has no placed drum hits.`);
  }
  const copy = Buffer.concat(chunks);
  copy.writeUInt32LE(copy.length - 22, 18);
  const verified = parseSavedProject(copy, outputPath);
  for (const [id, entry] of mapped) {
    if (verified.channels.get(id)?.samplePath !== entry.path) throw new Error(`Sample substitution failed for channel ${id}.`);
  }
  // Publish a completely written file atomically. link() fails if any caller already owns the output name.
  const temporary = join(dirname(outputPath), `.fl-mcp-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx');
  try {
    try { await file.writeFile(copy); } finally { await file.close(); }
    try {
      await link(temporary, outputPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code ?? '')) throw error;
      // FAT volumes and restricted Windows processes may prohibit hard links.
      await copyFile(temporary, outputPath, constants.COPYFILE_EXCL);
    }
  } finally {
    await unlink(temporary);
  }
  return { outputPath, bpm: verified.bpm, channels: [...mapped].map(([id, entry]) => ({
    id, name: entry.label, source: entry.settings.source, samplePath: entry.path, patternNotes: entry.hits,
  })) };
}
