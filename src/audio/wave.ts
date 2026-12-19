import { open, stat, type FileHandle } from 'node:fs/promises';
import { fileHash } from '../project/files.js';

export class PendingWave extends Error {}
export const db = (x: number) => (x === 0 ? null : Math.round(2000 * Math.log10(x)) / 100);
const block = 32768;
async function read(file: FileHandle, position: number, size: number) {
  const data = Buffer.allocUnsafe(size);
  for (let pos = 0; pos < size;) {
    const { bytesRead } = await file.read(data, pos, size - pos, position + pos);
    if (!bytesRead) throw new PendingWave('Incomplete WAV. Wait for the writer to finish.');
    pos += bytesRead;
  }
  return data;
}
export async function stamp(path: string) {
  const s = await stat(path, { bigint: true });
  if (!s.isFile()) throw Error('Expected a regular file.');
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
}
async function header(file: FileHandle) {
  const { size } = await file.stat();
  const h = await read(file, 0, 12);
  if (h.toString('ascii', 0, 4) !== 'RIFF' || h.toString('ascii', 8) !== 'WAVE')
    throw Error('Expected RIFF/WAVE (RF64 not supported).');
  if (h.readUInt32LE(4) + 8 !== size)
    throw new PendingWave('Unfinalized RIFF size. Retry after export or reprint if truncated.');
  let format = 0,
    channels = 0,
    sampleRate = 0,
    bits = 0,
    align = 0,
    offset = 0,
    length = 0;
  for (let pos = 12, count = 0; pos < size;) {
    if (++count > 10000) throw Error('Too many RIFF chunks.');
    const head = await read(file, pos, 8),
      id = head.toString('ascii', 0, 4),
      n = head.readUInt32LE(4);
    pos += 8;
    if (pos + n > size) throw new PendingWave('RIFF chunk extends past EOF.');
    if (id === 'fmt ') {
      if (n < 16 || format) throw Error('Invalid WAV format chunk.');
      const fmt = await read(file, pos, Math.min(n, 40));
      format = fmt.readUInt16LE();
      channels = fmt.readUInt16LE(2);
      sampleRate = fmt.readUInt32LE(4);
      align = fmt.readUInt16LE(12);
      bits = fmt.readUInt16LE(14);
      if (format === 65534) {
        if (
          n < 40 ||
          fmt.toString('hex', 28, 40) !== '00001000800000aa00389b71' ||
          fmt.readUInt16LE(18) !== bits
        )
          throw Error('Unsupported extensible WAV format.');
        format = fmt.readUInt32LE(24);
      }
      if (
        !channels ||
        channels > 32 ||
        sampleRate < 1000 ||
        sampleRate > 768000 ||
        align !== (channels * bits) / 8 ||
        !((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && [32, 64].includes(bits)))
      )
        throw Error('Unsupported PCM or floating-point format.');
    }
    if (id === 'data') {
      if (offset) throw Error('Multiple WAV data chunks.');
      offset = pos;
      length = n;
    }
    pos += n + (n % 2);
  }
  if (!format || !length || length % align) throw new PendingWave('Empty or unfinished WAV data.');
  return { sampleRate, channels, bits, float: format === 3, frames: length / align, offset, align };
}
async function reader(path: string) {
  const before = await stamp(path);
  const file = await open(path, 'r');
  try {
    const info = await header(file);
    const { channels, bits, float, frames, offset, align } = info;
    const scale = 2 ** (bits - 1);
    async function samples(start: number, limit = block) {
      const count = Math.min(block, limit, frames - start);
      const b = await read(file, offset + start * align, count * align);
      const out = new Float64Array(count * channels);
      for (let j = 0, k = 0; j < out.length; j++, k += bits / 8) {
        if (float) out[j] = bits === 32 ? b.readFloatLE(k) : b.readDoubleLE(k);
        else if (bits === 24) out[j] = ((b[k] << 8) | (b[k + 1] << 16) | (b[k + 2] << 24)) / 2147483648;
        else out[j] = (bits === 8 ? b[k] - 128 : bits === 16 ? b.readInt16LE(k) : b.readInt32LE(k)) / scale;
      }
      return out;
    }
    async function check() {
      if ((await stamp(path)) !== before) throw new PendingWave('WAV changed during analysis.');
    }
    return { info, samples, check, close: () => file.close(), before };
  } catch (error) {
    await file.close();
    throw error;
  }
}
export async function scanWave(path: string) {
  const r = await reader(path);
  try {
    const { sampleRate, frames, float, channels, bits } = r.info;
    const posRail = 1 - 2 ** (1 - bits);
    const width = Math.max(Math.round(sampleRate / 100), Math.ceil(frames / 2_000_000));
    const peaks = new Float64Array(Math.ceil(frames / width));
    let peak = 0,
      squares = 0,
      first: number | null = null,
      last: number | null = null,
      rails = 0,
      invalid = 0,
      firstRail: number | undefined,
      lastRail: number | undefined;
    for (let pos = 0; pos < frames; pos += block) {
      const values = await r.samples(pos);
      for (let i = 0; i < values.length;) {
        const frame = pos + Math.floor(i / channels);
        let level = 0;
        for (let ch = 0; ch < channels; ch++) {
          const v = values[i++];
          if (!Number.isFinite(v) || !Number.isFinite(v * v)) {
            invalid++;
            continue;
          }
          if (!float && (v >= posRail || v <= -1)) {
            rails++;
            firstRail ??= frame;
            lastRail = frame;
          }
          level = Math.max(level, Math.abs(v));
          squares += v * v;
        }
        if (level > 0) {
          first ??= frame;
          last = frame;
        }
        peak = Math.max(peak, level);
        const bin = Math.floor(frame / width);
        if (level > peaks[bin]) peaks[bin] = level;
      }
    }
    const sha256 = await fileHash(path);
    await r.check();
    return {
      path,
      stamp: r.before,
      peaks,
      width,
      metrics: {
        sampleRate,
        channels,
        frames,
        bits,
        float,
        first,
        last,
        peak,
        peakDb: db(peak),
        rmsDb: db(Math.sqrt(squares / (frames * channels))),
        rails,
        firstRail,
        lastRail,
        invalid,
        sha256,
      },
    };
  } finally {
    await r.close();
  }
}
export type Scan = Awaited<ReturnType<typeof scanWave>>;

// Read a bounded interval from the same file identity as a completed scan.
export async function samplesIn(scan: Scan, start: number, end: number) {
  const { frames, channels } = scan.metrics;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end > frames ||
    start >= end ||
    (end - start) * channels > 64000000
  )
    throw Error('WAV interval out of bounds or too large. Use a shorter window.');
  const r = await reader(scan.path);
  try {
    if (r.before !== scan.stamp) throw new PendingWave('WAV changed since verification.');
    const out = new Float32Array((end - start) * channels);
    for (let i = start; i < end; i += block) out.set(await r.samples(i, end - i), (i - start) * channels);
    await r.check();
    return out;
  } finally {
    await r.close();
  }
}
// Independent second pass, compensated by ONE explicitly supplied common gain only.
// Never time-shift, normalize, match or fit the reference to the stems.
export async function nullTest(stems: Scan[], reference: Scan, gainDb: number, thresholdDb: number) {
  if (!stems.length || stems.length > 256) throw Error('Provide 1–256 distinct summands.');
  const { frames, channels, sampleRate } = reference.metrics;
  const files: Awaited<ReturnType<typeof reader>>[] = [];
  try {
    for (const s of [reference, ...stems]) {
      const m = s.metrics;
      if (m.frames !== frames || m.channels !== channels || m.sampleRate !== sampleRate || m.invalid)
        throw Error('Null test requires finite, sample-aligned files with matching formats.');
      const f = await reader(s.path);
      files.push(f);
      if (f.before !== s.stamp) throw new PendingWave('Source changed before null test.');
    }
    const gain = 10 ** (gainDb / 20);
    let peak = 0,
      squares = 0,
      peakFrame = 0,
      firstMismatch: number | undefined;
    const windows: { startFrame: number; peak: number; peakDb: number | null }[] = [];
    const span = Math.max(sampleRate, Math.ceil(frames / 10000));
    const tolerance = 10 ** (thresholdDb / 20);
    for (let pos = 0; pos < frames; pos += block) {
      const diff = await files[0].samples(pos);
      for (let i = 1; i < files.length; i++) {
        const part = await files[i].samples(pos);
        for (let j = 0; j < part.length; j++) diff[j] -= part[j] * gain;
      }
      for (let j = 0; j < diff.length; j++) {
        const v = Math.abs(diff[j]);
        squares += v * v;
        const startFrame = Math.floor((pos + Math.floor(j / channels)) / span) * span;
        if (windows.at(-1)?.startFrame !== startFrame) windows.push({ startFrame, peak: 0, peakDb: null });
        const w = windows[windows.length - 1];
        if (v > w.peak) w.peak = v;
        if (v > peak) {
          peak = v;
          peakFrame = pos + Math.floor(j / channels);
        }
        if (v > tolerance) firstMismatch ??= pos + Math.floor(j / channels);
      }
    }
    for (const f of files) await f.check();
    return {
      pass: peak <= tolerance,
      windows: windows.map((w) => ({ ...w, peakDb: db(w.peak) })),
      peak,
      peakDb: db(peak),
      peakFrame,
      firstMismatch,
      rmsDb: db(Math.sqrt(squares / (frames * channels))),
      gainDb,
      thresholdDb,
    };
  } finally {
    await Promise.all(files.map((f) => f.close()));
  }
}
