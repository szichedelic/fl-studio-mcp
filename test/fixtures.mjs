import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { event, textEvent, word, assemble } from '../dist/project/flp-copy.js';
import { controlId } from '../dist/project/stems.js';
export { event, textEvent, word, controlId };
export const byte = (id, value) => event(id, Buffer.from([value]));
export function dword(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}
export function project(...events) {
  const h = Buffer.alloc(22);
  h.write('FLhd');
  h.writeUInt32LE(6, 4);
  h.writeUInt16LE(96, 12);
  h.write('FLdt', 14);
  return assemble(h, [event(199, Buffer.from('25.1.5\0')), event(156, dword(120000)), ...events]);
}
export const channel = (id, insert = 1, enabled = true) => [
  event(64, word(id)),
  byte(0, +enabled),
  event(104, word(insert)),
  textEvent(203, 'Part ' + id),
];
export function note(tick = 0, ch = 3, len = 24, key = 60, vel = 92) {
  const b = Buffer.alloc(24);
  b.writeUInt32LE(tick);
  b.writeUInt16LE(ch, 6);
  b.writeUInt32LE(len, 8);
  b.writeUInt16LE(key, 12);
  b[21] = vel;
  return b;
}
export function clip(tick = 0, start = 0, length = 96, item = 20481, track = 1, muted = false) {
  const b = Buffer.alloc(32);
  b.writeUInt32LE(tick);
  b.writeUInt16LE(20480, 4);
  b.writeUInt16LE(item, 6);
  b.writeUInt32LE(length, 8);
  b.writeUInt16LE(500 - track, 12);
  b.writeUInt16LE(muted ? 0x2000 : 0, 18);
  b.writeInt32LE(start, 24);
  return b;
}
export function control(key, value) {
  return Buffer.concat([dword(0), dword(key), dword(value)]);
}
export function mixer(routes, values = [], fx = false) {
  return [
    event(103, word(routes.length)),
    ...routes.flatMap((targets, i) => [
      byte(42, 0),
      event(236, Buffer.concat([dword(0), dword(12), dword(0)])),
      ...(i === 0 && fx
        ? [textEvent(201, 'Test FX'), event(212, Buffer.alloc(16)), event(213, Buffer.from('FX'))]
        : []),
      event(98, word(0)),
      event(235, Buffer.from(routes.map((_, j) => +targets.includes(j)))),
      event(147, dword(i ? 0xffffffff : 2)),
    ]),
    event(225, Buffer.concat(values)),
  ];
}
export function basic() {
  return project(
    ...channel(3),
    ...channel(4, 2, false),
    event(65, word(1)),
    event(224, Buffer.concat([note(), note(48, 4)])),
    event(99, word(0)),
    event(233, clip()),
    ...mixer([[], [0], [0], []], [control(controlId(0, 0x1f00), 0)], true)
  );
}
export async function fixture(t, body = basic()) {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-synth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const projectPath = join(dir, 'test.flp');
  await writeFile(projectPath, body);
  return { dir, renderDir: dir, projectPath };
}
export function wave(value = 0.1, frames = 4000, bits = 16, float = false) {
  const width = bits / 8,
    rate = 8000;
  const b = Buffer.alloc(44 + frames * width);
  b.write('RIFF');
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(float ? 3 : 1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * width, 28);
  b.writeUInt16LE(width, 32);
  b.writeUInt16LE(bits, 34);
  b.write('data', 36);
  b.writeUInt32LE(frames * width, 40);
  for (let i = 0; i < frames; i++) {
    const v = typeof value === 'function' ? value(i) : value;
    if (float) b.writeFloatLE(v, 44 + i * width);
    else b.writeIntLE(Math.round(v * 2 ** (bits - 1)), 44 + i * width, width);
  }
  return b;
}

export function curve(id, target, points) {
  const data = Buffer.alloc(21 + 24 * points.length);
  data.writeUInt32LE(points.length, 17);
  let last = 0;
  points.forEach(([tick, value, shape = 0], i) => {
    data.writeDoubleLE((tick - last) / 96, 21 + i * 24);
    last = tick;
    data.writeDoubleLE(value, 29 + i * 24);
    data.writeUInt32LE(shape, 41 + i * 24);
  });
  return [
    ...channel(id),
    event(234, data),
    event(227, Buffer.concat([dword(id << 16), dword(0), dword(target)])),
  ];
}

export function stereo(frames, fn, rate = 48000) {
  const b = wave(0, frames * 2, 32, true);
  b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 8, 28);
  b.writeUInt16LE(8, 32);
  for (let i = 0; i < frames; i++)
    for (let c = 0; c < 2; c++) b.writeFloatLE(fn(i / rate, c, i), 44 + i * 8 + c * 4);
  return b;
}
