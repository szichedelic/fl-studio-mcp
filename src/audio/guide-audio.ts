import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { save } from '../project/files.js';
import { scanWave, samplesIn } from './wave.js';
import { loudness } from './dynamics.js';
import type { GuideNote } from '../project/guide-score.js';

export type Tone = GuideNote & { from: number; to: number };
export const hertz = (key: number) => 440 * 2 ** ((key - 69) / 12);
export function synth(notes: Tone[], frames: number, rate: number) {
  const out = new Float32Array(frames * 2);
  for (const n of notes) {
    const hz = hertz(n.key);
    if (hz >= 0.45 * rate || n.to > frames || n.to - n.from < 2)
      throw Error('Guide note outside audio range.');
    for (let j = n.from; j < n.to; j++) {
      const env = Math.min(1, (j - n.from) / (0.005 * rate), (n.to - j) / (0.012 * rate));
      out[2 * j] = out[2 * j + 1] =
        ((0.25 * n.velocity) / 127) * env * Math.sin((2 * Math.PI * hz * (j - n.from)) / rate);
    }
  }
  return out;
}

// Measure upward zero-crossing periods on the decoded, isolated tone.
export function pitches(notes: Tone[], audio: Float32Array, rate: number) {
  return notes.map((n) => {
    let first = 0,
      last = 0,
      count = 0;
    for (let i = n.from + Math.ceil(0.006 * rate); i < n.to - 0.013 * rate; i++) {
      const a = audio[2 * i - 2],
        b = audio[2 * i];
      if (a <= 0 && b > 0) {
        last = i - b / (b - a);
        if (!count) first = last;
        count++;
      }
    }
    if (count < 4) return { tick: n.startTick, status: 'review-short-or-unstable' };
    const cents = 1200 * Math.log2(((count - 1) * rate) / (last - first) / hertz(n.key));
    if (Math.abs(cents) > 10) throw Error('Guide pitch mismatch at tick ' + n.startTick);
    return { tick: n.startTick, status: 'pass', cents };
  });
}

// Windowed sinc interpolation at the three fractional phases between samples.
const phases = [0.25, 0.5, 0.75].map((f) => {
  const h = Float64Array.from({ length: 24 }, (_, j) => {
    const x = j - 11 - f;
    return (Math.sin(Math.PI * x) / (Math.PI * x)) * (0.5 + 0.5 * Math.cos((Math.PI * x) / 12));
  });
  const norm = h.reduce((a, b) => a + b, 0);
  return h.map((v) => v / norm);
});
export function truePeak(x: Float32Array) {
  let peak = 0;
  for (let i = 0; i < x.length; i++) {
    peak = Math.max(peak, Math.abs(x[i]));
    for (const h of phases) {
      let y = 0;
      for (let j = 0, k = i - 22; j < 24; j++, k += 2) if (k >= 0 && k < x.length) y += x[k] * h[j];
      peak = Math.max(peak, Math.abs(y));
    }
  }
  return peak;
}
export async function writeStereo(path: string, x: Float32Array, rate: number) {
  const b = Buffer.alloc(44 + x.length * 3);
  b.write('RIFF');
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 6, 28);
  b.writeUInt16LE(6, 32);
  b.writeUInt16LE(24, 34);
  b.write('data', 36);
  b.writeUInt32LE(b.length - 44, 40);
  for (let i = 0; i < x.length; i++) {
    if (!Number.isFinite(x[i]) || Math.abs(x[i]) >= 1) throw Error('Guide clipping or invalid samples.');
    b.writeIntLE(Math.round(x[i] * 8388607), 44 + i * 3, 3);
  }
  await save(path, b);
}
export async function decodePreview(path: string, frames: number, rate: number, mp3 = false) {
  let data: Float32Array;
  if (mp3) {
    const { stdout } = await promisify(execFile)(
      'ffmpeg',
      ['-nostdin', '-v', 'error', '-i', path, '-f', 'f32le', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: frames * 8 + 65536, windowsHide: true }
    );
    if (stdout.length !== frames * 8) throw Error('Decoded MP3 alignment mismatch.');
    data = new Float32Array(stdout.buffer, stdout.byteOffset, frames * 2);
  } else {
    const scan = await scanWave(path),
      m = scan.metrics;
    if (m.frames !== frames || m.channels !== 2 || m.sampleRate !== rate || m.invalid || m.rails)
      throw Error('Guide WAV alignment, rails or samples invalid.');
    data = await samplesIn(scan, 0, frames);
  }
  const peak = truePeak(data);
  if (!Number.isFinite(peak) || peak >= 1) throw Error('Decoded true peak reaches full scale.');
  const metrics = { frames, ...loudness(data, rate), truePeakDb: 20 * Math.log10(peak) };
  return { data, metrics };
}
export async function encodeMp3(wav: string, path: string) {
  await promisify(execFile)(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-n', '-i', wav, '-codec:a', 'libmp3lame', '-q:a', '1', path],
    { windowsHide: true }
  );
}
export function presence(
  decoded: Float32Array,
  band: Float32Array,
  guide: Float32Array,
  gain: number,
  notes: Tone[],
  start = 0
) {
  if (decoded.length + start * 2 > band.length || band.length !== guide.length)
    throw Error('Truncated backing or guide.');
  let minimum = 1,
    tested = 0;
  for (const n of notes) {
    let xx = 0,
      xy = 0,
      yy = 0;
    for (let i = Math.max(start, n.from); i < Math.min(start + decoded.length / 2, n.to); i++) {
      const j = 2 * (i - start),
        x = guide[2 * i],
        y = (decoded[j] + decoded[j + 1]) / gain / 2 - (band[2 * i] + band[2 * i + 1]) / 2;
      xx += x * x;
      xy += x * y;
      yy += y * y;
    }
    if (!xx) continue;
    const score = xy / Math.sqrt(xx * yy);
    if (!(score > 0.75) || xy / xx < 0.5 || xy / xx > 1.5)
      throw Error('Missing or misaligned guide at tick ' + n.startTick);
    minimum = Math.min(minimum, score);
    tested++;
  }
  if (!tested) throw Error('No guide in requested window.');
  return { minimum, tested };
}
