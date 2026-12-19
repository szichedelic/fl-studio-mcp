import { z } from 'zod';
import { join, resolve, isAbsolute } from 'node:path';
import { readFile, stat, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isDeepStrictEqual } from 'node:util';
import { freshDirectory, hash, json, relativeWav, save, fileHash } from '../project/files.js';
import { id, sha256, pin } from '../project/conflicts.js';
import { readSavedProject, type SavedProject } from '../project/saved-project.js';
import { timeline } from '../project/arrangement.js';
import { planStems } from '../project/stems.js';
import { verifyRenderSet, type VerifyOptions } from './verify.js';

const wav = z
  .string()
  .min(1)
  .max(240)
  .refine((f) => {
    try {
      return !/[\\/]/.test(f) && relativeWav(f) === f;
    } catch {
      return false;
    }
  }, 'Use a plain WAV filename.');
const spec = z
  .object({
    master: wav,
    files: z
      .array(z.object({ file: wav, channelId: id.optional(), insertId: id.optional() }).strict())
      .min(1)
      .max(256),
    sampleRate: z.number().int().min(8000).max(384000),
    frames: z.number().int().positive().optional(),
    thresholdDb: z.number().min(-180).max(-30).optional(),
  })
  .strict();
export const splitRequest = spec.extend({ sourceHash: sha256 });
export const splitCheck = z
  .object({
    receiptHash: sha256,
    sourceHash: sha256,
    stagedHash: sha256,
    samePassAndGain: z.literal(true),
    writerClosed: z.literal(true),
  })
  .strict();
const receipt = z.object({
  sourcePath: z.string(),
  stagedHash: sha256,
  mode: z.enum(['individual', 'wetPreMaster']),
  split: splitRequest,
  created: z.number(),
  map: z.array(
    z.object({
      file: wav,
      originalId: id,
      stagedInsertId: id,
      role: z.enum(['audible', 'bus', 'return', 'passage']),
    })
  ),
});

function assignments(p: SavedProject, s: SavedProject, mode: string, o: z.infer<typeof splitRequest>) {
  pin(p, o.sourceHash);
  if (!['individual', 'wetPreMaster'].includes(mode))
    throw Error('Use individual or wetPreMaster for a native split.');
  if (
    !isDeepStrictEqual(p.patterns, s.patterns) ||
    !isDeepStrictEqual(p.arrangement, s.arrangement) ||
    !s.mixer[0] ||
    s.mixer[0].effects.length ||
    [...s.links.values()].flat().some((t) => t >>> 22 === 0x1c0)
  )
    throw Error('Invalid staged arrangement or non-neutral master.');
  const individual = mode === 'individual',
    plan = planStems(p);
  const required = new Set(individual ? plan.individual.map((c) => c.channelId) : plan.importTogether);
  const names = new Set([o.master.toLowerCase()]),
    used = new Set<number>();
  const map = o.files.map(({ channelId, insertId, file }) => {
    const originalId = individual ? channelId : insertId;
    if (
      originalId === undefined ||
      (individual ? insertId : channelId) !== undefined ||
      !required.delete(originalId) ||
      names.has(file.toLowerCase())
    )
      throw Error('Unexpected, ambiguous or duplicate split assignment.');
    names.add(file.toLowerCase());
    const stagedInsertId = individual ? s.channels.get(originalId)?.insert : originalId;
    if (!stagedInsertId || used.has(stagedInsertId) || !s.mixer[stagedInsertId]?.routes.includes(0))
      throw Error('Missing or ambiguous master route.');
    used.add(stagedInsertId);
    const passage = individual ? undefined : plan.passages.find((m) => m.printInsertId === originalId);
    const role = individual
      ? 'audible'
      : passage
        ? 'passage'
        : plan.buses.includes(originalId)
          ? 'bus'
          : plan.returns.includes(originalId)
            ? 'return'
            : 'audible';
    return { file, originalId: passage?.sourceInsertId ?? originalId, stagedInsertId, role };
  });
  if (required.size) throw Error('Missing required split IDs ' + [...required].join(', '));
  return map;
}
export async function prepareSplit(
  outputDir: string,
  sourcePath: string,
  mode: string,
  o: z.infer<typeof splitRequest>
) {
  const p = await readSavedProject(sourcePath),
    s = await readSavedProject(join(outputDir, 'Session.flp'));
  const map = assignments(p, s, mode, o);
  const renderDir = join(outputDir, 'Splits');
  await freshDirectory(renderDir);
  const data = Buffer.from(
    json({ sourcePath, mode, split: o, stagedHash: s.sha256, created: Date.now(), map })
  );
  await save(join(outputDir, 'Split.json'), data);
  return {
    renderDir,
    map,
    master: o.master,
    sourceHash: p.sha256,
    stagedHash: s.sha256,
    receiptHash: hash(data),
    state: 'waiting-for-splits',
    next: 'Manually export all listed splits and the neutral master in one native pass at unity. Close the writer before check_render_batch.',
  };
}

// A stable RIFF size alone cannot rule out a writer that still holds the file.
async function writersClosed(paths: string[]) {
  if (process.platform !== 'win32') return true;
  const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmd =
    "$ErrorActionPreference='Stop';foreach($p in ($env:FL_SPLITS | ConvertFrom-Json)){[IO.File]::Open($p,'Open','Read','None').Dispose()}";
  for (let i = 0; i < paths.length; i += 16) {
    try {
      await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        windowsHide: true,
        timeout: 20000,
        env: { ...process.env, FL_SPLITS: JSON.stringify(paths.slice(i, i + 16)) },
      });
    } catch {
      return false;
    }
  }
  return true;
}
export async function checkSplit(outputDir: string, o: z.infer<typeof splitCheck>) {
  if (!isAbsolute(outputDir)) throw Error('Use the absolute stage directory.');
  splitCheck.parse(o);
  const bytes = await readFile(join(outputDir, 'Split.json'));
  if (hash(bytes) !== o.receiptHash) throw Error('Split receipt hash mismatch.');
  const r = receipt.parse(JSON.parse(bytes.toString('utf8')));
  const p = await readSavedProject(r.sourcePath),
    s = await readSavedProject(join(outputDir, 'Session.flp'));
  pin(p, o.sourceHash);
  pin(s, o.stagedHash);
  pin(s, r.stagedHash);
  if (!isDeepStrictEqual(r.map, assignments(p, s, r.mode, r.split)))
    throw Error('Split assignments changed.');
  const renderDir = join(outputDir, 'Splits');
  if ((await realpath(renderDir)) !== join(await realpath(outputDir), 'Splits'))
    throw Error('Replaced split directory.');
  const expected: VerifyOptions['expected'] = r.map.map((m) => ({
    file: m.file,
    role: m.role,
    ...(r.mode === 'individual' ? { channelId: m.originalId } : { insertId: m.stagedInsertId }),
  }));
  expected.push({ file: r.split.master, role: 'nativePreMaster' });
  const progress = await Promise.all(
    expected.map(async (e) => {
      const path = join(renderDir, e.file);
      try {
        const info = await stat(path);
        if (!info.isFile() || info.mtimeMs + 2 < r.created) throw Error('Stale split ' + e.file);
        return { ...e, bytes: info.size };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        return { ...e, bytes: 0 };
      }
    })
  );
  if (progress.some((e) => !e.bytes)) return { state: 'waiting-for-splits', progress, map: r.map };
  const paths = expected.map((e) => join(renderDir, e.file));
  if (!(await writersClosed(paths)))
    return { state: 'pending', progress, reason: 'WAV lock or exclusive read check unavailable.' };
  const report = await verifyRenderSet({
    pass: r.mode === 'individual' ? 'selection' : 'wet',
    projectPath: r.sourcePath,
    projectHash: o.sourceHash,
    renderDir,
    expected,
    sampleRate: r.split.sampleRate,
    frames: r.split.frames,
    nullTest: {
      reference: r.split.master,
      sum: r.map.map((m) => m.file),
      thresholdDb: r.split.thresholdDb,
      samePassAndGain: true,
    },
  });
  if ((await fileHash(s.path)) !== s.sha256 || (await fileHash(p.path)) !== p.sha256)
    throw Error('Project changed while checking splits.');
  const clock = timeline(s);
  const short =
    !!report.frames && report.frames < Math.floor(clock.seconds(clock.endTick) * r.split.sampleRate);
  if (short)
    report.issues.push({
      severity: 'error',
      code: 'short-pass',
      reason: 'Split ends before the complete staged arrangement.',
    });
  if (report.unexpected.length)
    report.issues.push({
      severity: 'error',
      code: 'unassigned-split',
      reason: 'Unexpected WAV in split directory.',
    });
  if (report.files.some((f) => f.metrics?.peak === 0))
    report.issues.push({
      severity: 'error',
      code: 'silent-split',
      reason: 'A mapped stem contains no signal.',
    });
  if (
    short ||
    report.unexpected.length ||
    report.files.some((f) => f.metrics?.peak === 0) ||
    !report.comparison?.pass ||
    !report.manifest
  )
    return {
      state: report.issues.some((i) => i.severity === 'pending') ? 'pending' : 'failed',
      progress,
      report: {
        ...report,
        status: report.issues.some((i) => i.severity === 'pending') ? 'pending' : 'fail',
        manifest: undefined,
      },
    };
  const master = report.files.at(-1)!.metrics!;
  return {
    state: report.status === 'review' ? 'review' : 'complete',
    progress,
    master: { file: r.split.master, sha256: master.sha256 },
    map: r.map,
    report,
    receipt: { ...o, manifest: report.manifest },
  };
}
