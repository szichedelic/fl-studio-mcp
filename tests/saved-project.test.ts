import assert from 'node:assert/strict';
import { test } from 'vitest';
import { reportSavedProject } from '../src/project/project-report.ts';
import { parseSavedProject } from '../src/project/saved-project.ts';

function event(id: number, data: Buffer) {
  assert.ok(id < 192 || data.length < 128);
  const header = id >= 192 ? Buffer.from([id, data.length]) : Buffer.from([id]);
  return Buffer.concat([header, data]);
}

function word(value: number) {
  const data = Buffer.alloc(2);
  data.writeUInt16LE(value);
  return data;
}

function note(tick: number, velocity: number) {
  const data = Buffer.alloc(24);
  data.writeUInt32LE(tick);
  data.writeUInt16LE(3, 6);
  data.writeUInt32LE(24, 8);
  data.writeUInt16LE(60, 12);
  data[21] = velocity;
  return data;
}

function clip(tick: number, start: number, length: number, width = 32) {
  const data = Buffer.alloc(width);
  data.writeUInt32LE(tick);
  data.writeUInt16LE(20480, 4);
  data.writeUInt16LE(20481, 6);
  data.writeUInt32LE(length, 8);
  data.writeUInt16LE(499, 12);
  data.writeInt32LE(start, 24);
  return data;
}

function project(...events: Buffer[]) {
  const body = Buffer.concat([event(199, Buffer.from('25.1.5.4976\0')), ...events]);
  const header = Buffer.alloc(22);
  header.write('FLhd');
  header.writeUInt32LE(6, 4);
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(96, 12);
  header.write('FLdt', 14);
  header.writeUInt32LE(body.length, 18);
  return Buffer.concat([header, body]);
}

test('counts repeated and trimmed note placements from the active arrangement', () => {
  const saved = parseSavedProject(project(
    event(65, word(1)), event(224, Buffer.concat([note(0, 68), note(25, 102)])),
    event(64, word(3)), event(203, Buffer.from('Test Kick\0', 'utf16le')),
    event(99, word(0)), event(233, clip(0, 0, 96)),
    event(99, word(1)), event(233, Buffer.concat([clip(96, 0, 96, 60), clip(192, 24, 48, 60)])),
    event(100, word(1)),
  ), 'fixture.flp');

  const report = reportSavedProject(saved, { scope: 'drums', includeDetails: true });
  assert.equal(report.arrangement.id, 1);
  assert.deepEqual(report.channels[0].examples.map(value => value.tick), [96, 121, 193]);
  assert.equal(report.drums[0].distinctVelocities, 2);
  assert.equal(report.drums[0].onSixteenthGridPct, 33.33);

  const trimmed = reportSavedProject(saved, { scope: 'drums', includeDetails: true, startBeat: 2, endBeat: 3 });
  assert.deepEqual(trimmed.channels[0].examples.map(value => value.tick), [193]);
  assert.equal(trimmed.drums[0].velocityMin, 102);
});

test('rejects a truncated FLP and an unrecognized playlist layout', () => {
  const valid = project(event(99, word(0)), event(233, clip(0, 0, 96, 80)));
  assert.equal(parseSavedProject(valid, 'fixture.flp').arrangement.clips.length, 1);
  assert.throws(() => parseSavedProject(valid.subarray(0, -1), 'fixture.flp'), /data length/);
  const bad = project(event(99, word(0)), event(233, Buffer.alloc(32)));
  assert.throws(() => parseSavedProject(bad, 'fixture.flp'), /playlist clip layout/);
});
