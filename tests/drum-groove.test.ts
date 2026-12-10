import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { editSavedDrumGroove } from '../src/project/edit-drum-groove.ts';
import { readSavedProject } from '../src/project/saved-project.ts';

function event(id: number, bytes: Buffer) {
  let n = bytes.length;
  const prefix = [id];
  if (id >= 192) {
    while (n >= 128) { prefix.push((n % 128) | 128); n = Math.floor(n / 128); }
    prefix.push(n);
  }
  return Buffer.concat([Buffer.from(prefix), bytes]);
}

function fixture(notes: [number, number][], bpm: number, sample: string) {
  const tempo = Buffer.alloc(4);
  tempo.writeUInt32LE(bpm * 1000);
  const records = notes.map(([tick, velocity]) => {
    const record = Buffer.alloc(24);
    record.writeUInt32LE(tick);
    record.writeUInt32LE(12, 8);
    record[12] = 60;
    record[21] = velocity;
    return record;
  });
  const clip = Buffer.alloc(80);
  clip.writeUInt16LE(20480, 4);
  clip.writeUInt16LE(20481, 6);
  clip.writeUInt32LE(96, 8);
  clip.writeUInt16LE(499, 12);
  const body = Buffer.concat([
    event(199, Buffer.from('25.1.5\0')), event(156, tempo), event(65, Buffer.from([1, 0])),
    event(224, Buffer.concat(records)), event(64, Buffer.alloc(2)), event(21, Buffer.alloc(1)),
    event(203, Buffer.from('Kick\0', 'utf16le')), event(196, Buffer.from(sample + '\0', 'utf16le')),
    event(99, Buffer.alloc(2)), event(233, clip),
  ]);
  const header = Buffer.alloc(22);
  header.write('FLhd'); header.writeUInt32LE(6, 4); header.writeUInt16LE(1, 10);
  header.writeUInt16LE(96, 12); header.write('FLdt', 14); header.writeUInt32LE(body.length, 18);
  return Buffer.concat([header, body]);
}

test('transfer performance, preserve a downbeat, and publish one complete copy under concurrent calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-drum-test-'));
  try {
    const referencePath = join(dir, 'ref.flp'), targetPath = join(dir, 'target.flp'), outputPath = join(dir, 'edit.flp');
    const source = fixture([[2, 95], [28, 65]], 112, 'reference.wav');
    const target = fixture([[0, 100], [24, 100]], 160, 'original.wav');
    await Promise.all([writeFile(referencePath, source), writeFile(targetPath, target), writeFile(join(dir, 'reference.wav'), '')]);
    const options = { referencePath, targetPath, outputPath, mappings: [{
      source: 0, target: 0, timingAmount: 1, velocityAmount: 1, maxShiftMs: 12, anchorEveryBeats: 4,
    }] };
    const writes = await Promise.allSettled([editSavedDrumGroove(options), editSavedDrumGroove(options)]);
    assert.equal(writes.filter(result => result.status === 'fulfilled').length, 1,
      writes.filter(result => result.status === 'rejected').map(result => result.reason.message).join('\n'));
    const edit = await readSavedProject(outputPath);
    assert.equal(edit.bpm, 160);
    assert.equal(edit.channels.get(0).samplePath, join(dir, 'reference.wav'));
    assert.deepEqual(edit.patterns.get(1).notes.map(n => [n.tick, n.velocity]), [[0, 95], [27, 65]]);
    assert.deepEqual(await readFile(targetPath), target);
    assert.deepEqual(await readFile(referencePath), source);
    assert.ok(!(await readdir(dir)).some(file => file.endsWith('.tmp')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
