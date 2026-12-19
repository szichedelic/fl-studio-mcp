import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerTools } from '../dist/tools/index.js';
import { fixture } from './fixtures.mjs';

test('MCP lists saved, guided and production tools and can plan offline', async (t) => {
  const server = new McpServer({ name: 'test', version: '1' });
  const client = new Client({ name: 'test-client', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  registerTools(server, {});
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of [
    'inspect_saved_project',
    'edit_saved_drum_groove',
    'compare_saved_projects',
    'render_pattern',
    'check_render',
    'list_renders',
    'verify_render_set',
    'plan_stems',
    'export_arrangement',
    'package_session',
    'stage_render_project',
    'render_native_batch',
    'check_render_batch',
  ])
    assert.ok(names.includes(name), name);
  const { projectPath } = await fixture(t);
  const result = await client.callTool({ name: 'plan_stems', arguments: { projectPath } });
  assert.deepEqual(result.structuredContent.importTogether, [1]);
});

test('built stdio entry point works without opening a MIDI port', async (t) => {
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { fileURLToPath } = await import('node:url');
  const client = new Client({ name: 'offline', version: '1' });
  const port = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
    env: { ...process.env, FL_OFFLINE: '1' },
    stderr: 'ignore',
  });
  t.after(() => client.close());
  await client.connect(port);
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(client.getServerVersion()?.version, pkg.version);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 78);
  for (const [name, fields] of Object.entries({
    inspect_saved_project: ['projectHash', 'routing'],
    compare_saved_projects: [
      'referenceHash',
      'targetHash',
      'conflicts',
      'sections',
      'insertions',
      'effectCheck',
    ],
    verify_render_set: ['analysis', 'focusProof'],
    export_arrangement: ['guide'],
    stage_render_project: ['automation', 'split'],
    check_render_batch: ['split'],
  })) {
    const schema = tools.find((t) => t.name === name).inputSchema.properties;
    for (const field of fields) assert.ok(schema[field], name + '.' + field);
  }
  assert.ok(
    tools.find((t) => t.name === 'verify_render_set').inputSchema.properties.expected.items.properties.cues
  );
  assert.ok(
    tools.find((t) => t.name === 'render_native_batch').inputSchema.properties.jobs.items.properties
      .automation
  );
  assert.ok(tools.find((t) => t.name === 'package_session').inputSchema.properties.manifest);
  const { projectPath } = await fixture(t);
  const response = await client.callTool({ name: 'inspect_saved_project', arguments: { path: projectPath } });
  assert.ok(!response.isError);
});
