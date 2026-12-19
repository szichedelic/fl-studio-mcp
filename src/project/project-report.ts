import { inspectRouting, routing, compareEffects, effectCheck } from './effects.js';
import { compareSections, sectionFields } from './sections.js';
import { checkConflicts, pin, conflicts, sha256 } from './conflicts.js';
import { z } from 'zod';
import { placedNotes } from './arrangement.js';
import type { SavedProject } from './saved-project.js';

type DrumRole = 'kick' | 'snare' | 'rim' | 'hat' | 'shaker' | 'cymbal' | 'tom' | 'percussion';

export const comparison = {
  ...sectionFields,
  effectCheck: effectCheck.optional(),
  referenceHash: sha256.optional(),
  targetHash: sha256.optional(),
  conflicts: conflicts.optional(),
};
type Checks = z.infer<z.ZodObject<typeof comparison>>;
export interface ReportOptions {
  routing?: z.infer<typeof routing>;
  projectHash?: string;
  scope: 'used' | 'all' | 'drums';
  channelFilter?: string;
  startBeat?: number;
  endBeat?: number;
  includeDetails: boolean;
}

const drumNames: Record<DrumRole, RegExp> = {
  kick: /\b(?:kick|bass[ -]drum)\b/i,
  snare: /\b(?:snare|clap)\b/i,
  rim: /\b(?:rim(?:shot)?|side[ -]?stick)\b/i,
  hat: /\b(?:hi[ -]?hats?|hats?)\b/i,
  shaker: /\b(?:shaker|maracas?)\b/i,
  cymbal: /\b(?:crash|cymbal|ride|splash)\b/i,
  tom: /\b(?:toms?|timpani)\b/i,
  percussion: /\b(?:drums?|perc(?:ussion)?|bongo|conga|tambourine)\b/i,
};

function drumRole(name: string, sample: string | undefined): DrumRole | undefined {
  const filename = sample?.split(/[\\/]/).at(-1) ?? '';
  return (Object.keys(drumNames) as DrumRole[]).find((role) => drumNames[role].test(`${name} ${filename}`));
}

function stats() {
  return {
    hits: 0,
    velocityTotal: 0,
    velocities: new Map<number, number>(),
    offsets: new Map<number, number>(),
  };
}

function record(data: ReturnType<typeof stats>, velocity: number, offset: number) {
  data.hits++;
  data.velocityTotal += velocity;
  data.velocities.set(velocity, (data.velocities.get(velocity) ?? 0) + 1);
  data.offsets.set(offset, (data.offsets.get(offset) ?? 0) + 1);
}

function rounded(value: number): number {
  return Math.round(value * 100) / 100;
}

function summarize(data: ReturnType<typeof stats>) {
  const velocities = [...data.velocities.keys()].sort((a, b) => a - b);
  const commonOffsets = [...data.offsets].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 6);
  return {
    hits: data.hits,
    distinctVelocities: velocities.length,
    velocityMin: velocities[0] ?? null,
    velocityMax: velocities.at(-1) ?? null,
    velocityMean: data.hits ? rounded(data.velocityTotal / data.hits) : null,
    onSixteenthGridPct: data.hits ? rounded(((data.offsets.get(0) ?? 0) * 100) / data.hits) : null,
    commonOffsetsTicks: commonOffsets.map(([offset, hits]) => ({ offset, hits })),
  };
}

export function mixerValue(
  project: SavedProject,
  insert: number,
  param: number,
  slot = 0
): number | undefined {
  const control = ((0x7000 + insert * 64 + slot) << 16) | param;
  return project.mixerValues.get(control >>> 0);
}

function linkedControl(project: SavedProject, target: number) {
  const raw = `0x${target.toString(16).padStart(8, '0')}`;
  const device = (target >>> 16) - 0x7000;
  const insert = project.mixer[device >> 6];
  if (!insert) return { raw };
  const slot = device & 63;
  const param = target & 0xffff;
  const name =
    param === 0x1fc0
      ? 'Fader volume'
      : param === 0x1fc1
        ? 'Pan'
        : param === 0x1f01
          ? 'FX slot mix'
          : undefined;
  return { raw, insert: insert.id, insertName: insert.name, slot, name };
}

export function reportSavedProject(project: SavedProject, options: ReportOptions) {
  if (options.routing || options.projectHash) pin(project, options.projectHash);
  const { arrangement, ppq } = project;
  const firstTick = (options.startBeat ?? 0) * ppq;
  const endTick = (options.endBeat ?? Infinity) * ppq;
  if (endTick <= firstTick) throw new Error('endBeat must be greater than startBeat.');
  const filter = options.channelFilter?.trim().toLowerCase();
  const channels = new Map(
    [...project.channels.values()].flatMap((channel) => {
      if (channel.points) return [];
      const name = channel.name ?? channel.fallbackName ?? `Channel ${channel.id}`;
      const role = drumRole(name, channel.samplePath);
      if (options.scope === 'drums' && !role) return [];
      if (
        filter &&
        ![name, channel.samplePath, channel.plugin].some((value) => value?.toLowerCase().includes(filter))
      )
        return [];
      const entry = {
        channel,
        name,
        role,
        stats: stats(),
        tracks: new Set<number>(),
        audioClips: 0,
        examples: [] as Array<{
          tick: number;
          durationTicks: number;
          velocity: number;
          key: number;
          track: number;
          pattern: number;
        }>,
      };
      return [[channel.id, entry] as const];
    })
  );
  const roles = new Map<DrumRole, ReturnType<typeof stats>>();
  const automationClips = new Map<number, number>();
  let timelineEnd = 0;
  let looped = false;
  for (const clip of arrangement?.clips ?? []) {
    const clipEnd = clip.tick + clip.lengthTicks;
    timelineEnd = Math.max(timelineEnd, clipEnd);
    if (clip.tick >= endTick || clipEnd <= firstTick) continue;
    if ('channel' in clip) {
      const entry = channels.get(clip.channel);
      if (entry) {
        entry.audioClips++;
        entry.tracks.add(clip.track);
      } else if (project.channels.get(clip.channel)?.points) {
        automationClips.set(clip.channel, (automationClips.get(clip.channel) ?? 0) + 1);
      }
      continue;
    }
    looped ||= Boolean(project.patterns.get(clip.pattern)?.looped);
  }
  for (const note of placedNotes(project, firstTick, endTick, (id) => channels.has(id))) {
    const entry = channels.get(note.channel)!;
    const { tick } = note;
    const step = ppq / 4;
    const offset = rounded(tick - Math.round(tick / step) * step);
    record(entry.stats, note.velocity, offset);
    entry.tracks.add(note.track);
    if (entry.role) {
      const group = roles.get(entry.role) ?? stats();
      record(group, note.velocity, offset);
      roles.set(entry.role, group);
    }
    if (options.includeDetails && entry.examples.length < 12) {
      entry.examples.push({
        tick,
        durationTicks: note.durationTicks,
        velocity: note.velocity,
        key: note.key,
        track: note.track,
        pattern: note.pattern,
      });
    }
  }

  const visible = [...channels.values()].filter(
    (entry) => options.scope === 'all' || entry.stats.hits || entry.audioClips
  );
  const inserts = new Set([0, ...visible.map((entry) => entry.channel.insert ?? 0)]);
  for (const id of inserts) {
    for (const target of project.mixer[id]?.routes ?? []) inserts.add(target);
  }

  return {
    ...(options.routing ? { routing: inspectRouting(project, options.routing) } : {}),
    path: project.path,
    projectHash: project.sha256,
    title: project.title,
    flStudioVersion: project.version,
    bpm: project.bpm,
    ppq,
    arrangement: arrangement && {
      id: arrangement.id,
      name: arrangement.name,
      durationBeats: rounded(timelineEnd / ppq),
      clipCount: arrangement.clips.length,
      markers: arrangement.markers
        .filter((marker) => marker.tick >= firstTick && marker.tick < endTick)
        .map((marker) => ({
          name: marker.name,
          numerator: marker.numerator,
          denominator: marker.denominator,
          beat: rounded(marker.tick / ppq),
        })),
    },
    channelNotes:
      'Counts are placed note onsets, including repeated clips. Grid offsets are relative to the nearest sixteenth and can include intentional subdivisions. Mutes, effects and tempo automation can change what is heard.',
    ...(looped
      ? {
          warning:
            'Looped clips repeat when an explicit pattern length is saved. Check implicit loop lengths in FL.',
        }
      : {}),
    channels: visible.map(({ channel, name, role, stats: data, tracks, audioClips, examples }) => ({
      id: channel.id,
      name,
      role,
      enabled: channel.enabled,
      levelRaw: channel.levelRaw,
      plugin: channel.plugin,
      samplePath: channel.samplePath,
      mixerInsert: channel.insert ?? 0,
      tracks: [...tracks].sort((a, b) => a - b).map((id) => ({ id, ...arrangement?.tracks.get(id) })),
      audioClips,
      notes: summarize(data),
      ...(options.includeDetails ? { examples: examples.sort((a, b) => a.tick - b.tick) } : {}),
    })),
    drums: [...roles.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, data]) => ({ role, ...summarize(data) })),
    mixer: project.mixer
      .filter((insert) => inserts.has(insert.id))
      .map((insert) => ({
        id: insert.id,
        name: insert.name ?? (insert.id === 0 ? 'Master' : `Insert ${insert.id}`),
        enabled: insert.enabled,
        effectsEnabled: insert.effectsEnabled,
        faderRaw: mixerValue(project, insert.id, 0x1fc0),
        sends: insert.routes.map((target) => ({
          target,
          levelRaw: mixerValue(project, insert.id, 0x2000 | target),
        })),
        effects: insert.effects.map((effect) => {
          const enabled = mixerValue(project, insert.id, 0x1f00, effect.slot);
          return {
            ...effect,
            enabled: enabled === undefined ? undefined : Boolean(enabled),
            mixRaw: mixerValue(project, insert.id, 0x1f01, effect.slot),
          };
        }),
      })),
    automation: [...automationClips].flatMap(([id, clipCount]) => {
      const channel = project.channels.get(id)!;
      const points = channel.points!;
      const controls = (project.links.get(id) ?? []).map((target) => linkedControl(project, target));
      if (
        options.scope === 'drums' &&
        !controls.some((control) => control.insert !== undefined && inserts.has(control.insert))
      )
        return [];
      let min = Infinity;
      let max = -Infinity;
      for (const point of points) {
        min = Math.min(min, point.value);
        max = Math.max(max, point.value);
      }
      return [
        {
          id,
          name: channel.name ?? channel.fallbackName,
          clipCount,
          controls,
          points: points.length,
          min: points.length ? rounded(min) : null,
          max: points.length ? rounded(max) : null,
          ...(options.includeDetails ? { firstPoints: points.slice(0, 12) } : {}),
        },
      ];
    }),
  };
}

export function compareSavedProjects(
  reference: SavedProject,
  target: SavedProject,
  options: ReportOptions & Checks
) {
  const sections = !!(options.sections || options.insertions);
  const checked = !!options.effectCheck || sections || !!options.conflicts;
  if (checked || options.referenceHash) pin(reference, options.referenceHash);
  if (checked || options.targetHash) pin(target, options.targetHash);
  if (checked && reference.ppq !== target.ppq) throw Error('Incompatible PPQ timebases.');
  const referenceReport = reportSavedProject(reference, options);
  const targetReport = reportSavedProject(target, options);
  const referenceRoles = new Map(referenceReport.drums.map((row) => [row.role, row]));
  const targetRoles = new Map(targetReport.drums.map((row) => [row.role, row]));
  const drumComparison = [...new Set([...referenceRoles.keys(), ...targetRoles.keys()])]
    .sort()
    .map((role) => ({
      role,
      reference: referenceRoles.get(role) ?? null,
      target: targetRoles.get(role) ?? null,
    }));
  return {
    reference: referenceReport,
    target: targetReport,
    drumComparison,
    ...(options.effectCheck ? { effects: compareEffects(reference, target, options.effectCheck) } : {}),
    ...(sections ? { revision: compareSections(reference, target, options) } : {}),
    ...(checked ? { hashesVerified: true } : {}),
    ...(options.conflicts ? { conflicts: checkConflicts(reference, target, options.conflicts) } : {}),
  };
}
