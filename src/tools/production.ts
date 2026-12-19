import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { rate, tempoMap, verification } from '../audio/verify.js';
import { guide } from '../project/guide-score.js';
import { exportArrangement } from '../project/midi-export.js';
import { planStems } from '../project/stems.js';
import { readSavedProject } from '../project/saved-project.js';
import { packageSession } from '../project/package.js';
import { automationEdit } from '../project/automation-edit.js';
import { stageRender } from '../project/stage-render.js';
import { splitRequest, splitCheck, checkSplit } from '../audio/split.js';
import { batchStatus, startBatch } from '../audio/native-batch.js';

const projectPath = z.string().min(1).describe('Absolute saved FLP path');
const outputDir = z.string().min(1).describe('Absolute new output folder. Must not exist.');
const sampleRoots = z.array(z.string()).optional().describe('Optional fallback sample directories');
const frames = z.number().int().positive().optional();
async function result(fn: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const data = await fn();
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: String(error) }] };
  }
}
export function registerProductionTools(server: McpServer) {
  server.tool(
    'export_arrangement',
    'Export and read back conductor, complete MIDI, exact individual parts, section maps and stereo click from a saved Playlist. Use guide for supplied monophonic drafts over a pinned backing.',
    {
      projectPath: projectPath
        .optional()
        .describe('Absolute FLP. May be omitted for guide.grid with tempoMap.'),
      outputDir,
      sampleRate: rate.optional(),
      frames,
      tempoMap,
      includeMuted: z.boolean().optional(),
      guide: guide.optional(),
    },
    (o) => result(() => exportArrangement(o))
  );
  server.tool(
    'plan_stems',
    'Plan wet imports, keys, alternatives, automated direct sends and replacements. Routing evidence does not prove signal.',
    { projectPath },
    (o) => result(async () => planStems(await readSavedProject(o.projectPath)))
  );
  server.tool(
    'package_session',
    'Reverify a session manifest and build a local Pro Tools / Logic handoff, portable and exact FLPs, samples, optional private states and verified ZIP. No upload.',
    {
      outputDir,
      manifest: z.object(verification).strict(),
      sampleRoots,
      includeStates: z.boolean().optional(),
      acceptReview: z
        .boolean()
        .optional()
        .describe('Acknowledge review warnings only after inspection. Never bypass failures.'),
    },
    (o) => result(() => packageSession(o))
  );
  server.tool(
    'stage_render_project',
    'Prepare a separate collected render FLP. Stage existing automation and focused solos, or pin a manual native split map for FL 25.',
    {
      projectPath,
      outputDir,
      mode: z.enum(['mix', 'preMaster', 'individual', 'wet', 'wetPreMaster']),
      sampleRoots,
      split: splitRequest.optional(),
      automation: automationEdit.optional(),
    },
    (o) => result(() => stageRender(o))
  );
  server.tool(
    'render_native_batch',
    'Launch Windows FL on trusted local project copies in sequence. Requires server FL_STUDIO_EXE. Check progress with check_render_batch. Never targets a live window.',
    {
      outputDir,
      jobs: z
        .array(
          z
            .object({
              projectPath,
              automation: automationEdit.optional(),
              mode: z.enum(['mix', 'preMaster']),
              float32: z
                .boolean()
                .optional()
                .describe(
                  'Temporarily request FL 25 32-bit float WAV, check the output and restore export preferences.'
                ),
              sampleRate: rate.optional(),
              frames,
              sampleRoots,
              projectHash: z
                .string()
                .regex(/^[0-9a-f]{64}$/)
                .optional(),
            })
            .strict()
        )
        .min(1)
        .max(100),
      timeoutSeconds: z.number().int().min(15).max(7200).optional(),
      retries: z.number().int().min(0).max(2).optional(),
    },
    (o) => result(() => startBatch(o))
  );
  server.tool(
    'check_render_batch',
    'Read native batch progress or verify closed manual splits against a staged receipt and neutral master.',
    {
      outputDir: z.string().min(1).describe('Absolute existing batch or split stage directory'),
      split: splitCheck.optional(),
    },
    (o) => result(() => (o.split ? checkSplit(o.outputDir, o.split) : batchStatus(o.outputDir)))
  );
}
