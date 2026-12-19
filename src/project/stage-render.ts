import { automationCopy, type AutomationEdit } from './automation-edit.js';
import { prepareSplit, splitRequest } from '../audio/split.js';
import type { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { assemble, collectProject, event, textEvent, word } from './flp-copy.js';
import { parseSavedProject, readEvents, readSavedBuffer } from './saved-project.js';
import { hash, save, freshDirectory, json, fileHash } from './files.js';
import { controlId, planStems } from './stems.js';

export type RenderMode = 'mix' | 'preMaster' | 'individual' | 'wet' | 'wetPreMaster';
function records(data: Buffer, remap: (id: number) => number | undefined) {
  if (data.length % 12) throw Error('Unknown FL control record format.');
  const chunks = [];
  for (let i = 0; i < data.length; i += 12) {
    const b = Buffer.from(data.subarray(i, i + 12)),
      id = remap(b.readUInt32LE(4));
    if (id !== undefined) {
      b.writeUInt32LE(id, 4);
      chunks.push(b);
    }
  }
  return Buffer.concat(chunks);
}
function fader(id: number, value: number) {
  const b = Buffer.alloc(12);
  b.writeUInt32LE(controlId(id, 0x1fc0), 4);
  b.writeInt32LE(value, 8);
  return b;
}

// FL 25 extended mixer format only. Fail closed on unfamiliar layouts.
export function renderCopy(original: Buffer, mode: RenderMode) {
  const project = parseSavedProject(original, 'input.flp');
  const plan = planStems(project);
  const parts = plan.individual.sort((a, b) => a.insertId - b.insertId || a.channelId - b.channelId);
  const assignments = new Map(parts.map((p, i) => [p.channelId, i + 1]));
  const passages = mode === 'wet' || mode === 'wetPreMaster' ? plan.passages : [];
  const isolated = mode === 'individual',
    pre = mode === 'preMaster' || mode === 'wetPreMaster';
  if (mode === 'mix' || (mode === 'wet' && !passages.length))
    return { buffer: original, assignments: [], passages, removedInitializers: 0 };
  const events = [...readEvents(original)];
  const count = project.mixer.length,
    first = events.findIndex((e) => e.id === 42),
    end = events.findIndex((e) => e.id === 225);
  const last = events.map((e) => e.id).lastIndexOf(42);
  if (
    !project.version.startsWith('25.') ||
    count < 2 ||
    first < 0 ||
    last >= end ||
    events.filter((e) => e.id === 103).length !== 1 ||
    events.find((e) => e.id === 103)!.data.readUInt16LE() !== count ||
    events.filter((e) => e.id === 225).length !== 1 ||
    events.filter((e) => e.id === 236).length !== count ||
    events.filter((e) => e.id === 235).length !== count
  )
    throw Error('Expected FL 25 extended mixer with count, flags and routing records.');
  const template = events.slice(last, end);
  if (
    project.mixer.at(-1)!.effects.length ||
    template.some((e) => [201, 204, 212, 213].includes(e.id)) ||
    project.mixer.at(-1)!.routes.length
  )
    throw Error('Missing clean current-insert template.');
  // The blank current insert has no hardware target. Preserve the project's
  // Master output (147) so a headless launch does not wait on an assignment dialog.
  const masterEnd = events.findIndex((e, i) => i > first && e.id === 42);
  const output = events.slice(first, masterEnd).find((e) => e.id === 147);
  const neutral = template.map((e) => (e.id === 147 && output ? output.raw : e.raw));
  const nextCount = isolated ? parts.length + 2 : count + passages.length;
  if (nextCount > 64 || (isolated && !parts.length))
    throw Error('Supported extended mixer requires 1–62 printable inserts.');
  if (project.eventAutomation) throw Error('Pattern automation cannot be safely remapped.');
  function blank(name: string) {
    return Buffer.concat(
      template.map((e) => {
        if (e.id === 42) return Buffer.concat([e.raw, textEvent(204, name)]);
        if (e.id === 236) return event(236, Buffer.from('000000004c00000000000000', 'hex'));
        if (e.id === 235) return event(235, Buffer.from([1]));
        return e.raw;
      })
    );
  }
  const redirects = new Map(
    passages.map((m) => [
      controlId(m.sourceInsertId, 0x2000),
      controlId(m.sourceInsertId, 0x2000 + m.printInsertId),
    ])
  );
  function remap(id: number) {
    if ((isolated && id >>> 28 === 7) || (pre && id >>> 22 === 0x1c0)) return undefined;
    return redirects.get(id) ?? id;
  }
  const body: Buffer[] = [];
  let channel = -1,
    insert = -1,
    removedInitializers = 0;
  for (const [i, { id, raw, data }] of events.entries()) {
    let next = raw;
    if (id === 64) channel = data.readUInt16LE();
    if (id === 42) insert++;
    if (id === 103) next = event(id, word(nextCount));
    if (id === 216) {
      const retained = records(data, remap);
      removedInitializers += (data.length - retained.length) / 12;
      next = event(id, retained);
    }
    if (id === 227) {
      if (data.length < 12) throw Error('Unrecognized controller link.');
      const target = remap(data.readUInt32LE(8));
      if (target === undefined) continue;
      const copy = Buffer.from(data);
      copy.writeUInt32LE(target, 8);
      next = event(id, copy);
    }
    if (isolated && (id === 104 || id === 22)) {
      const value = assignments.get(channel) ?? 0;
      next = event(id, id === 104 ? word(value) : Buffer.from([value]));
    }
    if (i === first && isolated) {
      body.push(...neutral, ...parts.map((p) => blank(String(p.channelId).padStart(3, '0') + ' - Channel')));
    }
    if (i === first && pre) body.push(...neutral);
    if (i >= first && i < end && ((isolated && i < last) || (pre && insert === 0))) continue;
    if (i === last)
      for (const p of passages)
        body.push(blank(String(p.printInsertId).padStart(2, '0') + ' - Direct ' + p.sourceInsertId));
    if (id === 235 && passages.some((m) => m.sourceInsertId === insert)) {
      const copy = Buffer.alloc(Math.max(data.length, nextCount - 1));
      data.copy(copy);
      copy[0] = 0;
      copy[passages.find((m) => m.sourceInsertId === insert)!.printInsertId] = 1;
      next = event(id, copy);
    }
    if (id === 225) {
      const dataOut = isolated
        ? parts.map((_, j) => fader(j + 1, 6400))
        : [
            records(data, remap),
            ...(pre ? [fader(0, 12800)] : []),
            ...passages.map((p) => fader(p.printInsertId, 12800)),
          ];
      next = event(id, Buffer.concat(dataOut));
    }
    body.push(next);
  }
  const buffer = assemble(original, body),
    check = parseSavedProject(buffer, 'staged.flp');
  if (
    check.mixer.length !== nextCount ||
    !isDeepStrictEqual(check.patterns, project.patterns) ||
    !isDeepStrictEqual(check.arrangement, project.arrangement) ||
    [...readEvents(buffer)].find((e) => e.id === 103)?.data.readUInt16LE() !== nextCount
  )
    throw Error('Staged FLP failed arrangement or mixer readback.');
  if (isolated && parts.some((p) => check.channels.get(p.channelId)?.insert !== assignments.get(p.channelId)))
    throw Error('Isolation routing mismatch.');
  if (pre && (check.mixer[0].effects.length || check.mixerValues.get(controlId(0, 0x1fc0)) !== 12800))
    throw Error('Pre-master is not neutral.');
  for (const p of passages)
    if (
      check.mixer[p.sourceInsertId].routes.includes(0) ||
      !check.mixer[p.sourceInsertId].routes.includes(p.printInsertId) ||
      !check.mixer[p.printInsertId].routes.includes(0) ||
      ![...check.links.values()].some((l) =>
        l.includes(controlId(p.sourceInsertId, 0x2000 + p.printInsertId))
      )
    )
      throw Error('Direct send remap failed.');
  return {
    buffer,
    assignments: isolated ? parts.map((p, i) => ({ channelId: p.channelId, temporaryInsertId: i + 1 })) : [],
    passages,
    removedInitializers,
  };
}
export interface StageOptions {
  projectPath: string;
  outputDir: string;
  mode: RenderMode;
  split?: z.infer<typeof splitRequest>;
  automation?: AutomationEdit;
  sampleRoots?: string[];
}
export async function stageRender(o: StageOptions) {
  const source = await readSavedBuffer(o.projectPath);
  if (o.split && o.split.sourceHash !== hash(source)) throw Error('Stale split project hash.');
  if (o.automation && (o.mode !== 'mix' || o.split))
    throw Error('Use mix staging for an automation edit or focus.');
  const edited = o.automation ? automationCopy(source, o.automation) : undefined;
  const { buffer, ...changes } = renderCopy(edited?.buffer ?? source, o.mode);
  await freshDirectory(o.outputDir);
  const collected = await collectProject(buffer, o.projectPath, o.outputDir, o.sampleRoots);
  if ((await fileHash(o.projectPath)) !== hash(source)) throw Error('Source changed during staging.');
  const result = {
    ...(o.split ? { split: await prepareSplit(o.outputDir, o.projectPath, o.mode, o.split) } : {}),
    ...(edited ? { automation: edited.proof } : {}),
    sourceHash: hash(source),
    path: collected.path,
    projectHash: collected.projectHash,
    mode: o.mode,
    samples: collected.samples.length,
    ...changes,
  };
  await save(join(o.outputDir, 'Stage.json'), json(result));
  return result;
}
