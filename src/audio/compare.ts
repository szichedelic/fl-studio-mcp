import { z } from 'zod';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { inside, fileHash } from '../project/files.js';
import { sha256, tick, pin } from '../project/conflicts.js';
import { release, releases } from '../project/effects.js';
import { readSavedProject, type SavedProject } from '../project/saved-project.js';
import { sectionMap } from '../project/midi-export.js';
import { samplesIn, scanWave, stamp, type Scan } from './wave.js';
import { bandMeter, loudness, powerDb, quantile } from './dynamics.js';
import type { Tempo } from '../project/arrangement.js';

const hz = z.number().positive().finite();
export const analysis = z
  .object({
    reference: z
      .object({
        projectPath: z.string(),
        projectHash: sha256,
        renderDir: z.string(),
        file: z.string(),
        sha256,
        tempoMap: z
          .array(z.object({ tick, bpm: hz }))
          .min(1)
          .optional(),
      })
      .strict(),
    candidateFile: z.string(),
    kind: z.enum(['full', 'isolated']),
    windows: z
      .array(
        z
          .object({
            name: z.string(),
            startTick: tick.optional(),
            endTick: tick.optional(),
            startBar: tick.positive().optional(),
            endBar: tick.positive().optional(),
            referenceStartTick: tick.optional(),
          })
          .strict()
      )
      .min(1)
      .max(64),
    protectedHz: z.tuple([hz, hz]).optional(),
    maxLossDb: z.number().nonnegative().optional(),
    floorDb: z.number().min(-150).max(0).optional(),
    anchors: z.array(z.object({ tick, hz })).min(2).max(4096).optional(),
    minSweepDb: z.number().finite().optional(),
    releases: z.array(release).max(256).optional(),
    allowDifferentTails: z.boolean().optional(),
  })
  .strict();
type Analysis = z.infer<typeof analysis>;
type MapInfo = ReturnType<typeof sectionMap>;
function range(w: Analysis['windows'][number], m: MapInfo) {
  const bar = (bar?: number) => (bar ? m.bars[bar - 1]?.tick : undefined);
  const start = w.startTick ?? bar(w.startBar),
    end = w.endTick ?? bar(w.endBar);
  if (
    start === undefined ||
    end === undefined ||
    end <= start ||
    end > m.clock.endTick ||
    (w.startBar !== undefined) !== (w.endBar !== undefined) ||
    (w.startTick !== undefined) !== (w.endTick !== undefined) ||
    (w.startBar !== undefined && w.startTick !== undefined)
  )
    throw Error('Choose a valid half-open tick or bar window.');
  return { start, end };
}
async function tail(s: Scan) {
  const { frames, sampleRate } = s.metrics;
  const data = await samplesIn(s, Math.max(0, frames - Math.round(sampleRate / 2)), frames);
  return { frames, rmsDb: powerDb(data.reduce((acc, x) => acc + x * x, 0) / data.length) };
}
export async function compareAudio(o: Analysis, project: SavedProject, candidate: Scan, tempoMap?: Tempo[]) {
  const r = o.reference,
    source = await readSavedProject(r.projectPath);
  pin(source, r.projectHash);
  if (!isAbsolute(r.renderDir)) throw Error('Use an absolute reference directory.');
  const ref = await scanWave(await inside(await realpath(r.renderDir), r.file));
  if (ref.metrics.sha256 !== r.sha256) throw Error('Stale reference WAV hash.');
  const rate = candidate.metrics.sampleRate;
  if (
    source.ppq !== project.ppq ||
    rate < 8000 ||
    rate > 192000 ||
    [ref, candidate].some(
      (s) => s.metrics.channels !== 2 || s.metrics.invalid || s.metrics.rails || s.metrics.sampleRate !== rate
    ) ||
    (!o.allowDifferentTails && ref.metrics.frames !== candidate.metrics.frames)
  )
    throw Error('Analysis requires aligned, clean, equal-rate stereo renders and matching PPQ.');
  const checks = releases(project, o.releases ?? []),
    warnings: string[] = [],
    failures: string[] = [];
  for (const c of checks)
    if (c.status !== 'pass')
      (c.status === 'unknown' ? warnings : failures).push(
        'Release ' + c.expected.channel + ' at tick ' + c.expected.tick + ' ' + c.status
      );
  const [lo, hi] = o.protectedHz ?? [35, 110],
    anchors = o.anchors;
  if (
    lo >= hi ||
    hi >= rate / 2 ||
    anchors?.some((a, i) => a.hz * 1.17 >= rate / 2 || (i && a.tick <= anchors[i - 1].tick))
  )
    throw Error('Invalid frequency range or unordered trajectory.');
  if (o.minSweepDb !== undefined && !anchors) throw Error('Supply frequency anchors for a sweep test.');
  const results = [];
  const tails = { reference: await tail(ref), candidate: await tail(candidate) };
  if ((!source.bpm && !r.tempoMap) || (!project.bpm && !tempoMap)) warnings.push('Unresolved tempo.');
  else {
    const a = sectionMap(source, rate, r.tempoMap),
      b = sectionMap(project, rate, tempoMap);
    const protectedMeter = bandMeter(rate, 0.2),
      sweepMeter = bandMeter(rate, 0.1);
    const frequencies = anchors?.map((k) => ({ sec: b.clock.seconds(k.tick), hz: k.hz }));
    function center(sec: number) {
      if (!frequencies || sec < frequencies[0].sec) return;
      const i = frequencies.findIndex((k) => k.sec >= sec);
      if (i < 0) return;
      const y = frequencies[i],
        x = frequencies[i - 1];
      return x ? x.hz + ((y.hz - x.hz) * (sec - x.sec)) / (y.sec - x.sec) : y.hz;
    }
    const floor = o.floorDb ?? -85;
    warnings.push(...a.clock.warnings, ...b.clock.warnings);
    if (!warnings.some((s) => /tempo/i.test(s)))
      for (const w of o.windows) {
        const { start, end } = range(w, b),
          src = w.referenceStartTick ?? start;
        const shift = src - start,
          base = b.clock.seconds(start),
          origin = a.clock.seconds(src);
        const boundaries = [
          end,
          ...b.clock.changes.map((k) => k.tick),
          ...a.clock.changes.map((k) => k.tick - shift),
        ];
        if (
          end + shift > a.clock.endTick ||
          boundaries.some(
            (t) =>
              t > start &&
              t <= end &&
              Math.abs(a.clock.seconds(t + shift) - origin - (b.clock.seconds(t) - base)) * rate > 0.5
          )
        )
          throw Error('Time maps do not align.');
        const frames = Math.round((b.clock.seconds(end) - base) * rate),
          i = Math.round(origin * rate),
          j = Math.round(base * rate);
        const x = await samplesIn(ref, i, i + frames),
          y = await samplesIn(candidate, j, j + frames);
        function measure(m: ReturnType<typeof bandMeter>, moving: boolean) {
          const step = Math.round(m.size / 5),
            values: number[] = [];
          let worst = Infinity,
            largest = -Infinity,
            worstSec = 0,
            largestSec = 0,
            input = 0,
            output = 0;
          for (let pos = 0; pos + m.size <= frames; pos += step) {
            const sec = base + (pos + m.size / 2) / rate,
              hz = moving ? center(sec) : 0;
            if (hz === undefined) continue;
            const low = moving ? hz * 0.85 : lo,
              high = moving ? hz * 1.17 : hi;
            const u = m.power(x, pos, low, high);
            if (powerDb(u) < floor) continue;
            const v = m.power(y, pos, low, high),
              db = powerDb(v) - powerDb(u);
            input += u;
            output += v;
            values.push(db);
            if (db < worst) {
              worst = db;
              worstSec = sec;
            }
            if (db > largest) {
              largest = db;
              largestSec = sec;
            }
          }
          if (!values.length) {
            warnings.push(w.name + (moving ? ' sweep' : ' low band') + ' has no usable reference frames.');
            return null;
          }
          return {
            count: values.length,
            deltaDb: powerDb(output) - powerDb(input),
            medianDb: quantile(values, 0.5)!,
            p90Db: quantile(values, 0.9),
            largestDb: largest,
            largestSec,
            worstDb: worst,
            worstSec,
          };
        }
        const low = measure(protectedMeter, false),
          sweep = anchors ? measure(sweepMeter, true) : undefined;
        if (low && o.maxLossDb !== undefined && low.worstDb < -o.maxLossDb)
          failures.push(w.name + ' low-band loss at ' + low.worstSec + ' s');
        if (sweep && o.minSweepDb !== undefined && sweep.medianDb < o.minSweepDb)
          failures.push(w.name + ' insufficient moving contrast');
        results.push({
          name: w.name,
          start,
          end,
          low,
          sweep,
          loudness: { reference: loudness(x, rate), candidate: loudness(y, rate) },
        });
      }
  }
  if ((await stamp(ref.path)) !== ref.stamp || (await fileHash(source.path)) !== source.sha256)
    throw Error('Reference changed during analysis.');
  return {
    kind: o.kind,
    status: failures.length ? 'fail' : warnings.length ? 'unknown' : 'pass',
    failures,
    warnings,
    checks,
    tails,
    windows: results,
  };
}
