import { join, isAbsolute, resolve } from 'node:path';
import { stat, readFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { AutomationEdit } from '../project/automation-edit.js';
import { stageRender } from '../project/stage-render.js';
import { freshDirectory, save, json, fileHash } from '../project/files.js';
import { verifyRenderSet } from './verify.js';
import { type NativeHost, windowsHost } from './fl-windows.js';
import { readSavedProject } from '../project/saved-project.js';
import { timeline, instruments } from '../project/arrangement.js';

export type Batch = {
  outputDir: string;
  jobs: {
    projectPath: string;
    mode: 'mix' | 'preMaster';
    float32?: boolean;
    sampleRate?: number;
    frames?: number;
    sampleRoots?: string[];
    projectHash?: string;
    automation?: AutomationEdit;
  }[];
  timeoutSeconds?: number;
  retries?: number;
};
type Progress = {
  state: string;
  index: number;
  attempt: number;
  pid?: number;
  bytes?: number;
  detail?: string;
};
const active = new Map<string, Progress>();
let running = false;
async function size(file: string) {
  try {
    return (await stat(file)).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
}

export async function runBatch(batch: Batch, host: NativeHost, notify: (p: Progress) => void = () => {}) {
  const { jobs, outputDir } = batch;
  await freshDirectory(outputDir);
  const before = await host.snapshot();
  await save(join(outputDir, 'Preferences.json'), json(before));
  let restoreFailed = false;
  if (before.processes.length)
    throw Error(
      'An FL Studio instance is already open. Finish or save the session before starting a native batch. No render was launched.'
    );
  const results: Array<{
    index: number;
    attempt: number;
    label: string;
    status: string;
    detail: string;
    exitCode?: number;
    report?: Awaited<ReturnType<typeof verifyRenderSet>>;
    automation?: Awaited<ReturnType<typeof stageRender>>['automation'];
  }> = [];
  try {
    for (const [index, job] of jobs.entries()) {
      let previousHash = job.projectHash;
      for (let attempt = 0; attempt <= (batch.retries ?? 0); attempt++) {
        const label = 'job-' + (index + 1) + '-attempt-' + (attempt + 1);
        const directory = join(outputDir, label);
        const progress = (state: string, fields: Partial<Progress> = {}) =>
          notify({ state, index, attempt, ...fields });
        progress('staging');
        let status = 'failed',
          detail = '',
          report,
          automation,
          exitCode;
        try {
          const stage = await stageRender({ ...job, outputDir: directory });
          if (
            job.automation &&
            (before.values.InputFXBox !== '1' ||
              before.values.MasterFXBox !== '1' ||
              (before.values.BatchBox !== '0' && !job.float32))
          )
            throw Error('Check native insert, master and single-output settings before printing automation.');
          if (previousHash && previousHash !== stage.sourceHash)
            throw Error('Project changed between render attempts.');
          previousHash = stage.sourceHash;
          automation = stage.automation;
          const output = join(directory, 'Session.wav');
          if ((await readdir(directory)).some((n) => /^Session(_.*)?\.wav$/i.test(n)))
            throw Error('Sample and output names conflict.');
          progress('launching');
          if ((await host.snapshot()).processes.length)
            throw Error('Native host busy. Keep existing sessions open and retry when FL is idle.');
          try {
            if (job.float32) await host.configureFloat(before);
            exitCode = await host.render(stage.path, 1000 * (batch.timeoutSeconds ?? 900), async (pid) => {
              progress('rendering', { pid, bytes: await size(output) });
            });
          } finally {
            if (job.float32)
              try {
                await host.restore(before);
              } catch (error) {
                restoreFailed = true;
                throw error;
              }
          }
          if (exitCode !== 0) throw Error('FL exited with code ' + exitCode);
          progress('verifying');
          for (let i = 0; i < 5 && !(await size(output)); i++) await delay(400);
          if (!(await size(output)))
            throw Error(
              'FL exited without the expected WAV. Check native export preferences, output path and host readiness.'
            );
          report = await verifyRenderSet({
            projectPath: stage.path,
            projectHash: stage.projectHash,
            renderDir: directory,
            pass: 'mix',
            sampleRate: job.sampleRate,
            frames: job.frames,
            expected: [{ file: 'Session.wav', role: job.mode === 'mix' ? 'mastered' : 'nativePreMaster' }],
          });
          if (job.automation?.focus && report.manifest) {
            report = await verifyRenderSet({
              ...report.manifest,
              focusProof: { sourcePath: job.projectPath, automation: job.automation },
            });
          }
          // Collected sampler WAVs are inputs, not discovered outputs.
          const p = await readSavedProject(stage.path);
          const inputs = new Set([...p.channels.values()].map((c) => c.samplePath));
          report.unexpected = report.unexpected.filter((f) => !inputs.has(f));
          if (report.unexpected.length) throw Error('Unexpected split outputs. Check the native settings.');
          const clock = timeline(p);
          const m = report.files[0].metrics;
          if (!m || report.status === 'fail' || report.status === 'pending')
            throw Error('WAV verification failed. See attempt report.');
          if (job.float32 && (!m.float || m.bits !== 32))
            throw Error('FL ignored the requested float format.');
          const last = [...instruments(p).values()].reduce(
            (v, s) => Math.max(v, s.events.at(-1)?.tick ?? 0),
            0
          );
          if (
            !clock.warnings.length &&
            (m.frames <= clock.seconds(last) * m.sampleRate ||
              m.frames + 1 < Math.floor(clock.seconds(clock.endTick) * m.sampleRate))
          )
            throw Error('Render shorter than the saved arrangement. Confirm song mode and tail.');
          if ((await fileHash(job.projectPath)) !== stage.sourceHash) throw Error('Source revision changed.');
          status = report.status;
        } catch (error) {
          detail = String(error);
        }
        const result = {
          index,
          attempt,
          label,
          status,
          detail,
          exitCode,
          report: status === 'failed' && report ? { ...report, manifest: undefined } : report,
          automation,
        };
        await save(join(outputDir, label + '.json'), json(result));
        results.push(result);
        progress(status, { detail });
        if (restoreFailed) throw Error('Stopped batch after preference restore failure. ' + detail);
        if (status !== 'failed') break;
      }
    }
  } finally {
    await host.restore(before);
    await save(join(outputDir, 'Restored.json'), json({ verified: true }));
  }
  const complete = jobs.every((_, i) => results.some((r) => r.index === i && r.status !== 'failed'));
  const summary = {
    state: complete ? (results.some((r) => r.status === 'review') ? 'review' : 'complete') : 'failed',
    preferencesVerified: true,
    attempts: results.map(({ report, ...r }) => ({ ...r, sha256: report?.files[0]?.metrics?.sha256 })),
  };
  await save(join(outputDir, 'Batch.json'), json(summary));
  return summary;
}
export async function startBatch(batch: Batch) {
  if (running) throw Error('A native render batch is already running.');
  running = true;
  try {
    if (!isAbsolute(batch.outputDir)) throw Error('Supply a fresh absolute batch directory.');
    batch.outputDir = resolve(batch.outputDir);
    const host = await windowsHost();
    if ((await host.snapshot()).processes.length)
      throw Error(
        'FL Studio is already running. Save and close it before CLI rendering, or use stage_render_project for a native GUI export.'
      );
    active.set(batch.outputDir, { state: 'starting', index: 0, attempt: 0 });
    void runBatch(batch, host, (p) => active.set(batch.outputDir, p))
      .then(() => active.delete(batch.outputDir))
      .catch((error) =>
        active.set(batch.outputDir, { state: 'blocked', index: 0, attempt: 0, detail: String(error) })
      )
      .finally(() => {
        running = false;
      });
    return {
      outputDir: batch.outputDir,
      state: 'starting',
      next: 'Poll check_render_batch with outputDir. Keep this server running.',
    };
  } catch (e) {
    running = false;
    throw e;
  }
}
export async function batchStatus(outputDir: string) {
  if (!isAbsolute(outputDir)) throw Error('Use the absolute batch directory.');
  outputDir = resolve(outputDir);
  const live = active.get(outputDir);
  if (live) return live;
  const entries = await readdir(outputDir);
  if (entries.includes('Batch.json'))
    return JSON.parse(await readFile(join(outputDir, 'Batch.json'), 'utf8'));
  return {
    state: 'interrupted',
    preferencesVerified: entries.includes('Restored.json'),
    receipts: entries.filter((e) => /^job-\d+-attempt-\d+\.json$/.test(e)),
    next: 'Check host and preferences. Recheck completed passes with verify_render_set and queue only unfinished jobs in a fresh directory.',
  };
}
