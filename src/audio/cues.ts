import { transform } from './dynamics.js';
import { resolve, dirname } from 'node:path';
import { z } from 'zod';
import { id, tick, sha256 } from '../project/conflicts.js';
import type { SavedProject } from '../project/saved-project.js';
import type { timeline } from '../project/arrangement.js';
import { samplesIn, scanWave, stamp, type Scan } from './wave.js';

export const cue = z
  .object({
    channelId: id,
    sourceHash: sha256,
    onsetTick: tick,
    playbackRatio: z.number().positive().finite(),
    repeatTicks: tick.positive().optional(),
    repeats: z.number().int().min(0).max(8).optional(),
    toleranceFrames: z.number().int().min(0).max(2048),
    sides: z
      .array(z.enum(['left', 'right', 'either']))
      .max(9)
      .optional(),
  })
  .strict();

// Normalized correlation across the local search region, with a second
// regularized matched filter to reduce the influence of pitched backing.
function correlate(template: Float32Array, signal: Float32Array, channels: number, ch: number, rate: number) {
  const n = template.length,
    frames = signal.length / channels,
    offsets = frames - n + 1;
  const N = 2 ** Math.ceil(Math.log2(frames)),
    fft = transform(N);
  const a = new Float64Array(N),
    b = new Float64Array(N),
    x = new Float64Array(N),
    y = new Float64Array(N);
  const weighted = new Float64Array(N),
    imag = new Float64Array(N),
    scores = new Float64Array(offsets);
  const sample = (i: number) => signal[i * channels + ch];
  let tx = 0,
    xx = 0,
    ty = 0,
    yy = 0;
  for (let j = 0; j < frames; j++) {
    x[j] = sample(j);
    if (j < n) {
      a[j] = template[j];
      tx += a[j];
      xx += a[j] ** 2;
      ty += x[j];
      yy += x[j] ** 2;
    }
  }
  fft(a, b);
  fft(x, y);
  let maxPower = 0;
  for (let i = 0; i < N; i++) maxPower = Math.max(maxPower, a[i] ** 2 + b[i] ** 2);
  for (let i = 0; i < N; i++) {
    const real = x[i] * a[i] + y[i] * b[i],
      im = y[i] * a[i] - x[i] * b[i];
    x[i] = real;
    y[i] = im;
    const hz = (Math.min(i, N - i) * rate) / N;
    if (hz >= 120 && hz <= 3000 && maxPower > 0) {
      const scale = 1 / (a[i] ** 2 + b[i] ** 2 + 0.0006 * maxPower);
      weighted[i] = real * scale;
      imag[i] = im * scale;
    }
  }
  fft(x, y, true);
  fft(weighted, imag, true);
  const norm = xx - (tx * tx) / n;
  let peak = 0,
    index = 0,
    secondary = 0,
    total = 0;
  for (let i = 0; i < offsets; i++) {
    if (i) {
      const v = sample(i - 1),
        u = sample(i + n - 1);
      ty += u - v;
      yy += u * u - v * v;
    }
    const d = norm * (yy - (ty * ty) / n);
    scores[i] = d > 1e-15 ? Math.min(1, Math.max(-1, (x[i] - (tx * ty) / n) / Math.sqrt(d))) : 0;
    if (scores[i] > scores[index]) index = i;
    if (weighted[i] > weighted[peak]) peak = i;
    total += weighted[i] ** 2;
  }
  const exclude = Math.max(12, Math.round(rate * 0.001));
  let control = 0;
  for (let i = 0; i < offsets; i++) {
    if (Math.abs(i - index) > exclude) control = Math.max(control, scores[i]);
    if (Math.abs(i - peak) > exclude) secondary = Math.max(secondary, weighted[i]);
  }
  const prominence = total > 0 ? weighted[peak] / Math.sqrt(total / offsets) : 0;
  const separation = weighted[peak] > 0 ? 1 - secondary / weighted[peak] : 0;
  const direct = scores[index] >= 0.45 && scores[index] - control >= 0.08;
  const distinct = prominence >= 5 && separation >= 0.18 && scores[peak] > 0.04;
  const method = direct ? 'normalized' : distinct ? 'weighted' : 'review';
  return {
    score: scores[index],
    control,
    index: method === 'weighted' ? peak : index,
    normalizedIndex: index,
    weightedIndex: peak,
    weightedScore: scores[peak],
    prominence,
    separation,
    method,
  };
}

export async function checkCue(
  o: z.infer<typeof cue>,
  p: SavedProject,
  render: Scan,
  clock?: ReturnType<typeof timeline>
) {
  const ref = p.channels.get(o.channelId)?.samplePath,
    { channels, sampleRate: rate, frames } = render.metrics;
  const count = 1 + (o.repeats ?? 0);
  if ((count > 1 && !o.repeatTicks) || (o.sides && o.sides.length !== count))
    throw Error('Specify repeat spacing and one side per event.');
  const review = (reason: string) => ({ channel: o.channelId, status: 'review', reason, events: [] });
  if (!ref) return review('Sample unavailable.');
  const path = resolve(dirname(p.path), ref);
  let source;
  try {
    source = await scanWave(path);
  } catch {
    return review('Sample missing or unsupported.');
  }
  if (source.metrics.sha256 !== o.sourceHash) throw Error('Stale cue sample hash.');
  if (!clock || clock.warnings.length) return review('Timing unresolved.');
  const ratio = o.playbackRatio,
    step = (ratio * source.metrics.sampleRate) / rate;
  if (ratio < 0.5 || ratio > 2 || channels > 2 || source.metrics.channels > 2 || source.metrics.invalid)
    return review('Unsupported time stretch or channel layout.');
  const n = Math.min(Math.round(rate * 0.55), 32768, Math.floor((source.metrics.frames - 1) / step));
  if (n < 128) return review('Template too short.');
  const data = await samplesIn(source, 0, Math.floor((n - 1) * step) + 2);
  const templates = [0, 1].map((side) =>
    Float32Array.from({ length: n }, (_, i) => {
      const j = Math.floor(i * step),
        c = source.metrics.channels,
        k = j * c + (side % c);
      return data[k] + (data[k + c] - data[k]) * (i * step - j);
    })
  );
  const events = [];
  const radius = Math.max(2 * o.toleranceFrames, Math.min(2048, Math.ceil(rate * 0.025)));
  for (let repeat = 0; repeat < count; repeat++) {
    const tick = o.onsetTick + repeat * (o.repeatTicks ?? 0),
      expectedFrame = Math.round(clock.seconds(tick) * rate);
    const start = Math.max(0, expectedFrame - radius),
      end = Math.min(frames, expectedFrame + radius + n);
    if (end - start < n) {
      events.push({ repeat, tick, expectedFrame, status: 'out-of-range' });
      continue;
    }
    const window = await samplesIn(render, start, end);
    const sides = templates.slice(0, channels).map((template, c) => {
      const { index, weightedIndex, normalizedIndex, ...scores } = correlate(
        template,
        window,
        channels,
        c,
        rate
      );
      return {
        side: c ? 'right' : 'left',
        frame: start + index,
        weightedFrame: start + weightedIndex,
        normalizedFrame: start + normalizedIndex,
        ...scores,
      };
    });
    const strength = (s: (typeof sides)[number]) =>
      s.method === 'normalized' ? 100 + s.score : s.method === 'weighted' ? 1 + s.prominence : s.score;
    const best = sides.reduce((a, b) => (strength(a) >= strength(b) ? a : b)),
      offsetFrames = best.frame - expectedFrame;
    const intended = o.sides?.[repeat];
    const status =
      best.method === 'review'
        ? best.score < 0.25
          ? 'missing-or-masked'
          : 'ambiguous'
        : Math.abs(offsetFrames) > o.toleranceFrames
          ? 'mistimed'
          : intended && intended !== 'either' && intended !== best.side
            ? 'wrong-side'
            : 'match';
    events.push({
      repeat,
      tick,
      expectedFrame,
      offsetFrames,
      offsetMs: (1000 * offsetFrames) / rate,
      side: best.side,
      sides,
      status,
    });
  }
  if ((await stamp(source.path)) !== source.stamp) throw Error('Cue source changed during analysis.');
  return {
    channel: o.channelId,
    status: events.every((e) => e.status === 'match') ? 'pass' : 'review',
    events,
  };
}
