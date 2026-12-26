#!/usr/bin/env node
// Smoke test for the EasyEDA Control MCP server. Does not require a running EasyEDA app.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(dir, '..', 'servers', 'easyeda_mcp.mjs');
const child = spawn(process.execPath, [server], {
  env: {
    ...process.env,
    EASYEDA_CDP_URL: 'http://127.0.0.1:1',
    EASYEDA_BIN: '/nonexistent/easyeda',
    EASYEDA_MCP_LOG: path.join(dir, 'smoke-easyeda-mcp.log'),
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buffer = '';
let stderr = '';
const waiters = new Map();
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && waiters.has(msg.id)) {
      const waiter = waiters.get(msg.id);
      waiters.delete(msg.id);
      waiter(msg);
    }
  }
});
child.stderr.on('data', (chunk) => { stderr += chunk; });

function rpc(id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}: ${stderr}`)), 8000);
    waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

try {
  const init = await rpc(1, 'initialize', {});
  assert.equal(init.result.serverInfo.name, 'easyeda-control');
  assert.equal(init.result.serverInfo.version, '0.2.0');

  const list = await rpc(2, 'tools/list');
  const names = new Set(list.result.tools.map((t) => t.name));
  for (const expected of [
    'easyeda_status', 'easyeda_launch', 'easyeda_screenshot', 'easyeda_dom_snapshot',
    'easyeda_click', 'easyeda_type', 'easyeda_press_key', 'easyeda_scroll', 'easyeda_drag',
    'easyeda_get_source', 'easyeda_apply_source', 'easyeda_api_call', 'easyeda_command',
    'easyeda_run_api_script', 'easyeda_run_js', 'easyeda_api_actions',
  ]) {
    assert.ok(names.has(expected), `missing tool: ${expected}`);
  }

  const status = await rpc(3, 'tools/call', { name: 'easyeda_status', arguments: {} });
  assert.equal(status.result.isError, false);
  const parsed = JSON.parse(status.result.content[0].text);
  assert.equal(parsed.connected, false);

  console.log('PASS');
} finally {
  child.stdin.end();
  child.kill();
}
