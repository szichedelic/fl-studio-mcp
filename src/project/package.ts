import { join, basename } from 'node:path';
import { constants } from 'node:fs';
import { mkdir, copyFile, realpath } from 'node:fs/promises';
import { hash, save, freshDirectory, inside, fileHash, json, safeName } from './files.js';
import { readSavedBuffer, parseSavedProject } from './saved-project.js';
import { verifyRenderSet, type VerifyOptions } from '../audio/verify.js';
import { planStems, automation } from './stems.js';
import { collectProject } from './flp-copy.js';
import { writeArrangement } from './midi-export.js';
import { exportStates } from './plugin-states.js';
import { archive } from './archive.js';

export interface PackageOptions {
  outputDir: string;
  manifest: VerifyOptions;
  sampleRoots?: string[];
  includeStates?: boolean;
  acceptReview?: boolean;
}
export async function packageSession(o: PackageOptions) {
  const { manifest, outputDir } = o;
  if (
    !manifest.renderDir ||
    manifest.pass !== 'session' ||
    manifest.requireAligned === false ||
    !manifest.nullTest ||
    !manifest.expected.some((e) => e.role === 'tracking') ||
    !manifest.expected.some((e) => e.role === 'mastered')
  )
    throw Error(
      'Supply an aligned session manifest with explicit renderDir, tracking mix, mastered reference and import-set null test.'
    );
  const checked = await verifyRenderSet(manifest);
  if (
    !checked.comparison?.pass ||
    ['fail', 'pending'].includes(checked.status) ||
    (checked.status === 'review' && !o.acceptReview)
  ) {
    throw Error(
      'Session not cleared for packaging. Inspect verify_render_set. ' +
        JSON.stringify(checked.issues.slice(0, 8))
    );
  }
  const { projectPath } = manifest;
  const original = await readSavedBuffer(projectPath);
  if (hash(original) !== checked.projectHash) throw Error('Project changed after verification.');
  const project = parseSavedProject(original, projectPath),
    plan = planStems(project);
  const root = join(outputDir, 'Session'),
    renderDir = await realpath(manifest.renderDir);
  await freshDirectory(outputDir);
  const source = join(root, 'FL', 'Original.flp');
  await save(source, original);
  if ((await fileHash(source)) !== checked.projectHash) throw Error('Original FLP copy mismatch.');
  const collected = await collectProject(original, projectPath, join(root, 'FL', 'Collected'), o.sampleRoots);
  const midi = await writeArrangement(project, {
    outputDir: join(root, 'MIDI'),
    sampleRate: checked.sampleRate,
    frames: checked.frames,
    tempoMap: manifest.tempoMap,
  });
  const states = o.includeStates === false ? [] : await exportStates(original, join(root, 'States'));
  const inventory = [];
  for (const e of checked.files) {
    const dir =
      e.role === 'key'
        ? 'Keys - mute'
        : e.role === 'alternative' || e.role === 'muted'
          ? e.channelId !== undefined
            ? 'Individual - mute'
            : 'Alternatives - mute'
          : ['tracking', 'mastered', 'nativePreMaster', 'click'].includes(e.role)
            ? 'Guides - solo'
            : 'Import together';
    const prefix =
      e.channelId !== undefined
        ? 'Channel ' + e.channelId
        : e.insertId !== undefined
          ? 'Insert ' + e.insertId
          : e.role;
    const file = dir + '/' + prefix + ' - ' + safeName(basename(e.file).slice(0, -4)) + '.wav';
    await mkdir(join(root, dir), { recursive: true });
    const target = join(root, file);
    await copyFile(await inside(renderDir, e.file), target, constants.COPYFILE_EXCL);
    if ((await fileHash(target)) !== e.metrics?.sha256)
      throw Error('Audio changed after verification: ' + e.file);
    inventory.push({ ...e, source: e.file, file });
  }
  await save(join(root, 'Audio.json'), json(inventory));
  // Avoid leaking workstation paths from the replay manifest into the guide.
  await save(join(root, 'Verification.json'), json({ ...checked, manifest: undefined }));
  await save(join(root, 'Routing.json'), json(plan));
  await save(join(root, 'FL', 'Automation.json'), json(automation(project)));
  await save(join(root, 'FL', 'Samples.json'), json(collected.samples));
  await save(join(root, 'Plugin recall.json'), json(states));
  const guide = inventory.find((e) => e.role === 'tracking')!;
  await save(
    join(root, 'START HERE.txt'),
    [
      project.title || 'Recording session',
      '',
      'Pro Tools and Logic Pro',
      'Create a ' +
        checked.sampleRate +
        ' Hz session. Import MIDI/Conductor.mid at bar 1 and enable tempo and meter import.',
      'Check markers against MIDI/Sections.csv. Disable automatic stretching, normalization and tempo following for audio.',
      'Place all ' +
        checked.frames +
        '-frame WAVs at the session start. Keep stereo width. Record and consolidate from bar 1.',
      'For tracking, solo ' + guide.file + '. Route MIDI/Click.wav to headphones as needed.',
      'For mixing, mute guides and import only Import together at unity. The mastered reference is for solo listening.',
      plan.guidance,
      'See Routing.json for substitutions, Audio.json for IDs, and Verification.json for findings.',
      'Null reference is ' +
        checked.comparison.kind +
        '. Peak residual ' +
        (checked.comparison.peakDb ?? '-infinity') +
        ' dBFS.',
      'MIDI/Arrangement.mid has ' +
        midi.notes +
        ' notes on ' +
        midi.parts +
        ' parts. Overlaps use extra MIDI channels. Assign instruments separately.',
      'Audio carries slides, automation, plug-in effects and sample performance. MIDI/Parts contains individual alternatives.',
      'Open FL/Collected/Session.flp with adjacent samples. FL/Original.flp retains original machine paths.',
      'Use compatible, licensed plug-ins and libraries. Conversion does not prove AU, AAX or host recall. Check Plugin recall.json.',
      ...midi.warnings,
      ...checked.issues.map((i) => i.severity + ' ' + (i.file ?? '') + ' ' + i.reason),
    ].join('\r\n')
  );
  if (hash(await readSavedBuffer(projectPath)) !== checked.projectHash)
    throw Error('Project changed during collection.');
  const result = await archive(root, join(outputDir, 'Session.zip'));
  const receipt = {
    ...result,
    projectHash: checked.projectHash,
    portableHash: collected.projectHash,
    samples: collected.samples.length,
    notes: midi.notes,
    parts: midi.parts,
    wavs: inventory.length,
    states: states.length,
    conversions: states.flatMap((e) => e.files).length,
    warnings: states.filter((s) => s.warning),
    status: checked.status,
    comparison: checked.comparison,
  };
  await save(join(outputDir, 'Receipt.json'), json(receipt));
  return receipt;
}
