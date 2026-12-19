import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { Encoder } from 'cbor-x';
import { isDeepStrictEqual } from 'node:util';
import { readEvents } from './saved-project.js';
import { assemble, decode, event, textEvent } from './flp-copy.js';
import { save, safeName } from './files.js';

function tags(b: Buffer) {
  const result = new Map<number, Buffer>();
  for (let pos = 4; pos < b.length;) {
    const tag = b.readUInt32LE(pos),
      size = Number(b.readBigUInt64LE(pos + 4));
    pos += 12;
    if (size > b.length - pos || result.has(tag)) throw Error('Unexpected wrapper chunk layout.');
    result.set(tag, b.subarray(pos, pos + size));
    pos += size;
  }
  return result;
}
function vstPreset(id: Buffer, state: Map<number, Buffer>) {
  if (id.length !== 16 || !state.get(3)?.length) throw Error('Missing VST3 class ID or component.');
  const head = Buffer.alloc(48);
  head.write('VST3');
  head.writeUInt32LE(1, 4);
  const uid = Buffer.from(id);
  uid.subarray(0, 4).swap32();
  uid.subarray(4, 8).swap16();
  head.write(uid.toString('hex').toUpperCase(), 8);
  const chunks: Buffer[] = [head],
    index = [Buffer.alloc(8)];
  let pos = 48;
  for (const n of [3, 2]) {
    const b = state.get(n);
    if (!b?.length) continue;
    const row = Buffer.alloc(20);
    row.write(n === 3 ? 'Comp' : 'Cont');
    row.writeBigUInt64LE(BigInt(pos), 4);
    row.writeBigUInt64LE(BigInt(b.length), 12);
    index.push(row);
    chunks.push(b);
    pos += b.length;
  }
  head.writeBigUInt64LE(BigInt(pos), 40);
  index[0].write('List');
  index[0].writeUInt32LE(index.length - 1, 4);
  const preset = Buffer.concat([...chunks, ...index]);
  for (let i = Number(preset.readBigUInt64LE(40)) + 8; i < preset.length; i += 20) {
    const offset = Number(preset.readBigUInt64LE(i + 4)),
      length = Number(preset.readBigUInt64LE(i + 12));
    if (
      !preset
        .subarray(offset, offset + length)
        .equals(state.get(preset.toString('ascii', i, i + 4) === 'Comp' ? 3 : 2)!)
    )
      throw Error('VST3 chunk verification failed.');
  }
  return preset;
}
function purityBank(id: Buffer, state: Buffer) {
  if (id.toString('ascii') !== 'RCXL' || state.length <= 21 || state.readUInt32LE(9) !== state.length - 21)
    throw Error('Unknown Purity bank layout.');
  const header = Buffer.alloc(160);
  header.write('CcnK');
  header.writeUInt32BE(152 + state.length - 21, 4);
  header.write('FBCh', 8);
  header.writeUInt32BE(1, 12);
  header.write('LXCR', 16);
  header.writeUInt32BE(1, 20);
  header.writeUInt32BE(1, 24);
  header.writeUInt32BE(state.length - 21, 156);
  return Buffer.concat([header, state.subarray(21)]);
}
type Dictionary = Record<string, unknown>;
function dict(x: unknown): x is Dictionary {
  return !!x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype;
}
function combine(primary: Dictionary, extra: Dictionary): Dictionary {
  const result = { ...primary };
  for (const [k, v] of Object.entries(extra)) {
    if (['__proto__', 'constructor', 'prototype'].includes(k)) throw Error('Unsupported CBOR key.');
    const old = primary[k];
    if (!Object.hasOwn(primary, k)) result[k] = v;
    else if (dict(old) && dict(v)) result[k] = combine(old, v);
  }
  return result;
}
const codec = new Encoder({
  useRecords: false,
  mapsAsObjects: true,
  variableMapSize: true,
  tagUint8Array: false,
});
function serumData(b: Buffer) {
  if (!zlib.zstdDecompressSync || b.toString('ascii', 0, 9) !== 'XferJson\0')
    throw Error('Serum conversion requires Zstd and XferJson state.');
  const end = 17 + Number(b.readBigUInt64LE(9));
  const meta = JSON.parse(b.toString('utf8', 17, end));
  const length = b.readUInt32LE(end);
  if (!length || length > 64 * 1024 * 1024) throw Error('Invalid Serum state size.');
  const raw = zlib.zstdDecompressSync(b.subarray(end + 8), { maxOutputLength: length });
  const data: unknown = codec.decode(raw);
  if (!dict(data) || !dict(meta) || length !== raw.length) throw Error('Invalid Serum document.');
  return { meta, data, raw };
}
function serumPreset(component: Buffer, controller: Buffer) {
  const a = serumData(component),
    b = serumData(controller);
  const data = combine(a.data, b.data);
  for (const key of ['component', 'modMatrixLocked', 'scalarCurvesLocked']) delete data[key];
  data.fileType = 'SerumPreset';
  const raw = Buffer.from(codec.encode(data));
  const meta = b.meta;
  delete meta.component;
  meta.fileType = 'SerumPreset';
  meta.hash = createHash('md5').update(raw).digest('hex');
  const text = Buffer.from(JSON.stringify(meta)),
    head = Buffer.alloc(17),
    size = Buffer.alloc(8);
  head.write('XferJson');
  head.writeBigUInt64LE(BigInt(text.length), 9);
  size.writeUInt32LE(raw.length);
  size.writeUInt32LE(2, 4);
  const result = Buffer.concat([head, text, size, zlib.zstdCompressSync(raw)]);
  const check = serumData(result);
  if (!check.raw.equals(raw) || !isDeepStrictEqual(check.meta, meta) || !isDeepStrictEqual(check.data, data))
    throw Error('Serum round-trip mismatch.');
  return result;
}
function fst(setup: Buffer, internal: string, label: string, state: Buffer) {
  if (setup.length < 8) throw Error('Unknown FL plugin setup.');
  const header = Buffer.alloc(22);
  header.write('FLhd');
  header.writeUInt32LE(6, 4);
  header.writeUInt16LE(48, 8);
  header.writeUInt16LE(2, 10);
  header.writeUInt16LE(48, 12);
  header.write('FLdt', 14);
  const copy = Buffer.from(setup);
  copy.fill(0, 0, 8);
  return assemble(header, [
    event(199, Buffer.from('11.5.5\0')),
    event(28, Buffer.from([1])),
    textEvent(201, internal),
    event(212, copy),
    textEvent(203, label),
    event(213, state),
  ]);
}
export async function exportStates(buffer: Buffer, dir: string) {
  const entries: { source: string; plugin: string; files: string[]; warning?: string }[] = [];
  let channel = -1,
    insert = -1,
    internal = '',
    label = '',
    setup: Buffer | undefined,
    state: Buffer | undefined;
  async function flush(slot?: number) {
    if (!state) return;
    const blob = state;
    state = undefined;
    const source = slot === undefined ? 'Channel ' + channel : 'Insert ' + insert + ' Slot ' + slot;
    const row: (typeof entries)[number] = { source, plugin: internal, files: [] };
    entries.push(row);
    const put = async (ext: string, data: Buffer) => {
      const file = source + ' - ' + safeName(row.plugin) + '.' + ext;
      const path = join(dir, file);
      await save(path, data);
      if (!(await readFile(path)).equals(data)) throw Error('State readback failed.');
      row.files.push(file);
    };
    if (!setup || !internal || setup.length < 8) {
      row.warning = 'Unknown setup. Retained raw state.';
      await put('bin', blob);
      return;
    }
    const data = fst(setup, internal, label || internal, blob);
    if (![...readEvents(data)].at(-1)?.data.equals(blob)) throw Error('FST state mismatch.');
    await put('fst', data);
    if (internal !== 'Fruity Wrapper') return;
    const converted: [string, Buffer][] = [];
    try {
      const wrapper = tags(blob),
        name = wrapper.get(54)?.toString('utf8').replace(/\0+$/, '');
      if (name) row.plugin = name;
      const chunk = wrapper.get(53);
      if (!chunk) throw Error('No wrapper state.');
      if (name === 'Purity' && wrapper.has(51)) converted.push(['fxb', purityBank(wrapper.get(51)!, chunk)]);
      else if (wrapper.has(52) && !wrapper.has(51)) {
        const parts = tags(chunk);
        converted.push(['vstpreset', vstPreset(wrapper.get(52)!, parts)]);
        if (/^serum\s*2$/i.test(name ?? ''))
          converted.push(['SerumPreset', serumPreset(parts.get(3)!, parts.get(2)!)]);
      } else throw Error('Unrecognized wrapper. Use FST.');
    } catch (error) {
      row.warning = String(error);
    }
    for (const [ext, b] of converted) await put(ext, b);
  }
  for (const { id, data } of readEvents(buffer)) {
    if ([64, 99, 42, 98].includes(id)) {
      await flush(id === 98 ? data.readUInt16LE() : undefined);
      setup = undefined;
      internal = label = '';
      if (id === 64) channel = data.readUInt16LE();
      if (id === 42) insert++;
    }
    if (id === 201) internal = decode(data);
    if (id === 212) setup = data;
    if (id === 203) label = decode(data);
    if (id === 213 && data.length) state = data;
  }
  await flush();
  return entries;
}
