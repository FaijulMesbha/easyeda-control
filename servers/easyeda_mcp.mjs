#!/usr/bin/env node
// EasyEDA Control MCP server (stdio, newline-delimited JSON-RPC 2.0).
// Bridges to our test instance of EasyEDA through Chrome DevTools Protocol
// and controls it via CDP input/vision plus EasyEDA's extension API.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'easyeda-control', version: '0.2.0' };
const CDP_PORT = Number(process.env.EASYEDA_CDP_PORT || 9333);
const CDP_BASE = (process.env.EASYEDA_CDP_URL || `http://127.0.0.1:${CDP_PORT}`).replace(/\/$/, '');

function findOnPath(names) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        return candidate;
      } catch { /* keep looking */ }
    }
  }
  return '';
}

function findEasyedaBin() {
  const env = process.env.EASYEDA_BIN;
  if (env) return path.resolve(env);
  const candidates = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    if (local) {
      candidates.push(path.join(local, 'Programs', 'easyeda', 'EasyEDA.exe'));
      candidates.push(path.join(local, 'Programs', 'EasyEDA', 'EasyEDA.exe'));
      candidates.push(path.join(local, 'easyeda', 'EasyEDA.exe'));
    }
    for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (pf) {
        candidates.push(path.join(pf, 'EasyEDA', 'EasyEDA.exe'));
        candidates.push(path.join(pf, 'easyeda', 'easyeda.exe'));
      }
    }
    const onPath = findOnPath(['easyeda.exe', 'EasyEDA.exe']);
    if (onPath) return onPath;
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/EasyEDA.app/Contents/MacOS/EasyEDA');
    candidates.push('/Applications/EasyEDA.app/Contents/MacOS/easyeda');
    const onPath = findOnPath(['easyeda', 'EasyEDA']);
    if (onPath) return onPath;
  } else {
    candidates.push('/opt/easyeda/easyeda', '/opt/EasyEDA/easyeda', '/usr/bin/easyeda', '/usr/local/bin/easyeda',
      path.join(os.homedir(), '.local', 'bin', 'easyeda'));
    const onPath = findOnPath(['easyeda', 'EasyEDA']);
    if (onPath) return onPath;
  }
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return '';
}

const EASYEDA_BIN = findEasyedaBin();
const LOG_FILE = process.env.EASYEDA_MCP_LOG || path.join(os.tmpdir(), 'easyeda-mcp.log');
const DOC_TYPES = {
  '1': 'schematic', '2': 'schematic library', '3': 'PCB', '4': 'PCB library',
  '5': 'project', '6': 'subpart', '7': 'SPICE symbol', '8': 'subcircuit',
  '9': 'netlist', '10': 'waveform', '11': '3D library', '12': 'photo view',
  '13': 'schematic module', '14': 'PCB module', '15': '3D view', '16': 'PCB library 3D',
};

class ToolError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, timeoutMs = 1800) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

function processPids() {
  if (!EASYEDA_BIN) return [];
  try {
    const out = execFileSync('pgrep', ['-f', EASYEDA_BIN], { encoding: 'utf8' }).trim();
    return out ? out.split(/\s+/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function getTargets() {
  const targets = await fetchJson(`${CDP_BASE}/json/list`);
  return targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}

async function getPageTarget() {
  const targets = await getTargets();
  if (!targets.length) throw new ToolError(`no EasyEDA page target on ${CDP_BASE}`);
  return targets.find((t) => /easyeda/i.test(`${t.url} ${t.title}`)) || targets[0];
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new ToolError('CDP WebSocket connect timed out')), 8000);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new ToolError('CDP WebSocket connection failed')); }, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new ToolError(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result || {});
      }
    });
    this.ws.addEventListener('close', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new ToolError('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new ToolError('CDP WebSocket is not open'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ToolError(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }

  async evalValue(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    }, timeoutMs);
    if (r.exceptionDetails) {
      const detail = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'JavaScript exception';
      throw new ToolError(detail);
    }
    const ro = r.result;
    if (!ro) return null;
    if (ro.type === 'undefined') return null;
    if ('value' in ro) return ro.value;
    if (ro.unserializableValue !== undefined) return ro.unserializableValue;
    return null;
  }

  async evalJson(expression) {
    const wrapped = `(async()=>{try{const __v=await (${expression});return __v===undefined?'null':JSON.stringify(__v);}catch(e){return JSON.stringify({__mcpError:String(e&&e.stack||e)});}})()`;
    const raw = await this.evalValue(wrapped);
    if (typeof raw !== 'string') return raw ?? null;
    let value;
    try { value = JSON.parse(raw); } catch { return raw; }
    if (value && typeof value === 'object' && value.__mcpError) throw new ToolError(value.__mcpError);
    return value;
  }

  async apiCall(action, args) {
    const argPart = args === undefined ? '' : `, ${JSON.stringify(args)}`;
    const expression = `(()=>easyeda.extension.exec(function(api){return api(${JSON.stringify(action)}${argPart});}))()`;
    return await this.evalJson(expression);
  }

  async execScript(script) {
    const expression = `(()=>easyeda.extension.exec(function(api, $, tl){${script}\n}))()`;
    return await this.evalJson(expression);
  }
}

async function withPage(fn) {
  const target = await getPageTarget();
  const client = new CdpClient(target.webSocketDebuggerUrl);
  await client.connect();
  try { return await fn(client, target); } finally { client.close(); }
}

function pageStatusExpression() {
  return `(()=>{
    const vis = (el) => { const r=el.getBoundingClientRect(); const s=getComputedStyle(el); return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'; };
    const out = {
      url: location.href,
      title: document.title,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      bridgeReady: typeof easyeda !== 'undefined' && !!easyeda.extension && typeof easyeda.extension.exec === 'function',
    };
    if (out.bridgeReady) {
      try { out.activeFileTitle = easyeda.extension.exec(function(api){ return api('getActiveFileTitle'); }); }
      catch (e) { out.activeFileTitleError = String(e); }
    }
    out.activeTabs = Array.from(document.querySelectorAll('.tabbar-tab.active')).map(e => (e.innerText || '').trim().slice(0, 80));
    out.dialogs = Array.from(document.querySelectorAll('.messager-window, .easyui-window')).filter(vis).map(e => (e.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 240));
    return out;
  })()`;
}

async function readStatus() {
  try {
    const version = await fetchJson(`${CDP_BASE}/json/version`);
    const targets = await getTargets();
    if (!targets.length) {
      return { connected: false, port: CDP_PORT, browser: version.Browser, error: 'CDP is up but no page target exists', process_pids: processPids() };
    }
    const page = await withPage(async (client) => await client.evalValue(pageStatusExpression()));
    return { connected: true, port: CDP_PORT, browser: version.Browser, targets: targets.length, page, process_pids: processPids() };
  } catch (e) {
    return {
      connected: false,
      port: CDP_PORT,
      error: String(e.message || e),
      process_pids: processPids(),
      hint: processPids().length
        ? 'EasyEDA is running without the CDP port. Close it and call easyeda_launch.'
        : 'Call easyeda_launch to start EasyEDA with the CDP port.',
    };
  }
}

function summarizeSource(src, title) {
  const docType = String(src?.head?.docType || '');
  const out = {
    active_title: title || '',
    doc_type: docType,
    doc_type_name: DOC_TYPES[docType] || 'unknown',
    editor_version: src?.head?.editorVersion || '',
    canvas: src?.canvas || null,
    keys: Object.keys(src || {}),
    counts: {},
  };
  for (const [k, v] of Object.entries(src || {})) {
    if (Array.isArray(v)) out.counts[k] = v.length;
    else if (v && typeof v === 'object') out.counts[k] = Object.keys(v).length;
  }
  if (Array.isArray(src?.itemOrder)) out.item_order_count = src.itemOrder.length;
  if (src?.schlib && typeof src.schlib === 'object') {
    const comps = [];
    for (const [id, entry] of Object.entries(src.schlib)) {
      if (id === 'frame_lib_1' || !entry?.head) continue;
      const head = entry.head;
      const marks = {};
      for (const a of Object.values(entry.annotation || {})) {
        if (a && a.mark) marks[a.mark] = a.string;
      }
      const cpara = {};
      const raw = String(head.c_para || '');
      const parts = raw.split('`');
      for (let i = 0; i + 1 < parts.length; i += 2) cpara[parts[i]] = parts[i + 1];
      comps.push({
        id,
        prefix: marks.P || '',
        name: marks.N || '',
        x: head.x,
        y: head.y,
        package: cpara.package || '',
        symbol: cpara.spiceSymbolName || cpara.name || '',
        c_para: cpara,
      });
    }
    out.components = comps;
    out.component_count = comps.length;
  }
  if (src?.head) out.head = src.head;
  return out;
}

// ------------------------------------------------------------------ tools

async function toolStatus() {
  return JSON.stringify(await readStatus(), null, 2);
}

async function toolLaunch(args = {}) {
  const timeoutMs = Number(args.timeout_ms || 45000);
  const status = await readStatus();
  if (status.connected) return JSON.stringify({ ok: true, already_running: true, ...status }, null, 2);
  const pids = processPids();
  if (pids.length) {
    throw new ToolError(`EasyEDA is already running without CDP (pid ${pids.join(', ')}). Close it, then call easyeda_launch.`);
  }
  if (!EASYEDA_BIN || !fs.existsSync(EASYEDA_BIN)) {
    throw new ToolError(
      EASYEDA_BIN
        ? `EasyEDA executable not found: ${EASYEDA_BIN} (fix or unset EASYEDA_BIN)`
        : 'EasyEDA executable not found. Set EASYEDA_BIN to the EasyEDA executable path.'
    );
  }
  const logFd = fs.openSync(LOG_FILE, 'a');
  const launchArgs = [`--remote-debugging-port=${CDP_PORT}`];
  if (process.platform === 'linux') launchArgs.unshift('--no-sandbox');
  const child = spawn(EASYEDA_BIN, launchArgs, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, DESKTOPINTEGRATION: '1' },
  });
  child.unref();
  fs.closeSync(logFd);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(500);
    try {
      const targets = await getTargets();
      if (targets.length) {
        const page = await withPage(async (client) => await client.evalValue(pageStatusExpression())).catch(() => null);
        if (page && page.bridgeReady && /^https:\/\/easyeda\.com\/editor/i.test(page.url || '')) {
          await sleep(400);
          return JSON.stringify({ ok: true, launched: true, pid: child.pid, ...(await readStatus()) }, null, 2);
        }
      }
    } catch { /* not ready yet */ }
  }
  let tail = '';
  try { tail = fs.readFileSync(LOG_FILE, 'utf8').split('\n').slice(-12).join('\n'); } catch { /* ignore */ }
  throw new ToolError(`EasyEDA did not expose CDP on port ${CDP_PORT} within ${timeoutMs}ms. Log tail:\n${tail}`);
}

async function toolScreenshot(args = {}) {
  const outPath = path.resolve(args.path || path.join(os.tmpdir(), 'easyeda-screenshot.png'));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  return await withPage(async (client) => {
    // A minimized/occluded EasyEDA window never produces a frame; raise it first.
    await client.send('Page.bringToFront');
    await sleep(150);
    const shot = await client.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    if (!shot.data) throw new ToolError('EasyEDA returned no screenshot data');
    fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
    const viewport = await client.evalValue(`JSON.stringify({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})`);
    return JSON.stringify({ ok: true, path: outPath, bytes: fs.statSync(outPath).size, viewport: JSON.parse(viewport) }, null, 2);
  });
}

async function toolDomSnapshot(args = {}) {
  const query = String(args.query || '').toLowerCase();
  const limit = Math.min(Math.max(Number(args.limit || 100), 1), 300);
  const includeOffscreen = !!args.include_offscreen;
  const script = `(()=>{
    const q=${JSON.stringify(query)}, limit=${limit}, offscreen=${includeOffscreen};
    const sel='a,button,input,textarea,select,label,[role="button"],[role="tab"],[role="menuitem"],[cmd],[data-value],.tree-title,.tabbar-tab,.tabs-title,.l-btn,.menu-item,.panel-title,.accordion-header';
    const source = q ? Array.from(document.querySelectorAll('*')) : Array.from(document.querySelectorAll(sel));
    const items=[]; const seen=new Set();
    for(const el of source){
      if(seen.has(el)) continue; seen.add(el);
      const tag=el.tagName.toLowerCase();
      if(['html','body','head','script','style','svg','path','meta','link'].includes(tag)) continue;
      const r=el.getBoundingClientRect(); const s=getComputedStyle(el);
      if(r.width<=0||r.height<=0||s.display==='none'||s.visibility==='hidden'||s.opacity==='0') continue;
      if(!offscreen && (r.bottom<0||r.top>innerHeight||r.right<0||r.left>innerWidth)) continue;
      const raw=(el.innerText||el.value||el.getAttribute('placeholder')||el.getAttribute('title')||el.getAttribute('aria-label')||'').replace(/\\s+/g,' ').trim();
      const typ=(el.getAttribute('type')||'').toLowerCase();
      if(!raw && !['input','textarea','select'].includes(tag)) continue;
      if(raw.length>220) continue;
      const text=raw.slice(0,160); const cls=typeof el.className==='string'?el.className.slice(0,90):'';
      const cmd=el.getAttribute('cmd')||''; const title=(el.getAttribute('title')||'').slice(0,90);
      const placeholder=(el.getAttribute('placeholder')||'').slice(0,60);
      const hay=(text+' '+cls+' '+(el.id||'')+' '+cmd+' '+title+' '+placeholder).toLowerCase();
      if(q && !hay.includes(q)) continue;
      items.push({tag,id:el.id||'',cls,text,cmd,type:typ,title,placeholder,x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),w:Math.round(r.width),h:Math.round(r.height),area:r.width*r.height});
    }
    if(q){
      items.sort((a,b)=>a.area-b.area);
      const picked=[]; const keys=new Set();
      for(const it of items){ const k=it.text+'|'+Math.round(it.x/4)+'|'+Math.round(it.y/4); if(keys.has(k)) continue; keys.add(k); picked.push(it); if(picked.length>=limit) break; }
      picked.sort((a,b)=>a.y-b.y||a.x-b.x);
      return {total:items.length,returned:picked.length,items:picked.map(({area,...rest})=>rest)};
    }
    items.sort((a,b)=>a.y-b.y||a.x-b.x);
    return {total:items.length,returned:Math.min(items.length,limit),items:items.slice(0,limit).map(({area,...rest})=>rest)};
  })()`;
  return await withPage(async (client) => JSON.stringify(await client.evalValue(script), null, 2));
}

async function resolveTarget(client, args) {
  if (typeof args.x === 'number' && typeof args.y === 'number') return { x: args.x, y: args.y, label: 'coordinates' };
  if (args.selector) {
    const res = await client.evalValue(`(()=>{const el=document.querySelector(${JSON.stringify(args.selector)});if(!el)return null;el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,text:(el.innerText||el.value||'').replace(/\\s+/g,' ').trim().slice(0,90)};})()`);
    if (!res) throw new ToolError(`selector not found: ${args.selector}`);
    return res;
  }
  if (args.text) {
    const exact = args.exact !== false;
    const res = await client.evalValue(`(()=>{
      const want=String(${JSON.stringify(args.text)}).replace(/\\s+/g,' ').trim(); const exact=${exact};
      const sel='a,button,span,div,label,li,input,textarea,select,[role="button"],[cmd],.tree-title,.tabbar-tab,.l-btn,.menu-item,.tabs-title';
      const cand=[];
      for(const el of document.querySelectorAll(sel)){
        const r=el.getBoundingClientRect(); if(r.width<=0||r.height<=0) continue;
        if(r.bottom<0||r.top>innerHeight||r.right<0||r.left>innerWidth) continue;
        const s=getComputedStyle(el); if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0') continue;
        const raw=(el.innerText||el.value||el.getAttribute('aria-label')||el.getAttribute('title')||'').replace(/\\s+/g,' ').trim();
        if(!raw) continue; if(exact ? raw!==want : !raw.includes(want)) continue;
        cand.push({el,r,area:r.width*r.height,raw});
      }
      if(!cand.length) return null;
      cand.sort((a,b)=>a.area-b.area);
      const c=cand[0]; c.el.scrollIntoView({block:'center',inline:'center'});
      const r=c.el.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2,text:c.raw.slice(0,90),tag:c.el.tagName};
    })()`);
    if (!res) throw new ToolError(`visible element with text not found: ${args.text}`);
    return res;
  }
  throw new ToolError('pass x and y, or selector, or text');
}

async function clickAt(client, x, y, args = {}) {
  const button = args.button === 'right' ? 'right' : 'left';
  const buttons = button === 'right' ? 2 : 1;
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  const clicks = args.double ? 2 : 1;
  for (let i = 1; i <= clicks; i++) {
    await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i, buttons });
    await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i, buttons: 0 });
    if (i < clicks) await sleep(45);
  }
}

async function toolClick(args = {}) {
  return await withPage(async (client) => {
    const t = await resolveTarget(client, args);
    await clickAt(client, t.x, t.y, args);
    await sleep(Number(args.settle_ms || 250));
    return JSON.stringify({ ok: true, clicked: t, double: !!args.double, button: args.button || 'left' }, null, 2);
  });
}

const NAMED_KEYS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};

function parseCombo(combo) {
  const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new ToolError('empty key combo');
  const main = parts.pop();
  let modifiers = 0;
  for (const p of parts) {
    const m = p.toLowerCase();
    if (m === 'alt') modifiers |= 1;
    else if (m === 'ctrl' || m === 'control') modifiers |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command') modifiers |= 4;
    else if (m === 'shift') modifiers |= 8;
    else throw new ToolError(`unknown modifier: ${p}`);
  }
  const low = main.toLowerCase();
  if (NAMED_KEYS[low]) return { ...NAMED_KEYS[low], modifiers };
  if (/^f([1-9]|1[0-2])$/.test(low)) {
    const n = Number(low.slice(1));
    return { key: `F${n}`, code: `F${n}`, vk: 111 + n, modifiers };
  }
  if (/^[a-z]$/i.test(main)) {
    const up = main.toUpperCase();
    const shift = !!(modifiers & 8);
    return { key: shift ? up : main.toLowerCase(), code: `Key${up}`, vk: up.charCodeAt(0), text: (modifiers === 0) ? main.toLowerCase() : undefined, modifiers };
  }
  if (/^[0-9]$/.test(main)) return { key: main, code: `Digit${main}`, vk: main.charCodeAt(0), text: modifiers === 0 ? main : undefined, modifiers };
  const punct = {
    '+': { key: '+', code: 'Equal', vk: 187, shift: true },
    '-': { key: '-', code: 'Minus', vk: 189 },
    '=': { key: '=', code: 'Equal', vk: 187 },
    '/': { key: '/', code: 'Slash', vk: 191 },
    '.': { key: '.', code: 'Period', vk: 190 },
    ',': { key: ',', code: 'Comma', vk: 188 },
    ';': { key: ';', code: 'Semicolon', vk: 186 },
  };
  if (punct[main]) {
    const p = punct[main];
    const needShift = p.shift && !(modifiers & 8);
    return { key: p.key, code: p.code, vk: p.vk, modifiers: modifiers | (needShift ? 8 : 0), text: modifiers === 0 ? main : undefined };
  }
  throw new ToolError(`unsupported key: ${main}`);
}

async function pressKey(client, combo) {
  const k = parseCombo(combo);
  const downParams = {
    type: 'keyDown', key: k.key, code: k.code, modifiers: k.modifiers || 0,
    windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
  };
  if (k.text && !(k.modifiers || 0)) downParams.text = k.text;
  await client.send('Input.dispatchKeyEvent', downParams);
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: k.key, code: k.code, modifiers: k.modifiers || 0,
    windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
  });
}

async function toolPressKey(args = {}) {
  if (!args.key) throw new ToolError('key is required (e.g. "Control+s", "Enter", "Escape")');
  return await withPage(async (client) => {
    await pressKey(client, args.key);
    await sleep(Number(args.settle_ms || 200));
    return JSON.stringify({ ok: true, key: args.key }, null, 2);
  });
}

async function toolType(args = {}) {
  if (args.text === undefined) throw new ToolError('text is required');
  return await withPage(async (client) => {
    let focused = null;
    if (args.selector) {
      focused = await client.evalValue(`(()=>{const el=document.querySelector(${JSON.stringify(args.selector)});if(!el)return null;el.focus();if('select' in el && typeof el.select==='function'){try{el.select();}catch(e){}}return {tag:el.tagName,text:(el.innerText||el.value||'').slice(0,60)};})()`);
      if (!focused) throw new ToolError(`selector not found: ${args.selector}`);
    }
    if (args.clear) {
      await pressKey(client, 'Control+a');
      await pressKey(client, 'Backspace');
    }
    if (String(args.text).length) await client.send('Input.insertText', { text: String(args.text) });
    if (args.press_enter) await pressKey(client, 'Enter');
    await sleep(Number(args.settle_ms || 200));
    return JSON.stringify({ ok: true, focused, typed_chars: String(args.text).length, press_enter: !!args.press_enter }, null, 2);
  });
}

async function toolScroll(args = {}) {
  return await withPage(async (client) => {
    let x = args.x, y = args.y;
    if (typeof x !== 'number' || typeof y !== 'number') {
      const t = await resolveTarget(client, args);
      x = t.x; y = t.y;
    }
    const deltaX = Number(args.delta_x || 0);
    const deltaY = Number(args.delta_y || 0);
    await client.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY });
    await sleep(Number(args.settle_ms || 200));
    return JSON.stringify({ ok: true, x, y, delta_x: deltaX, delta_y: deltaY }, null, 2);
  });
}

async function toolDrag(args = {}) {
  let fx = args.from_x, fy = args.from_y, tx = args.to_x, ty = args.to_y;
  if (Array.isArray(args.start)) [fx, fy] = args.start;
  if (Array.isArray(args.end)) [tx, ty] = args.end;
  if ([fx, fy, tx, ty].some((v) => typeof v !== 'number')) {
    throw new ToolError('pass from_x/from_y/to_x/to_y or start:[x,y] and end:[x,y]');
  }
  const steps = Math.min(Math.max(Number(args.steps || 14), 2), 120);
  return await withPage(async (client) => {
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fx, y: fy, button: 'none', buttons: 0 });
    await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fx, y: fy, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const x = fx + ((tx - fx) * i) / steps;
      const y = fy + ((ty - fy) * i) / steps;
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      await sleep(Number(args.step_ms || 12));
    }
    await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: ty, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(Number(args.settle_ms || 200));
    return JSON.stringify({ ok: true, from: [fx, fy], to: [tx, ty], steps }, null, 2);
  });
}

async function toolGetSource(args = {}) {
  const format = String(args.format || 'json').toLowerCase();
  if (!['json', 'svg'].includes(format)) throw new ToolError('format must be json or svg');
  return await withPage(async (client) => {
    const data = await client.execScript(`return {title: api('getActiveFileTitle'), source: api('getSource',{type:${JSON.stringify(format)}})};`);
    const title = data?.title || '';
    if (format === 'svg') {
      const svg = data?.source;
      if (typeof svg !== 'string') throw new ToolError('EasyEDA returned no SVG source (open a document first)');
      const outPath = path.resolve(args.save_to || path.join(os.tmpdir(), 'easyeda-source.svg'));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, svg, 'utf8');
      return JSON.stringify({ ok: true, active_title: title, format: 'svg', saved_to: outPath, bytes: Buffer.byteLength(svg) }, null, 2);
    }
    const src = data?.source;
    if (!src || typeof src !== 'object') throw new ToolError('EasyEDA returned no active document source (open a schematic or PCB first)');
    const summary = summarizeSource(src, title);
    let savedTo = null;
    if (args.save_to) {
      savedTo = path.resolve(String(args.save_to));
      fs.mkdirSync(path.dirname(savedTo), { recursive: true });
      fs.writeFileSync(savedTo, JSON.stringify(src, null, 2), 'utf8');
    }
    if (args.include_json) {
      return JSON.stringify({ ok: true, summary, saved_to: savedTo, json: src }, null, 2);
    }
    return JSON.stringify({ ok: true, summary, saved_to: savedTo }, null, 2);
  });
}

async function visibleDialogs(client) {
  try {
    return await client.evalValue(`JSON.stringify(Array.from(document.querySelectorAll('.messager-window, .easyui-window')).filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).display!=='none';}).map(e=>(e.innerText||'').trim().replace(/\\s+/g,' ').slice(0,300)))`);
  } catch { return '[]'; }
}

async function toolApplySource(args = {}) {
  let source = args.source;
  if (args.source_path) {
    const p = path.resolve(String(args.source_path));
    if (!fs.existsSync(p)) throw new ToolError(`source_path not found: ${p}`);
    const raw = fs.readFileSync(p, 'utf8');
    try { source = JSON.parse(raw); } catch { source = raw; }
  } else if (typeof source === 'string') {
    try { source = JSON.parse(source); } catch { /* keep string, API accepts compressed strings */ }
  }
  if (source === undefined || source === null || source === '') throw new ToolError('pass source (object/string) or source_path');
  const createNew = args.create_new !== false;
  return await withPage(async (client) => {
    let backup = null;
    if (!createNew) {
      const current = await client.execScript(`return {source: api('getSource',{type:'json'})};`);
      if (current?.source) {
        const dir = path.join(os.homedir(), '.cache', 'easyeda-control', 'backups');
        fs.mkdirSync(dir, { recursive: true });
        backup = path.join(dir, `easyeda-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
        fs.writeFileSync(backup, JSON.stringify(current.source, null, 2), 'utf8');
      }
    }
    await client.apiCall('applySource', { source, createNew });
    await sleep(Number(args.settle_ms || 1200));
    if (args.fitview !== false) {
      await client.apiCall('editorCall', { cmd: 'fitview' }).catch(() => {});
      await sleep(300);
    }
    const title = await client.apiCall('getActiveFileTitle').catch(() => '');
    const dialogs = JSON.parse(await visibleDialogs(client));
    return JSON.stringify({
      ok: dialogs.length === 0,
      create_new: createNew,
      active_title: title || '',
      backup,
      warning: createNew ? undefined : 'Applied to the active document in memory. Save only when intended.',
      dialogs,
    }, null, 2);
  });
}

async function toolApiCall(args = {}) {
  if (!args.action) throw new ToolError('action is required');
  return await withPage(async (client) => {
    const result = await client.apiCall(args.action, args.args);
    const text = JSON.stringify({ ok: true, action: args.action, result }, null, 2);
    if (text.length > 150000) {
      return JSON.stringify({ ok: true, action: args.action, truncated: true, length: text.length, preview: text.slice(0, 5000) }, null, 2);
    }
    return text;
  });
}

async function toolCommand(args = {}) {
  if (!args.cmd) throw new ToolError('cmd is required (e.g. fitview, zoom(in), file_save)');
  return await withPage(async (client) => {
    const result = await client.apiCall('editorCall', { cmd: args.cmd, args: args.args });
    await sleep(Number(args.settle_ms || 300));
    const dialogs = JSON.parse(await visibleDialogs(client));
    return JSON.stringify({ ok: dialogs.length === 0, cmd: args.cmd, result, dialogs }, null, 2);
  });
}

async function toolRunApiScript(args = {}) {
  if (!args.script) throw new ToolError('script is required (function body; use return to produce a result)');
  return await withPage(async (client) => {
    const result = await client.execScript(args.script);
    const text = JSON.stringify({ ok: true, result }, null, 2);
    if (text.length > 150000) {
      return JSON.stringify({ ok: true, truncated: true, length: text.length, preview: text.slice(0, 5000) }, null, 2);
    }
    return text;
  });
}

async function toolRunJs(args = {}) {
  if (!args.expression) throw new ToolError('expression is required');
  return await withPage(async (client) => {
    const result = await client.evalJson(args.expression);
    const text = JSON.stringify({ ok: true, result }, null, 2);
    if (text.length > 150000) {
      return JSON.stringify({ ok: true, truncated: true, length: text.length, preview: text.slice(0, 5000) }, null, 2);
    }
    return text;
  });
}

const API_ACTIONS = {
  getSource: '{type: "json" | "svg"} — active document as EasyEDA JSON or SVG string.',
  applySource: '{source: object|string, createNew: boolean} — load/replace active document from EasyEDA JSON. Use createNew:true to avoid overwriting an open cloud project.',
  getShape: '{...} — inspect shape JSON by gId/cmdKey.',
  createShape: 'shape object(s): wire, text, rect, polyline, polygon, circle, ellipse, line, path, arc, image, TRACK, PAD, VIA, etc.',
  updateShape: '{jsonCache:{gId, ...}, ...} — update a shape.',
  deleteShapes: '[gId, ...] — delete shapes.',
  select: 'select shapes by ids/objects; selectNone; selectAll; getSelectedIds.',
  moveObjs: '{objs, addX, addY} — move objects by delta; moveObjsTo {objs, x, y}.',
  editorCall: '{cmd, args} — call an EasyEDA editor command (e.g. fitview, zoom(in), file_save, new_schematic).',
  saveDataURLAsFile: '{dataStr, fileName} — save data URL/file.',
  getActiveFileTitle: 'active document title.',
  importSession: '(used by imports)', exportDSN: '(PCB autorouter export)',
};

function toolApiActions() {
  return JSON.stringify({ note: 'Call via easyeda_api_call or easyeda_run_api_script. Prefer easyeda_get_source/easyeda_apply_source for whole documents; use editorCall/easyeda_command for menu commands.', actions: API_ACTIONS }, null, 2);
}

// --------------------------------------------------------------- tool table

const TOOLS = {
  easyeda_status: {
    handler: toolStatus,
    description: 'Check EasyEDA CDP connection, active document title/tab, visible dialogs and running process.',
    schema: { type: 'object', properties: {} },
  },
  easyeda_launch: {
    handler: toolLaunch,
    description: 'Start EasyEDA with remote debugging enabled if not already connected. Does not kill a running EasyEDA instance.',
    schema: { type: 'object', properties: { timeout_ms: { type: 'integer', default: 45000 } } },
  },
  easyeda_screenshot: {
    handler: toolScreenshot,
    description: 'Capture the EasyEDA window to a PNG via CDP. Read the returned path with the Read tool to inspect the UI visually.',
    schema: { type: 'object', properties: { path: { type: 'string' } } },
  },
  easyeda_dom_snapshot: {
    handler: toolDomSnapshot,
    description: 'Return visible UI controls/buttons/tree nodes with text and clickable center coordinates. Filter with query.',
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', default: 100, maximum: 300 },
        include_offscreen: { type: 'boolean', default: false },
      },
    },
  },
  easyeda_click: {
    handler: toolClick,
    description: 'Click a UI element using real CDP mouse events. Target by x/y, CSS selector, or visible text. Set double:true for double-click (e.g. project tree nodes).',
    schema: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' },
        selector: { type: 'string' },
        text: { type: 'string' },
        exact: { type: 'boolean', default: true },
        double: { type: 'boolean', default: false },
        button: { type: 'string', enum: ['left', 'right'] },
        settle_ms: { type: 'integer', default: 250 },
      },
    },
  },
  easyeda_type: {
    handler: toolType,
    description: 'Type text into the focused field or an element matched by selector. Optionally clear first and/or press Enter.',
    schema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        selector: { type: 'string' },
        clear: { type: 'boolean', default: false },
        press_enter: { type: 'boolean', default: false },
        settle_ms: { type: 'integer', default: 200 },
      },
      required: ['text'],
    },
  },
  easyeda_press_key: {
    handler: toolPressKey,
    description: 'Press a key or chord via CDP, e.g. "Escape", "Enter", "Control+s", "Control+z", "F2", "Delete".',
    schema: {
      type: 'object',
      properties: { key: { type: 'string' }, settle_ms: { type: 'integer', default: 200 } },
      required: ['key'],
    },
  },
  easyeda_scroll: {
    handler: toolScroll,
    description: 'Scroll the EasyEDA UI or canvas at x/y (or selector/text) with a mouse wheel.',
    schema: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' },
        selector: { type: 'string' }, text: { type: 'string' },
        delta_x: { type: 'number', default: 0 }, delta_y: { type: 'number', default: 0 },
        settle_ms: { type: 'integer', default: 200 },
      },
    },
  },
  easyeda_drag: {
    handler: toolDrag,
    description: 'Drag from one viewport coordinate to another with real CDP mouse events (for canvas selection, moving parts, wiring).',
    schema: {
      type: 'object',
      properties: {
        from_x: { type: 'number' }, from_y: { type: 'number' },
        to_x: { type: 'number' }, to_y: { type: 'number' },
        start: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        end: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        steps: { type: 'integer', default: 14 },
        step_ms: { type: 'integer', default: 12 },
        settle_ms: { type: 'integer', default: 200 },
      },
    },
  },
  easyeda_get_source: {
    handler: toolGetSource,
    description: 'Read the active EasyEDA document as JSON (summary by default) or SVG. Use save_to to write full JSON/SVG to disk; include_json:true returns full JSON.',
    schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['json', 'svg'], default: 'json' },
        include_json: { type: 'boolean', default: false },
        save_to: { type: 'string' },
      },
    },
  },
  easyeda_apply_source: {
    handler: toolApplySource,
    description: 'Load EasyEDA JSON via the built-in applySource API. Defaults to create_new:true (new unsaved tab, safe). Set create_new:false only when intentionally editing the active document; a backup is saved first.',
    schema: {
      type: 'object',
      properties: {
        source: {},
        source_path: { type: 'string' },
        create_new: { type: 'boolean', default: true },
        fitview: { type: 'boolean', default: true },
        settle_ms: { type: 'integer', default: 1200 },
      },
    },
  },
  easyeda_api_call: {
    handler: toolApiCall,
    description: 'Invoke an EasyEDA extension API action (getSource, applySource, createShape, deleteShapes, select, moveObjs, editorCall, ...). Call easyeda_api_actions for the list.',
    schema: {
      type: 'object',
      properties: { action: { type: 'string' }, args: {} },
      required: ['action'],
    },
  },
  easyeda_command: {
    handler: toolCommand,
    description: 'Invoke an EasyEDA editor command through API editorCall (e.g. fitview, zoom(in), zoom(out), file_save, new_schematic, new_PCB).',
    schema: {
      type: 'object',
      properties: { cmd: { type: 'string' }, args: {}, settle_ms: { type: 'integer', default: 300 } },
      required: ['cmd'],
    },
  },
  easyeda_run_api_script: {
    handler: toolRunApiScript,
    description: 'Run a JS function body with EasyEDA extension API in scope: function(api, $, tl){ YOUR SCRIPT }. Use return to produce a JSON-serializable result.',
    schema: {
      type: 'object',
      properties: { script: { type: 'string' } },
      required: ['script'],
    },
  },
  easyeda_run_js: {
    handler: toolRunJs,
    description: 'Evaluate an arbitrary JS expression in the EasyEDA renderer and return its JSON-serializable result.',
    schema: {
      type: 'object',
      properties: { expression: { type: 'string' } },
      required: ['expression'],
    },
  },
  easyeda_api_actions: {
    handler: toolApiActions,
    description: 'List commonly used EasyEDA extension API actions and argument shapes.',
    schema: { type: 'object', properties: {} },
  },
};

// ------------------------------------------------------------- JSON-RPC loop

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function rpcError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(req) {
  const { method, id, params = {} } = req;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') {
    const tools = Object.entries(TOOLS).map(([name, spec]) => ({ name, description: spec.description, inputSchema: spec.schema }));
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }
  if (method === 'tools/call') {
    const spec = TOOLS[params.name];
    if (!spec) { rpcError(id, -32602, `unknown tool: ${params.name}`); return; }
    try {
      const text = await spec.handler(params.arguments || {});
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(text) }], isError: false } });
    } catch (e) {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: e instanceof ToolError ? e.message : `${e.name}: ${e.message}` }], isError: true } });
    }
    return;
  }
  if (id !== undefined) rpcError(id, -32601, `method not found: ${method}`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    if (Array.isArray(req)) req.forEach((r) => handle(r).catch(() => {}));
    else handle(req).catch((e) => {
      if (req && req.id !== undefined) rpcError(req.id, -32603, String(e.message || e));
    });
  }
});
