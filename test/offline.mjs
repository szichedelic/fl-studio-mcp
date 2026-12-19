import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
export async function offline(t) {
  const client = new Client({ name: 'acceptance', version: '1' });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
      env: { ...process.env, FL_OFFLINE: '1' },
      stderr: 'ignore',
    })
  );
  const schema = (await client.listTools()).tools;
  return async (name, args, field) => {
    assert.ok(schema.find((s) => s.name === name)?.inputSchema.properties[field], name + ' schema ' + field);
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw Error(r.content[0].text);
    return r.structuredContent;
  };
}
