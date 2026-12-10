#!/usr/bin/env node
/**
 * Live smoke test: starts dist/index.js over stdio against a running TestCraft API,
 * lists the tools, imports a .jmx with its CSV file and runs it.
 *
 *   node scripts/smoke-live.mjs <plan.jmx> [csv files...] [--var name=value ...]
 *
 * Exits 1 when a tool call fails or the run does not pass.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const args = process.argv.slice(2);
const variables = {};
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--var') {
    const [name, ...rest] = args[++i].split('=');
    variables[name] = rest.join('=');
  } else {
    files.push(path.resolve(args[i]));
  }
}
const [jmx, ...csvFiles] = files;
if (!jmx) {
  console.error('usage: smoke-live.mjs <plan.jmx> [csv files...] [--var name=value ...]');
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(here, '..', 'dist', 'index.js')],
  env: { ...process.env },
});
const client = new Client({ name: 'testcraft-smoke', version: '1.0.0' });
await client.connect(transport);

const body = (result) => JSON.parse(result.content[0].text);
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    console.error(`${name} failed: ${result.content[0].text}`);
    process.exit(1);
  }
  return body(result);
};

const { tools } = await client.listTools();
console.log(`tools/list: ${tools.length} tools: ${tools.map((tool) => tool.name).join(', ')}`);

const health = await call('testcraft_health', {});
console.log(`health: ${JSON.stringify(health).slice(0, 120)}`);

const imported = await call('import_jmx', { filePath: jmx, csvFiles, save: true });
console.log(`import_jmx: id=${imported.id} name="${imported.name}" warnings=${imported.warnings.length}`);

const run = await call('run_plan', { planId: imported.id, variables, timeoutSec: 120 });
console.log(`run_plan: ${JSON.stringify(run)}`);

const runs = await call('list_runs', { planId: imported.id });
console.log(`list_runs: ${runs.runs.length} run(s) for this plan, latest status=${runs.runs[0]?.status}`);

await client.close();
process.exit(run.status === 'completed' && run.result === 'success' ? 0 : 1);
