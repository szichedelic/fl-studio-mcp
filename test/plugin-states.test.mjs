import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import * as zlib from 'node:zlib';
import { Encoder } from 'cbor-x';
import { exportStates } from '../dist/project/plugin-states.js';
import { fixture, event, project, dword, textEvent, channel } from './fixtures.mjs';

function tagged(entries) {
  return Buffer.concat([
    dword(1),
    ...entries.flatMap(([tag, data]) => [dword(tag), dword(data.length), dword(0), data]),
  ]);
}
function wrapper(id, state) {
  return [...channel(id), textEvent(201, 'Fruity Wrapper'), event(212, Buffer.alloc(52)), event(213, state)];
}
test('preserves VST3 chunks, Purity bank bytes and unknown wrappers without loading binaries', async (t) => {
  const comp = Buffer.from([2, 3, 4, 5]),
    ctrl = Buffer.from([7, 8]);
  const vst = tagged([
    [52, Buffer.alloc(16, 7)],
    [
      53,
      tagged([
        [3, comp],
        [2, ctrl],
      ]),
    ],
    [54, Buffer.from('Synthetic')],
  ]);
  const chunk = Buffer.alloc(23);
  chunk.writeUInt32LE(2, 9);
  chunk[21] = 17;
  const bank = tagged([
    [51, Buffer.from('RCXL')],
    [53, chunk],
    [54, Buffer.from('Purity')],
  ]);
  const bytes = project(...wrapper(1, vst), ...wrapper(2, bank), ...wrapper(3, Buffer.alloc(11)));
  const { dir } = await fixture(t, bytes);
  const states = await exportStates(bytes, dir);
  assert.equal(states.length, 3);
  const result = await readFile(join(dir, states[0].files[1]));
  assert.equal(result.toString('ascii', 0, 4), 'VST3');
  assert.deepEqual(result.subarray(48, 54), Buffer.concat([comp, ctrl]));
  const fxb = await readFile(join(dir, states[1].files[1]));
  assert.equal(fxb.toString('ascii', 16, 20), 'LXCR');
  assert.deepEqual(fxb.subarray(160), chunk.subarray(21));
  assert.ok(states[2].warning);
  assert.equal(states[2].files.length, 1);
});
test(
  'Serum 2 conversion merges controller-only fields and checks the decompressed state',
  { skip: !zlib.zstdCompressSync },
  async (t) => {
    const codec = new Encoder({ useRecords: false });
    function pack(data) {
      const raw = codec.encode(data);
      return Buffer.concat([
        Buffer.from('XferJson\0'),
        dword(2),
        dword(0),
        Buffer.from('{}'),
        dword(raw.length),
        dword(2),
        zlib.zstdCompressSync(raw),
      ]);
    }
    const wrapperState = tagged([
      [52, Buffer.alloc(16)],
      [54, Buffer.from('Serum2')],
      [
        53,
        tagged([
          [3, pack({ component: 'not a preset', part: { a: 1 } })],
          [2, pack({ part: { a: 5, b: 10 } })],
        ]),
      ],
    ]);
    const b = project(...wrapper(1, wrapperState));
    const { dir } = await fixture(t, b);
    const [row] = await exportStates(b, dir);
    assert.equal(row.warning, undefined);
    const preset = await readFile(join(dir, row.files[2]));
    const size = preset.readUInt32LE(9);
    assert.deepEqual(codec.decode(zlib.zstdDecompressSync(preset.subarray(25 + size))), {
      fileType: 'SerumPreset',
      part: { a: 1, b: 10 },
    });
  }
);
