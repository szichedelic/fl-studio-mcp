/**
 * Tool Registration for FL Studio MCP
 *
 * Central module for registering all MCP tools with the server.
 * Imports all tool modules and provides a single registerTools function.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ConnectionManager } from '../bridge/connection.js';

import { registerTransportTools } from './transport.js';
import { registerStateTools } from './state.js';
import { registerPatternTools } from './patterns.js';
import { registerNoteTools } from './notes.js';
import { registerHumanizeTools } from './humanize.js';
import { registerPluginTools } from './plugins.js';
import { registerSerumTools } from './serum.js';
import { registerRenderTools } from './render.js';
import { registerSampleTools } from './sample.js';
import { registerMixerTools } from './mixer.js';
import { registerPlaylistTools } from './playlist.js';
import { registerProjectTools } from './project.js';
import { registerProductionTools } from './production.js';
import { registerSavedProjectTools } from './saved-project.js';

/**
 * Register all MCP tools with the server
 *
 * @param server - The MCP server instance
 * @param connection - The ConnectionManager for FL Studio communication
 */
export function registerTools(
  server: McpServer,
  connection: ConnectionManager
): void {
  registerTransportTools(server, connection);
  registerStateTools(server, connection);
  registerPatternTools(server, connection);
  registerNoteTools(server, connection);
  registerHumanizeTools(server, connection);
  registerPluginTools(server, connection);
  registerSerumTools(server, connection);
  registerRenderTools(server, connection);
  registerSampleTools(server, connection);
  registerMixerTools(server, connection);
  registerPlaylistTools(server, connection);
  registerProjectTools(server, connection);
  registerSavedProjectTools(server);
  registerProductionTools(server);

  console.error('[fl-studio-mcp] Registered tools: transport, state, patterns, notes, humanize, plugins, serum, render, sample, mixer, playlist, project, saved-project, production');
}
