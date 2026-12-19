import { z } from 'zod';
import { parseMidi } from 'midi-file';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, extname } from 'node:path';
import { hash } from './files.js';
import { tick, sha256 } from './conflicts.js';

const note = z
  .object({
    startTick: tick,
    endTick: tick,
    key: z.number().int().min(0).max(127),
    velocity: z.number().int().min(1).max(127),
    lyric: z.string().max(512).optional(),
  })
  .strict();
const section = z
  .object({
    name: z.string().min(1),
    startTick: tick,
    endTick: tick,
    rest: z.boolean().optional(),
    source: z.object({ path: z.string(), sha256, startTick: tick }).strict().optional(),
    expectedFirstTick: tick.optional(),
    expectedCount: tick.optional(),
    expectedKeys: z.array(note.shape.key).optional(),
    lyrics: z.array(z.object({ tick, text: z.string().max(512) }).strict()).optional(),
  })
  .strict();
const draft = z
  .object({ notes: z.array(note).max(50000).optional(), sections: z.array(section).min(1).max(1024) })
  .strict();
export const guide = z
  .object({
    projectHash: sha256.optional(),
    grid: z
      .object({
        ppq: tick.positive().max(32767),
        endTick: tick.positive(),
        meters: z
          .array(
            z
              .object({
                tick,
                numerator: tick.positive().max(255),
                denominator: tick.positive().max(128),
                name: z.string().optional(),
              })
              .strict()
          )
          .min(1)
          .max(1024),
      })
      .strict()
      .optional(),
    backing: z
      .object({
        path: z.string(),
        sha256,
        frames: tick.positive(),
        sampleRate: z.number().int().min(8000).max(192000),
      })
      .strict(),
    drafts: z.array(draft).min(1).max(2),
    loop: z.object({ startBar: tick.positive(), endBar: tick.positive() }).strict().optional(),
    planOnly: z.boolean().optional(),
    mp3: z.boolean().optional(),
    archive: z.boolean().optional(),
    order: z.enum(['AB', 'BA']).optional(),
  })
  .strict();
export type Guide = z.infer<typeof guide>;
export type GuideNote = z.infer<typeof note>;

export function readMelody(bytes: Buffer, ppq: number) {
  const midi = parseMidi(bytes);
  if (midi.header.ticksPerBeat !== ppq) throw Error('Guide MIDI PPQ mismatch.');
  const notes: GuideNote[] = [];
  for (const track of midi.tracks) {
    let at = 0,
      held: GuideNote | undefined;
    for (const e of track) {
      at += e.deltaTime;
      if (e.type === 'noteOn' && e.velocity) {
        if (held) throw Error('Overlapping guide notes.');
        held = { startTick: at, endTick: 0, key: e.noteNumber, velocity: e.velocity };
      } else if (e.type === 'noteOff' || e.type === 'noteOn') {
        if (!held || held.key !== e.noteNumber) throw Error('Unpaired guide release.');
        notes.push(note.parse({ ...held, endTick: at }));
        held = undefined;
      }
    }
    if (held) throw Error('Unfinished guide MIDI.');
  }
  return notes.sort((a, b) => a.startTick - b.startTick);
}

export async function assembleGuide(d: Guide['drafts'][number], ppq: number, endTick: number) {
  const notes: GuideNote[] = [],
    issues: string[] = [],
    sourceMap = [];
  const cache = new Map<string, { sha256: string; notes: GuideNote[] }>();
  const direct = d.notes ?? [];
  let cursor = 0,
    used = 0;
  for (const s of d.sections) {
    const issue = (why: string) => issues.push(s.name + ' ' + why);
    if (s.startTick !== cursor)
      issue(s.startTick < cursor ? 'overlaps prior section' : 'missing range before section');
    if (s.endTick <= s.startTick || s.endTick > endTick) issue('invalid range');
    cursor = s.endTick;
    const start = s.source?.startTick ?? s.startTick,
      end = start + s.endTick - s.startTick;
    let src = direct;
    if (s.source) {
      const { path, sha256 } = s.source;
      if (!isAbsolute(path) || !/^\.midi?$/i.test(extname(path)) || (await stat(path)).size > 8 * 1024 * 1024)
        throw Error('Expected absolute MIDI source up to 8 MiB.');
      if (!cache.has(path)) {
        const bytes = await readFile(path);
        if (hash(bytes) !== sha256) throw Error('Guide MIDI hash mismatch.');
        cache.set(path, { sha256, notes: readMelody(bytes, ppq) });
      } else if (cache.get(path)!.sha256 !== sha256) throw Error('Changed guide MIDI hash.');
      src = cache.get(path)!.notes;
    }
    const delta = s.startTick - start;
    const part = src
      .filter((n) => n.startTick >= start && n.startTick < end)
      .map((n) => ({ ...n, startTick: n.startTick + delta, endTick: n.endTick + delta }))
      .sort((a, b) => a.startTick - b.startTick);
    if (!s.source) used += part.length;
    if (s.rest ? part.length || s.source : !part.length)
      issue(s.rest ? 'unexpected notes or source in rest' : 'empty vocal range');
    if (part.some((n) => n.endTick > s.endTick) || src.some((n) => n.startTick < start && n.endTick > start))
      issue('note crosses section boundary');
    if (s.expectedFirstTick !== undefined && part[0]?.startTick !== s.expectedFirstTick)
      issue('first attack mismatch');
    if (s.expectedCount !== undefined && part.length !== s.expectedCount) issue('syllable count mismatch');
    if (s.expectedKeys && String(s.expectedKeys) !== String(part.map((n) => n.key)))
      issue('pitch sequence mismatch');
    for (const l of s.lyrics ?? []) {
      const hit = part.find((n) => n.startTick === l.tick);
      if (!hit) issue('no attack at lyric tick ' + l.tick);
      else hit.lyric = l.text;
    }
    if (notes.length + part.length > 50000) throw Error('Guide note limit exceeded.');
    notes.push(...part);
    sourceMap.push({
      name: s.name,
      startTick: s.startTick,
      endTick: s.endTick,
      sourceHash: s.source?.sha256,
      sourceStart: start,
      sourceEnd: end,
      rest: !!s.rest,
      count: part.length,
    });
  }
  if (cursor !== endTick) issues.push('Missing final section.');
  if (used !== direct.length) issues.push('Unassigned or doubled supplied notes.');
  if (!notes.length) issues.push('Empty guide.');
  if (notes.some((n, i) => n.endTick <= n.startTick || (i && notes[i - 1].endTick > n.startTick)))
    issues.push('Invalid duration or overlapping guide notes.');
  return { notes, sourceMap, issues };
}
