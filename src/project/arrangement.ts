import type { SavedNote, SavedProject, PlaylistClip } from './saved-project.js';

function firstNoteAtOrAfter(notes: SavedNote[], tick: number): number {
  let low = 0;
  let high = notes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (notes[mid].tick < tick) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function clipEnabled(project: SavedProject, clip: PlaylistClip) {
  return (
    !clip.muted &&
    project.arrangement?.tracks.get(clip.track)?.enabled !== false &&
    (!('channel' in clip) || project.channels.get(clip.channel)?.enabled !== false)
  );
}

export type Placement = SavedNote & { track: number; pattern: number; enabled: boolean };

// Filter onsets, not releases. Notes can ring past a clip boundary.
export function* placedNotes(
  project: SavedProject,
  start = 0,
  end = Infinity,
  accept = (id: number) => true
): Generator<Placement> {
  const cache = new Map<number, SavedNote[]>();
  let count = 0,
    passes = 0;
  for (const clip of project.arrangement?.clips ?? []) {
    if (!('pattern' in clip)) continue;
    const pattern = project.patterns.get(clip.pattern);
    const left = Math.max(start, clip.tick),
      right = Math.min(end, clip.tick + clip.lengthTicks);
    if (!pattern || left >= right) continue;
    let notes = cache.get(clip.pattern);
    if (!notes) {
      notes = pattern.notes.filter((n) => accept(n.channel)).sort((a, b) => a.tick - b.tick);
      cache.set(clip.pattern, notes);
    }
    if (!notes.length) continue;
    const loop = pattern.looped && pattern.lengthTicks ? pattern.lengthTicks : Infinity;
    let shift = clip.tick - clip.patternOffsetTicks;
    if (Number.isFinite(loop)) shift += Math.floor((left - shift) / loop) * loop;
    for (; shift < right; shift += loop) {
      if (++passes > 2_000_000) throw Error('Too many loop placements.');
      const limit = firstNoteAtOrAfter(notes, Math.min(right - shift, loop));
      for (let i = firstNoteAtOrAfter(notes, left - shift); i < limit; i++) {
        if (++count > 2_000_000)
          throw Error('Too many pattern note placements. Limit the range or filter channels.');
        const n = notes[i];
        yield {
          ...n,
          tick: n.tick + shift,
          track: clip.track,
          pattern: clip.pattern,
          enabled: clipEnabled(project, clip) && project.channels.get(n.channel)?.enabled !== false,
        };
      }
    }
  }
}

export interface Tempo {
  tick: number;
  bpm: number;
}
export function tempoClock(ppq: number, tempoMap: Tempo[]) {
  if (!tempoMap.length) throw Error('Tempo map required.');
  let elapsed = 0;
  const changes = tempoMap.map(({ tick, bpm }, i) => {
    if (
      !Number.isInteger(tick) ||
      (i ? tick <= tempoMap[i - 1].tick : tick !== 0) ||
      !Number.isFinite(bpm) ||
      bpm < 4 ||
      bpm > 999
    )
      throw Error('Supply an increasing tempo map from tick 0, BPM 4–999.');
    if (i) elapsed += ((tick - tempoMap[i - 1].tick) * 60) / ppq / tempoMap[i - 1].bpm;
    return { tick, bpm, elapsed };
  });
  function seconds(tick: number) {
    let lo = 0,
      hi = changes.length;
    while (lo + 1 < hi) {
      const m = (lo + hi) >>> 1;
      if (changes[m].tick <= tick) lo = m;
      else hi = m;
    }
    const c = changes[lo];
    return c.elapsed + ((tick - c.tick) * 60) / ppq / c.bpm;
  }
  return { changes, seconds };
}

export function timeline(project: SavedProject, tempos?: Tempo[]) {
  const { ppq, arrangement } = project;
  if (!arrangement) throw Error('No saved Playlist arrangement.');
  const warnings: string[] = [];
  const { changes, seconds } = tempoClock(ppq, tempos ?? [{ tick: 0, bpm: project.bpm ?? 0 }]);
  const clips = arrangement.clips;
  const endTick = clips.reduce((v, c) => Math.max(v, c.tick + c.lengthTicks), 0);
  const uncertainTempo =
    !!project.eventAutomation ||
    clips.some(
      (c) =>
        'channel' in c &&
        clipEnabled(project, c) &&
        (/\btempo\b/i.test(project.channels.get(c.channel)?.name ?? '') ||
          project.links.get(c.channel)?.some((t) => t >>> 28 === 4))
    );
  if (uncertainTempo && !tempos)
    warnings.push(
      'Possible tempo or pattern automation. Supply an explicit tempoMap before relying on clock times.'
    );
  if (
    clips.some(
      (c) =>
        'pattern' in c &&
        project.patterns.get(c.pattern)?.looped &&
        !project.patterns.get(c.pattern)?.lengthTicks
    )
  )
    warnings.push('Implicit loop length unknown. Only explicit placements exported.');
  return { changes, seconds, endTick, warnings };
}

// Preserve muted and unused sources separately from audible candidates.
export function instruments(project: SavedProject) {
  const sources = new Map(
    [...project.channels.values()]
      .filter((c) => !c.points)
      .map((c) => [
        c.id,
        {
          channelId: c.id,
          name: c.name ?? c.fallbackName ?? 'Channel ' + c.id,
          plugin: c.plugin,
          insertId: c.insert ?? 0,
          written: 0,
          events: [] as { tick: number; durationTicks: number }[],
        },
      ])
  );
  for (const n of placedNotes(project)) {
    const s = sources.get(n.channel);
    if (!s) continue;
    s.written++;
    if (n.enabled && n.velocity) s.events.push({ tick: n.tick, durationTicks: n.durationTicks });
  }
  for (const c of project.arrangement?.clips ?? [])
    if ('channel' in c) {
      const s = sources.get(c.channel);
      if (!s) continue;
      s.written++;
      if (clipEnabled(project, c)) s.events.push({ tick: c.tick, durationTicks: c.lengthTicks });
    }
  for (const s of sources.values()) s.events.sort((a, b) => a.tick - b.tick);
  return sources;
}
