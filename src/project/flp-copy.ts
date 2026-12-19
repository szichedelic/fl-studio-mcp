import { constants } from 'node:fs';
import { copyFile, mkdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileHash, hash, safeName, save } from './files.js';
import { parseSavedProject, readEvents, readSavedBuffer } from './saved-project.js';

export function event(id: number, data: Buffer) {
  let length = data.length;
  const bytes = [id];
  if (id >= 192) {
    do {
      bytes.push((length & 127) | (length >= 128 ? 128 : 0));
      length >>>= 7;
    } while (length);
  } else if (length !== 1 << (id >>> 6)) throw Error('Wrong fixed event size.');
  return Buffer.concat([Buffer.from(bytes), data]);
}
export const textEvent = (id: number, s: string) => event(id, Buffer.from(s + '\0', 'utf16le'));
export function word(n: number) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
export function assemble(header: Buffer, body: Buffer[]) {
  const b = Buffer.concat([header.subarray(0, 22), ...body]);
  b.writeUInt32LE(b.length - 22, 18);
  return b;
}
export const decode = (data: Buffer) => data.toString('utf16le').replace(/\0+$/, '');
const sampleTypes = /^\.(wav|wave|aif|aiff|flac|mp3|ogg|wv|ds|au|snd|wma|m4a|opus)$/i;
async function resolveMedia(ref: string, projectPath: string, roots: string[]) {
  const local = ref.replaceAll('\\', '/');
  const direct = resolve(dirname(projectPath), local);
  let chosen: string | undefined;
  for (const path of [direct, ...roots.map((root) => join(root, basename(local)))])
    try {
      const actual = await realpath(path);
      if (!sampleTypes.test(extname(actual)) || !(await stat(actual)).isFile())
        throw Error('Unsupported sample ' + ref);
      if (path === direct) return actual;
      if (chosen && (await fileHash(chosen)) !== (await fileHash(actual)))
        throw Error('Multiple fallback samples differ: ' + ref);
      chosen = actual;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  if (chosen) return chosen;
  throw Error('Missing sample: ' + ref + '. Supply sample directories with sampleRoots.');
}
export async function collectProject(buffer: Buffer, projectPath: string, dir: string, roots: string[] = []) {
  if (roots.some((r) => !isAbsolute(r))) throw Error('Use absolute sampleRoots.');
  await mkdir(dir, { recursive: true });
  const refs = new Map<string, string>(),
    content = new Map<string, string>(),
    used = new Set<string>();
  const chunks: Buffer[] = [];
  const samples: { file: string; sha256: string }[] = [];
  for (const { id, data, raw } of readEvents(buffer)) {
    if (id !== 196 || !decode(data)) {
      chunks.push(raw);
      continue;
    }
    const ref = decode(data);
    if (!refs.has(ref)) {
      const path = await resolveMedia(ref, projectPath, roots);
      const sha256 = await fileHash(path);
      if (!content.has(sha256)) {
        const ext = extname(path),
          stem = safeName(basename(path, ext));
        let file = stem + ext;
        if (used.has(file.toLowerCase()) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(file))
          file = sha256.slice(0, 16) + '-' + file;
        if (used.has(file.toLowerCase())) throw Error('Sample name collision.');
        used.add(file.toLowerCase());
        content.set(sha256, file);
        await copyFile(path, join(dir, file), constants.COPYFILE_EXCL);
        if ((await fileHash(join(dir, file))) !== sha256) throw Error('Sample changed during collection.');
        samples.push({ file, sha256 });
      }
      refs.set(ref, content.get(sha256)!);
    }
    chunks.push(textEvent(196, refs.get(ref)!));
  }
  const path = join(dir, 'Session.flp');
  await save(path, assemble(buffer, chunks));
  const written = await readSavedBuffer(path),
    p = parseSavedProject(written, path),
    before = parseSavedProject(buffer, projectPath);
  const events = [...readEvents(written)];
  if (
    events.length !== chunks.length ||
    events.some(
      ({ id, data, raw }, i) =>
        !raw.equals(chunks[i]) || (id === 196 && decode(data) && !used.has(decode(data).toLowerCase()))
    ) ||
    !isDeepStrictEqual(
      [p.patterns, p.arrangement, p.links, p.mixer, p.mixerValues],
      [before.patterns, before.arrangement, before.links, before.mixer, before.mixerValues]
    )
  )
    throw Error('Portable FLP failed event or arrangement readback.');
  return { path, projectHash: hash(written), references: refs.size, samples };
}
