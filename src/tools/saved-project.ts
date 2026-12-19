import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { basename } from 'node:path';
import { z } from 'zod';
import { routing } from '../project/effects.js';
import { sha256 } from '../project/conflicts.js';
import { comparison, compareSavedProjects, reportSavedProject } from '../project/project-report.js';
import { readSavedProject } from '../project/saved-project.js';
import { editSavedDrumGroove } from '../project/edit-drum-groove.js';

const projectPath = z.string().min(1).describe('Absolute path to a saved .flp file');
const scope = z
  .enum(['used', 'all', 'drums'])
  .describe(
    'Placed instrument and audio channels, all instrument and audio channels, or placed channels with drum-like names'
  );
const selection = {
  startBeat: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .describe('Start position in quarter-note beats, inclusive and zero-based'),
  endBeat: z
    .number()
    .finite()
    .positive()
    .optional()
    .describe('End position in quarter-note beats, exclusive and zero-based'),
  channelFilter: z
    .string()
    .max(200)
    .optional()
    .describe('Case-insensitive substring of the channel name, sample path or plugin name'),
  includeDetails: z
    .boolean()
    .default(false)
    .describe('Include up to 12 note examples per channel and 12 points per automation curve'),
};

function result(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
}

function errorResult(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
  };
}

async function readProject(path: string) {
  try {
    return await readSavedProject(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not inspect ${basename(path)}: ${reason}`);
  }
}

export function registerSavedProjectTools(server: McpServer): void {
  const channelId = z.number().int().min(0).max(65535);
  const label = z
    .string()
    .trim()
    .min(1)
    .max(180)
    .regex(/^[^\x00-\x1f]+$/);
  const blend = z.number().min(0).max(1);
  server.tool(
    'edit_saved_drum_groove',
    'Create a new sibling FLP using mapped reference drum samples and tempo-scaled timing and velocity accents. Edits shared pattern definitions. Existing output names are refused.',
    {
      referencePath: projectPath,
      targetPath: projectPath,
      outputPath: projectPath,
      mappings: z
        .array(
          z.object({
            source: channelId,
            target: channelId,
            label: label.optional(),
            timingAmount: blend.default(0.75),
            velocityAmount: blend.default(0.75),
            maxShiftMs: z.number().min(0).max(30).default(12),
            anchorEveryBeats: z
              .number()
              .int()
              .min(1)
              .max(32)
              .optional()
              .describe('Keep exact attacks on multiples of this many quarter notes'),
          })
        )
        .min(1)
        .max(128),
      laneNames: z
        .array(z.object({ track: z.number().int().min(1).max(500), name: label }))
        .max(128)
        .optional(),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async (options) => {
      try {
        return result(await editSavedDrumGroove(options));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.tool(
    'inspect_saved_project',
    'Read a saved FL Studio project without opening FL Studio. Summarize notes, mixer routes and effects. Pin projectHash for routing and return diagnostics.',
    {
      path: projectPath,
      scope: scope.default('used'),
      ...selection,
      projectHash: sha256.optional(),
      routing: routing.optional(),
    },
    { readOnlyHint: true, openWorldHint: false },
    async ({ path, ...options }) => {
      try {
        return result(reportSavedProject(await readProject(path), options));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.tool(
    'compare_saved_projects',
    'Compare a reference and target FLP without opening FL Studio. Pin both hashes to check new conflicts, section or insertion changes, effect automation and release ticks.',
    {
      referencePath: projectPath,
      targetPath: projectPath,
      scope: scope.default('drums'),
      ...selection,
      ...comparison,
    },
    { readOnlyHint: true, openWorldHint: false },
    async ({ referencePath, targetPath, ...options }) => {
      try {
        const [reference, target] = await Promise.all([readProject(referencePath), readProject(targetPath)]);
        return result(compareSavedProjects(reference, target, options));
      } catch (error) {
        return errorResult(error);
      }
    }
  );
}
