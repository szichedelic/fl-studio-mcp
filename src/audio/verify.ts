import { focusProof, verifyFocus } from '../project/automation-edit.js';
import { cue, checkCue } from './cues.js';
import { analysis, compareAudio } from './compare.js';
import { isAbsolute, join, relative, dirname } from 'node:path';
import { readdir, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { hash, inside, relativeWav } from '../project/files.js';
import { readSavedBuffer, parseSavedProject } from '../project/saved-project.js';
import { instruments, timeline } from '../project/arrangement.js';
import { planStems } from '../project/stems.js';
import { mixerValue } from '../project/project-report.js';
import { PendingWave, scanWave, stamp, nullTest, type Scan } from './wave.js';
import { renderRegistry } from './render-registry.js';
import { renderWatcher } from './render-watcher.js';

const id = z.number().int().min(0).max(65535);
export const rate = z.number().int().min(8000).max(384000);
export const tempoMap = z
  .array(z.object({ tick: z.number().int().nonnegative(), bpm: z.number().min(4).max(999) }))
  .min(1)
  .optional();
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const expectation = z
  .object({
    file: z.string().min(1),
    cues: z.array(cue).min(1).max(32).optional(),
    channelId: id.optional(),
    insertId: id.optional(),
    role: z.enum([
      'audible',
      'bus',
      'return',
      'key',
      'muted',
      'alternative',
      'passage',
      'nativePreMaster',
      'tracking',
      'mastered',
      'click',
    ]),
    sha256: sha.optional(),
    firstFrame: z.number().int().nonnegative().optional(),
    toleranceFrames: z.number().int().nonnegative().optional(),
    startTick: z.number().int().nonnegative().optional(),
    endTick: z.number().int().positive().optional(),
  })
  .strict();
export const verification = {
  analysis: analysis.optional(),
  focusProof: focusProof.optional(),
  projectPath: z.string(),
  projectHash: sha.optional(),
  renderDir: z.string().optional(),
  pass: z.enum(['individual', 'wet', 'mix', 'session', 'selection']),
  expected: z.array(expectation).min(1).max(1024),
  sampleRate: rate.optional(),
  frames: z.number().int().positive().optional(),
  requireAligned: z.boolean().optional(),
  tempoMap,
  nullTest: z
    .object({
      reference: z.string(),
      sum: z.array(z.string()).min(1).max(256),
      samePassAndGain: z.literal(true),
      gainDb: z.number().finite().min(-120).max(60).optional(),
      thresholdDb: z.number().min(-180).max(-30).optional(),
    })
    .strict()
    .optional(),
};
export type VerifyOptions = z.infer<z.ZodObject<typeof verification>>;
type Expected = z.infer<typeof expectation>;
type Issue = {
  severity: 'error' | 'review' | 'pending' | 'info';
  code: string;
  reason: string;
  file?: string;
  channelId?: number;
  insertId?: number;
  startSec?: number;
  endSec?: number;
};
function mode(values: number[]) {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
}
const key = (s: string) => relativeWav(s).toLowerCase();
function pending(e: unknown) {
  return (
    e instanceof PendingWave ||
    ['EPERM', 'EACCES', 'EBUSY', 'ETXTBSY'].includes((e as NodeJS.ErrnoException).code ?? '')
  );
}
export async function verifyRenderSet(input: VerifyOptions) {
  const { projectPath, pass, requireAligned = true } = input;
  const dir =
    input.renderDir ?? renderWatcher.getWatchedDirectory() ?? dirname(renderRegistry.getLatest()?.path ?? '');
  if (!isAbsolute(dir)) throw Error('Provide an absolute renderDir or start a render watcher.');
  const root = await realpath(dir);
  const buf = await readSavedBuffer(projectPath),
    projectHash = hash(buf);
  if (input.projectHash && input.projectHash !== projectHash)
    throw Error('Project hash changed. Bind this pass to the intended revision.');
  const project = parseSavedProject(buf, projectPath),
    sources = instruments(project);
  const plan = planStems(project);
  const clock = project.arrangement && project.bpm ? timeline(project, input.tempoMap) : undefined;
  const issues: Issue[] = [],
    missing: string[] = [],
    unexpected: string[] = [];
  const expected = input.expected.map((e) => ({ ...e, file: relativeWav(e.file) }));
  const byFile = new Map(expected.map((e) => [key(e.file), e]));
  const channels = new Set<number>(),
    inserts = new Set<number>();
  if (expected.length !== byFile.size) throw Error('Duplicate WAV assignment.');
  for (const e of expected) {
    if (e.channelId !== undefined && e.insertId !== undefined) throw Error('Use one ID namespace per file.');
    if (e.channelId !== undefined) {
      if (!sources.has(e.channelId) || channels.has(e.channelId))
        throw Error('Unknown or duplicate channel ' + e.channelId);
      channels.add(e.channelId);
    }
    if (e.insertId !== undefined) {
      if (
        (!project.mixer[e.insertId] && !plan.passages.some((p) => p.printInsertId === e.insertId)) ||
        inserts.has(e.insertId)
      )
        throw Error('Unknown or duplicate insert ' + e.insertId);
      inserts.add(e.insertId);
    }
    if ((e.startTick === undefined) !== (e.endTick === undefined) || e.startTick! >= e.endTick!)
      throw Error('Provide a valid passage range.');
    if (pass === 'individual' && e.channelId === undefined)
      throw Error('Individual passes require channel IDs.');
  }
  if (pass === 'individual' || (pass === 'session' && channels.size)) {
    for (const s of sources.values())
      if (s.events.length && !channels.has(s.channelId)) {
        issues.push({
          severity: 'error',
          channelId: s.channelId,
          code: 'unassigned',
          reason:
            'Played channel absent from individual print list. Add a channel WAV or use a selection pass.',
        });
      }
  }
  if (pass === 'wet' || pass === 'session') {
    const imports = expected.filter((e) => ['audible', 'bus', 'return', 'passage'].includes(e.role));
    for (const id of plan.importTogether)
      if (!imports.some((e) => e.insertId === id))
        issues.push({
          insertId: id,
          code: 'missing-route',
          severity: 'error',
          reason: 'Missing master-bound output. Check the stem plan and print the corresponding route.',
        });
    for (const e of imports) {
      if (e.insertId === undefined || !plan.importTogether.includes(e.insertId))
        issues.push({
          ...e,
          code: 'extra-route',
          severity: 'error',
          reason: 'Unexpected import. Check for doubled bus members or control keys.',
        });
      const passage = plan.passages.find((p) => p.printInsertId === e.insertId);
      if (passage && e.role !== 'passage')
        issues.push({
          ...e,
          code: 'passage-required',
          severity: 'error',
          reason: 'Provide a separate automated send print.',
        });
      if (passage && passage.windows.length === 1 && e.startTick === undefined) {
        e.startTick = passage.windows[0].startTick;
        e.endTick = passage.windows[0].endTick;
      }
    }
    if (
      input.nullTest &&
      (imports.length !== input.nullTest.sum.length ||
        imports.some((e) => !input.nullTest!.sum.map(key).includes(key(e.file))))
    )
      throw Error('Compare the entire import set.');
    for (const reason of plan.ambiguous) issues.push({ code: 'routing', severity: 'review', reason });
  }
  for (const reason of clock?.warnings ?? []) issues.push({ severity: 'review', code: 'timing', reason });
  const scans = new Map<string, Scan>(),
    paths = new Map<string, string>(),
    observed = new Map<string, string>();
  function problem(e: Expected, error: unknown) {
    const absent = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (absent) missing.push(e.file);
    const wait = pending(error);
    issues.push({
      ...e,
      code: absent ? 'missing' : wait ? 'pending' : 'invalid',
      severity: wait ? 'pending' : 'error',
      reason: absent ? 'Expected WAV missing. Check the export target and source ID.' : String(error),
    });
  }
  const dirs = new Set([root]);
  for (const e of expected) {
    try {
      const path = await inside(root, e.file);
      const state = await stamp(path);
      if ([...observed.values()].includes(state)) throw Error('The same file was bound more than once.');
      paths.set(e.file, path);
      observed.set(e.file, state);
      dirs.add(dirname(path));
    } catch (error) {
      problem(e, error);
    }
  }
  for (const d of dirs)
    for (const item of await readdir(d, { withFileTypes: true })) {
      if (!item.isFile() || !item.name.toLowerCase().endsWith('.wav')) continue;
      const file = relative(root, join(d, item.name)).replaceAll('\\', '/');
      if (!byFile.has(key(file))) unexpected.push(file);
    }
  if (paths.size) await delay(150);
  for (const [file, path] of paths) {
    try {
      const scan = await scanWave(path);
      if (scan.stamp !== observed.get(file)) throw new PendingWave('Changing WAV.');
      scans.set(key(file), scan);
    } catch (error) {
      problem(byFile.get(key(file))!, error);
    }
  }
  const metrics = [...scans.values()].map((s) => s.metrics);
  const frames = input.frames ?? mode(metrics.map((m) => m.frames)),
    sampleRate = input.sampleRate ?? mode(metrics.map((m) => m.sampleRate));
  const channelCount = mode(metrics.map((m) => m.channels));
  const lastOnset = [...sources.values()].reduce((last, s) => Math.max(last, s.events.at(-1)?.tick ?? 0), 0);
  const files = expected.map((e) => {
    const scan = scans.get(key(e.file));
    if (!scan) return { ...e, metrics: undefined };
    const m = scan.metrics;
    function issue(code: string, severity: Issue['severity'], reason: string, start = 0, end = m.frames) {
      issues.push({
        ...e,
        code,
        severity,
        reason,
        startSec: start / m.sampleRate,
        endSec: end / m.sampleRate,
      });
    }
    if (requireAligned && m.channels !== channelCount)
      issue('channel-count', 'error', 'Channel count differs from the pass.');
    if (
      clock &&
      !clock.warnings.length &&
      ['mastered', 'tracking', 'nativePreMaster'].includes(e.role) &&
      m.frames <= clock.seconds(lastOnset) * m.sampleRate
    )
      issue('short-master', 'error', 'Mix ends before the last enabled onset. Confirm song mode and length.');
    if (e.sha256 && e.sha256 !== m.sha256) issue('digest', 'error', 'WAV differs from the bound pass.');
    if (m.invalid) issue('invalid-samples', 'error', 'Non-finite or out-of-range samples. Reprint.');
    if (m.rails)
      issue(
        'integer-rail',
        'error',
        'Integer full-scale samples. Check clipping and reprint in float before any common trim.',
        m.firstRail,
        m.lastRail! + 1
      );
    if (m.float && m.peak > 1)
      issue(
        'float-over',
        'review',
        'Preserve float headroom. Apply one common trim before integer delivery.'
      );
    if ((requireAligned || input.sampleRate) && m.sampleRate !== sampleRate)
      issue('sample-rate', 'error', 'Sample rate differs from the pass.');
    if ((requireAligned || input.frames) && m.frames !== frames)
      issue(
        m.frames < frames! ? 'truncated' : 'length',
        'error',
        'Frame count differs from the pass. Match start and tail settings.'
      );
    if (
      e.firstFrame !== undefined &&
      (m.first === null || Math.abs(e.firstFrame - m.first) > (e.toleranceFrames ?? 0))
    )
      issue('offset', 'error', 'First signal does not match the specified start frame.');
    const source = e.channelId === undefined ? undefined : sources.get(e.channelId);
    const assigned = e.insertId === undefined ? undefined : plan.mixer[e.insertId];
    const muted = e.role === 'muted' || (source && source.written > 0 && !source.events.length);
    const required = !muted && e.role !== 'key' && e.role !== 'return';
    if (m.peak === 0) {
      if (required && assigned && !assigned.canPlay && e.role !== 'passage')
        issue(
          'inactive-insert',
          'review',
          'Saved mixer output is disabled or zero. Check fader automation before demanding a reprint.'
        );
      else if (required)
        issue(
          'silent',
          'error',
          'No signal. Check generator, samples, channel mute, mixer routing and initialized controls.'
        );
      else if (e.role === 'return')
        issue('silent-return', 'review', 'Return is silent. Check sends and automation before omitting it.');
    } else if (muted)
      issue('muted-signal', 'review', 'Muted source produced audio. Check automation or the assignment.');
    else if (m.peak < 0.0001)
      issue('quiet', 'review', 'Below -80 dBFS. Check for low-level material or noise only.');
    if (source && !source.written)
      issue('unused', 'review', 'No written events for this source. Check assignment.');
    const links = [...project.links]
      .filter(([, targets]) =>
        targets.some(
          (t) =>
            (e.channelId !== undefined && t >>> 16 === e.channelId) ||
            (e.insertId !== undefined && ((t >>> 16) - 0x7000) >> 6 === e.insertId)
        )
      )
      .map(([lane]) => lane);
    const misses: number[] = [];
    const events = source?.events ?? [];
    if (clock && !clock.warnings.length && required && m.peak > 0) {
      const at = (tick: number) => Math.round(clock.seconds(tick) * m.sampleRate);
      const floor = Math.min(1e-5, m.peak * 0.02);
      for (const event of events) {
        const start = at(event.tick),
          end = at(event.tick + event.durationTicks);
        let active = false;
        for (
          let i = Math.max(0, Math.floor((start - 0.02 * m.sampleRate) / scan.width));
          i <
          Math.min(
            scan.peaks.length,
            Math.ceil(
              (start + Math.min(0.5 * m.sampleRate, Math.max(end - start, 0.12 * m.sampleRate))) / scan.width
            )
          );
          i++
        )
          if (scan.peaks[i] > floor) {
            active = true;
            break;
          }
        if (!active) misses.push(start);
      }
      if (misses.length)
        issue(
          'event-gap',
          'review',
          misses.length +
            ' expected onsets lack nearby signal. Check timing, envelopes, linked mutes and missing voices.',
          misses[0],
          misses.at(-1)! + Math.round(m.sampleRate * 0.12)
        );
      if (events.length && at(events.at(-1)!.tick) >= m.frames)
        issue('short-score', 'error', 'Render ends before the final enabled onset.');
      const windows =
        e.startTick !== undefined
          ? [{ startTick: e.startTick, endTick: e.endTick! }]
          : e.role === 'passage'
            ? (plan.passages.find((p) => p.printInsertId === e.insertId)?.windows ?? [])
            : [];
      if (windows.length) {
        const ranges = windows.map((w) => ({ lo: at(w.startTick), hi: at(w.endTick) }));
        const outside = scan.peaks.findIndex(
          (v, i) =>
            v > floor &&
            !ranges.some(
              ({ lo, hi }) => i * scan.width < hi + scan.width && (i + 1) * scan.width >= lo - scan.width
            )
        );
        if (outside >= 0)
          issue(
            'outside-passage',
            'error',
            'Signal outside the specified route window. Check bus doubling and tails.',
            outside * scan.width,
            (outside + 1) * scan.width
          );
      }
    }
    return {
      ...e,
      metrics: m,
      linkedAutomation: links,
      expectedEvents: events.length,
      missedEvents: misses.length,
      missedFrames: misses.slice(0, 24),
    };
  });
  const disabledEffects = project.mixer.flatMap((m) =>
    m.effects.flatMap((f) => {
      const bypass =
        (!m.effectsEnabled && m.effectsEnabled !== undefined) ||
        mixerValue(project, m.id, 0x1f00, f.slot) === 0;
      const dry = mixerValue(project, m.id, 0x1f01, f.slot) === 0;
      return bypass || dry
        ? [
            {
              insertId: m.id,
              ...f,
              reason: bypass ? 'saved bypass' : 'zero saved mix',
              automated: [...project.links.values()].some((ls) =>
                ls.some((t) => t >>> 16 === 0x7000 + 64 * m.id + f.slot)
              ),
            },
          ]
        : [];
    })
  );
  let comparison;
  if (input.nullTest) {
    const t = input.nullTest,
      ref = key(t.reference),
      reference = byFile.get(ref),
      ids = t.sum.map(key);
    if (
      !reference ||
      !['nativePreMaster', 'tracking'].includes(reference.role) ||
      ids.includes(ref) ||
      new Set(ids).size !== ids.length ||
      ids.some((k) => !['audible', 'bus', 'return', 'passage'].includes(byFile.get(k)?.role ?? ''))
    )
      throw Error(
        'Null test needs unique audible stems and a separate same-pass tracking or native pre-master reference.'
      );
    if (scans.has(ref) && ids.every((k) => scans.has(k))) {
      try {
        const result = await nullTest(
          ids.map((k) => scans.get(k)!),
          scans.get(ref)!,
          t.gainDb ?? 0,
          t.thresholdDb ?? -100
        );
        comparison = {
          ...result,
          reference: reference.file,
          kind: reference.role,
          independent: reference.role === 'nativePreMaster',
          sum: t.sum,
        };
        if (!result.pass)
          issues.push({
            code: 'null-failed',
            severity: 'error',
            file: reference.file,
            reason:
              'Residual above threshold. Check duplicated buses, omissions, alignment, common gain and master processing.',
            startSec: result.firstMismatch! / scans.get(ref)!.metrics.sampleRate,
          });
      } catch (error) {
        issues.push({
          severity: pending(error) ? 'pending' : 'error',
          code: 'null-unavailable',
          reason: String(error),
        });
      }
    }
  }
  let focus;
  if (input.focusProof) {
    if (!input.projectHash || pass !== 'mix' || expected.length !== 1 || !expected[0].sha256)
      throw Error('Focus proof requires one pinned mix and project.');
    const scan = scans.get(key(expected[0].file));
    if (scan && !issues.some((i) => i.severity === 'error' || i.severity === 'pending')) {
      focus = await verifyFocus(project, input.focusProof);
      if (scan.metrics.frames < Math.floor(focus.requiredSeconds * scan.metrics.sampleRate))
        issues.push({
          code: 'short-focus',
          severity: 'error',
          reason: 'Print ends before focused automation.',
        });
    }
  }
  const cueChecks = [];
  let cueCount = 0;
  for (const e of expected)
    if (e.cues) {
      if (!input.projectHash || !e.sha256) throw Error('Pin project and render hashes for cue checks.');
      const scan = scans.get(key(e.file));
      if (!scan || scan.metrics.invalid || scan.metrics.sha256 !== e.sha256) continue;
      for (const c of e.cues) {
        cueCount += 1 + (c.repeats ?? 0);
        if (cueCount > 128) throw Error('Limit cue analysis to 128 events.');
        const result = await checkCue(c, project, scan, clock);
        cueChecks.push({ file: e.file, ...result });
        if (result.status !== 'pass')
          issues.push({
            severity: 'review',
            code: 'cue',
            file: e.file,
            channelId: c.channelId,
            reason: 'Check cue timing and masking by ear.',
          });
      }
    }
  let measurements;
  if (input.analysis) {
    const k = key(input.analysis.candidateFile),
      item = byFile.get(k),
      scan = scans.get(k);
    if (!input.projectHash || !item?.sha256)
      throw Error('Analysis requires both project and candidate WAV hashes.');
    if (scan && !issues.some((i) => i.severity === 'pending' || i.severity === 'error')) {
      measurements = await compareAudio(input.analysis, project, scan, input.tempoMap);
      for (const reason of measurements.failures)
        issues.push({ severity: 'error', code: 'analysis', reason });
      for (const reason of measurements.warnings)
        issues.push({ severity: 'review', code: 'inconclusive', reason });
    }
  }
  for (const [k, s] of scans) {
    try {
      if ((await stamp(s.path)) !== s.stamp) throw new PendingWave('File changed during pass.');
    } catch {
      issues.push({
        severity: 'pending',
        code: 'changed',
        file: byFile.get(k)!.file,
        reason: 'File changed during pass. Retry.',
      });
    }
  }
  if (hash(await readSavedBuffer(projectPath)) !== projectHash)
    throw Error('Project changed during verification.');
  const tracking = expected.find((e) => e.role === 'tracking'),
    mastered = expected.find((e) => e.role === 'mastered');
  let envelopeCorrelation: number | undefined;
  if (tracking && mastered) {
    const a = scans.get(key(tracking.file)),
      b = scans.get(key(mastered.file));
    if (a && b && a.metrics.sampleRate === b.metrics.sampleRate && a.width === b.width) {
      const n = Math.min(a.peaks.length, b.peaks.length);
      let x = 0,
        y = 0,
        xy = 0,
        xx = 0,
        yy = 0;
      for (let i = 0; i < n; i++) {
        const u = a.peaks[i],
          v = b.peaks[i];
        x += u;
        y += v;
        xy += u * v;
        xx += u * u;
        yy += v * v;
      }
      const denom = Math.sqrt((n * xx - x * x) * (n * yy - y * y));
      if (denom > 0) {
        envelopeCorrelation = (n * xy - x * y) / denom;
        if (envelopeCorrelation < 0.4)
          issues.push({
            severity: 'review',
            code: 'reference-envelope',
            file: mastered.file,
            reason:
              'Low peak-envelope correlation with the tracking mix. Check project version, timing and mastering.',
          });
      }
    }
  }
  const status = issues.some((i) => i.severity === 'error')
    ? 'fail'
    : issues.some((i) => i.severity === 'pending')
      ? 'pending'
      : issues.some((i) => i.severity === 'review')
        ? 'review'
        : 'pass';
  // A replayable, revision-bound contract for packaging. Do not issue one
  // for an incomplete verification or accept the previous report on trust.
  const manifest: VerifyOptions | undefined =
    status === 'pass' || status === 'review'
      ? {
          ...input,
          renderDir: root,
          projectHash,
          expected: expected.map((e) => ({ ...e, sha256: scans.get(key(e.file))!.metrics.sha256 })),
        }
      : undefined;
  return {
    status,
    manifest,
    projectHash,
    pass,
    frames,
    sampleRate,
    missing,
    unexpected,
    issues,
    files,
    comparison,
    focus,
    cueChecks,
    measurements,
    envelopeCorrelation,
    disabledEffects,
    importTogether: plan.importTogether,
    instrumentation: [...sources.values()].map(({ events, ...s }) => ({
      ...s,
      enabledEvents: events.length,
      printed: channels.has(s.channelId),
    })),
  };
}
