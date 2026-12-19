import { createWriteStream, constants } from 'node:fs';
import { copyFile, link, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { openPromise } from 'yauzl';
import { digest, fileHash, save } from './files.js';

async function names(root: string, prefix = ''): Promise<string[]> {
  const result: string[] = [];
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    const name = prefix + item.name;
    if (item.isDirectory()) result.push(...(await names(root, name + '/')));
    else if (item.isFile()) result.push(name);
    else throw Error('Refusing links or special files in archive.');
  }
  return result.sort();
}
export async function verifyZip(path: string, checks: Map<string, string>) {
  const zip = await openPromise(path, { lazyEntries: true, autoClose: false, strictFileNames: true });
  try {
    const seen = new Set<string>();
    for await (const entry of zip.eachEntry()) {
      const key = entry.fileName;
      if (seen.has(key.toLowerCase()) || !checks.has(key))
        throw Error('Unexpected or duplicate ZIP entry: ' + key);
      seen.add(key.toLowerCase());
      if ((await digest(await zip.openReadStreamPromise(entry))) !== checks.get(key))
        throw Error('ZIP SHA-256 mismatch: ' + key);
    }
    if (seen.size !== checks.size) throw Error('Missing ZIP entries.');
  } finally {
    zip.close();
  }
}

export async function archive(root: string, output: string) {
  const checks = new Map<string, string>();
  for (const file of await names(root)) checks.set(file, await fileHash(join(root, file)));
  const manifest = join(root, 'SHA256.txt');
  await save(manifest, [...checks].map(([file, h]) => h + '  ' + file + '\n').join(''));
  checks.set('SHA256.txt', await fileHash(manifest));
  const zip = new ZipFile(),
    partial = output + '.partial';
  const sink = createWriteStream(partial, { flags: 'wx' });
  zip.on('error', (error) => sink.destroy(error));
  const done = pipeline(zip.outputStream, sink);
  for (const name of checks.keys()) zip.addFile(join(root, name), name, { compressionLevel: 2 });
  zip.end();
  await done;
  await verifyZip(partial, checks);
  const sha256 = await fileHash(partial);
  try {
    await link(partial, output);
  } catch (e) {
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    await copyFile(partial, output, constants.COPYFILE_EXCL);
    if ((await fileHash(output)) !== sha256) throw Error('Published ZIP mismatch.');
  }
  await unlink(partial);
  return { archive: output, sha256, entries: checks.size };
}
