import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, dirname } from 'node:path';

export const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
export async function digest(stream: AsyncIterable<Buffer>) {
  const h = createHash('sha256');
  for await (const b of stream) h.update(b);
  return h.digest('hex');
}
export const fileHash = (path: string) => digest(createReadStream(path));
export function safeName(name: string) {
  return (
    name
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .slice(0, 85)
      .trim()
      .replace(/[. ]+$/, '') || 'Untitled'
  );
}
export function relativeWav(file: string) {
  if (
    !/\.wav$/i.test(file) ||
    file.split(/[\\/]/).some((s) => !s || s === '.' || s === '..' || /[:\x00-\x1f]|[. ]$/.test(s))
  )
    throw Error('Expected a relative WAV filename inside the render directory.');
  return file.replaceAll('\\', '/');
}
export async function inside(root: string, file: string) {
  const resolved = await realpath(join(root, relativeWav(file)));
  const rel = relative(root, resolved);
  if (isAbsolute(rel) || rel.split(/[\\/]/)[0] === '..')
    throw Error('File resolves outside render directory.');
  return resolved;
}
export async function freshDirectory(path: string) {
  if (!isAbsolute(path)) throw Error('Choose an absolute, unused output directory.');
  await mkdir(dirname(path), { recursive: true });
  await mkdir(path);
}
export async function save(path: string, data: string | Buffer) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, { flag: 'wx' });
}
export const json = (data: unknown) => JSON.stringify(data, null, 2) + '\n';
