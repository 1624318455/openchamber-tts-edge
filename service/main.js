// src/service/main.js
import http from "node:http";
import { mkdirSync as mkdirSync3, readFileSync as readFileSync2, writeFileSync as writeFileSync3 } from "node:fs";
import os3 from "node:os";
import path4 from "node:path";

// src/edge-pool.txt
var edge_pool_default = `// edge-tts pool worker \u2014 one long-lived websocket, many utterances (Node >= 22).
// Protocol (line-delimited JSON on stdin/stdout):
//   in  {id, op:'warm'} | {id, text, voice, outPath, rate?, pitch?, volume?}
//   out {id, ok:true, path, bytes, ttfb, total, retries} | {id, ok:false, error}
// A dead socket is dropped and re-opened on the next utterance; a failed
// attempt retries once (same budget as the stock worker). stdin EOF (host
// gone) closes the socket and exits, so no orphan outlives the host.
const crypto = require('node:crypto');
const fs = require('node:fs');
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const WSS_BASE = 'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1';
const CRLF = String.fromCharCode(13, 10);
const LF = String.fromCharCode(10);
const WINDOWS_FILE_TIME_EPOCH = 11644473600n;
const ATTEMPT_TIMEOUT_MS = 20000;
const OPEN_TIMEOUT_MS = 15000;
const IDLE_CLOSE_MS = 300000;
function generateSecMsGecToken() {
  const ticks = BigInt(Math.floor(Date.now() / 1000) + Number(WINDOWS_FILE_TIME_EPOCH)) * 10000000n;
  const roundedTicks = ticks - (ticks % 3000000000n);
  const hash = crypto.createHash('sha256');
  hash.update(String(roundedTicks) + TRUSTED_CLIENT_TOKEN, 'ascii');
  return hash.digest('hex').toUpperCase();
}
function xmlEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
function isHardWorkerError(msg) {
  return /40[013]|1007|unsupported voice|empty text/i.test(String(msg || ''));
}
function send(obj) {
  try { process.stdout.write(JSON.stringify(obj) + LF); } catch (e) { /* host gone */ }
}
let ws = null;
let idleTimer = null;
let connectCount = 0;
function armIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(function () { closeSocket(); }, IDLE_CLOSE_MS);
  if (idleTimer.unref) idleTimer.unref();
}
function closeSocket() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const old = ws;
  ws = null;
  if (!old) return;
  try { old.onopen = null; old.onclose = null; old.onerror = null; old.onmessage = null; } catch (e) {}
  try { old.close(); } catch (e) {}
}
function connect() {
  return new Promise(function (resolve, reject) {
    const url = WSS_BASE + '?Ocp-Apim-Subscription-Key=' + TRUSTED_CLIENT_TOKEN + '&Sec-MS-GEC=' + generateSecMsGecToken() + '&Sec-MS-GEC-Version=1-' + CHROMIUM_FULL_VERSION + '&ConnectionId=' + crypto.randomBytes(16).toString('hex');
    const socket = new WebSocket(url, { headers: {
      'Pragma': 'no-cache',
      'Cache-Control': 'no-cache',
      'Origin': 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Accept-Language': 'en-US,en;q=0.9'
    } });
    socket.binaryType = 'arraybuffer';
    let settled = false;
    const timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch (e) {}
      reject('ws open timeout after ' + OPEN_TIMEOUT_MS + 'ms');
    }, OPEN_TIMEOUT_MS);
    socket.onopen = function () {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.onopen = null;
      socket.onclose = null;
      socket.onerror = null;
      connectCount++;
      resolve(socket);
    };
    socket.onerror = function (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject('ws open error (' + ((e && e.type) || 'error') + ')');
    };
    socket.onclose = function (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject('ws closed during open code=' + (e && e.code));
    };
  });
}
async function ensureSocket() {
  if (ws && ws.readyState === 1) return ws;
  closeSocket();
  ws = await connect();
  armIdle();
  return ws;
}
function speakOnce(socket, req) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let settled = false;
    let first = 0;
    const t0 = Date.now();
    const timer = setTimeout(function () {
      finish('timeout after ' + ATTEMPT_TIMEOUT_MS + 'ms without turn.end (endpoint slow or blocked)');
    }, ATTEMPT_TIMEOUT_MS);
    function finish(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      if (err) reject(err);
      else resolve({ buf: Buffer.concat(chunks), ttfb: first ? first - t0 : -1, total: Date.now() - t0 });
    }
    socket.onmessage = function (event) {
      if (settled) return;
      const data = event.data;
      if (typeof data === 'string') {
        if (data.indexOf('Path:turn.end') >= 0) finish(null);
        return;
      }
      const raw = Buffer.from(data);
      const marker = Buffer.from('Path:audio' + CRLF);
      const idx = raw.indexOf(marker);
      const body = idx >= 0 ? raw.subarray(idx + marker.length) : raw;
      if (body.length > 0) {
        if (!first) first = Date.now();
        chunks.push(body);
      }
    };
    socket.onerror = function (e) { finish('websocket error (' + ((e && e.type) || 'error') + ')'); };
    socket.onclose = function (e) { finish('closed code=' + (e && e.code) + ' reason=' + String((e && e.reason) || '').slice(0, 120)); };
    const voice = String(req.voice || 'zh-CN-XiaoxuanNeural');
    const parts = voice.split('-');
    const lang = parts.length >= 2 ? parts[0] + '-' + parts[1] : 'zh-CN';
    const speechConfig = { context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'true' }, outputFormat: 'audio-24khz-48kbitrate-mono-mp3' } } } };
    const ssml = '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="' + lang + '"><voice name="' + xmlEscape(voice) + '"><prosody rate="' + xmlEscape(String(req.rate || 'default')) + '" pitch="' + xmlEscape(String(req.pitch || 'default')) + '" volume="' + xmlEscape(String(req.volume || 'default')) + '">' + xmlEscape(String(req.text || '')) + '</prosody></voice></speak>';
    socket.send('Content-Type:application/json; charset=utf-8' + CRLF + 'Path:speech.config' + CRLF + CRLF + JSON.stringify(speechConfig));
    socket.send('X-RequestId:' + crypto.randomBytes(16).toString('hex') + CRLF + 'Content-Type:application/ssml+xml' + CRLF + 'Path:ssml' + CRLF + CRLF + ssml);
  });
}
async function handle(req) {
  if (req.op === 'warm') {
    try {
      await ensureSocket();
      armIdle();
      send({ id: req.id, ok: true, warm: true, connections: connectCount });
    } catch (e) {
      send({ id: req.id, ok: false, error: String((e && e.message) || e) });
    }
    return;
  }
  let lastErr = null;
  let retries = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const socket = await ensureSocket();
      const out = await speakOnce(socket, req);
      if (out.buf.length < 100) throw 'audio too small: ' + out.buf.length;
      fs.writeFileSync(req.outPath, out.buf);
      armIdle();
      send({ id: req.id, ok: true, path: req.outPath, bytes: out.buf.length, ttfb: out.ttfb, total: out.total, retries: retries, connections: connectCount });
      return;
    } catch (e) {
      lastErr = String((e && e.message) || e);
      closeSocket();
      if (isHardWorkerError(lastErr)) break;
      if (attempt === 0) { retries++; continue; }
    }
  }
  armIdle();
  send({ id: req.id, ok: false, error: lastErr });
}
let chain = Promise.resolve();
function enqueue(req) {
  chain = chain.then(function () {
    return handle(req).catch(function (e) {
      send({ id: req.id, ok: false, error: 'worker internal: ' + String((e && e.message) || e) });
    });
  });
}
let pendingLine = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', function (chunk) {
  pendingLine += chunk;
  let idx;
  while ((idx = pendingLine.indexOf(LF)) >= 0) {
    const line = pendingLine.slice(0, idx).trim();
    pendingLine = pendingLine.slice(idx + 1);
    if (!line) continue;
    let req = null;
    try { req = JSON.parse(line); } catch (e) { continue; }
    if (req && req.id) enqueue(req);
  }
});
process.stdin.on('end', function () { closeSocket(); process.exit(0); });
process.on('SIGTERM', function () { closeSocket(); process.exit(0); });
`;

// src/edge-worker.txt
var edge_worker_default = `// edge-tts-worker \u2014 zero-dependency Edge TTS synthesis (Node >= 22).
// Transient failures are retried once with backoff; auth/voice errors fail fast.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const WINDOWS_FILE_TIME_EPOCH = 11644473600n;
const WSS_BASE = 'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1';
const CRLF = String.fromCharCode(13, 10);
function generateSecMsGecToken() {
  const ticks = BigInt(Math.floor(Date.now() / 1000) + Number(WINDOWS_FILE_TIME_EPOCH)) * 10000000n;
  const roundedTicks = ticks - (ticks % 3000000000n);
  const hash = crypto.createHash('sha256');
  hash.update(String(roundedTicks) + TRUSTED_CLIENT_TOKEN, 'ascii');
  return hash.digest('hex').toUpperCase();
}
function readStdin() {
  return new Promise(function (resolve, reject) {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', function (c) { data += c; });
    process.stdin.on('end', function () { resolve(data); });
    process.stdin.on('error', reject);
  });
}
function xmlEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
function fail(msg) {
  console.error('ERR ' + msg);
  process.exit(1);
}
function isHardWorkerError(msg) {
  return /40[013]|1007|unsupported voice|empty text/i.test(String(msg || ''));
}
function synthesizeOnce(voice, text, outPath, lang, rate, pitch, volume) {
  return new Promise(function (resolve, reject) {
    const secMsGec = generateSecMsGecToken();
    const connectionId = crypto.randomBytes(16).toString('hex');
    const url = WSS_BASE + '?Ocp-Apim-Subscription-Key=' + TRUSTED_CLIENT_TOKEN + '&Sec-MS-GEC=' + secMsGec + '&Sec-MS-GEC-Version=1-' + CHROMIUM_FULL_VERSION + '&ConnectionId=' + connectionId;
    const ws = new WebSocket(url, {
      headers: {
        'Pragma': 'no-cache',
        'Cache-Control': 'no-cache',
        'Origin': 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    ws.binaryType = 'arraybuffer';
    const chunks = [];
    let settled = false;
    let pendingError = null;
    let errorTimer = null;
    function describeWsError(e) {
      try {
        if (!e || typeof e !== 'object') return 'websocket error: ' + String(e);
        const parts = [];
        if (e.type) parts.push('type=' + e.type);
        if (e.code !== undefined && e.code !== null && e.code !== '') parts.push('code=' + e.code);
        if (e.reason) parts.push('reason=' + String(e.reason).slice(0, 120));
        if (e.message) parts.push('message=' + String(e.message).slice(0, 200));
        else {
          const s = String(e);
          if (s && s !== '[object Event]' && s !== '[object ErrorEvent]' && s !== '[object Object]') {
            parts.push('detail=' + s.slice(0, 200));
          }
        }
        parts.push('url=api.msedgeservices.com/tts/v1');
        return 'websocket error (' + parts.join(' ') + ')';
      } catch (err) {
        return 'websocket error: ' + String(e);
      }
    }
    function finish() {
      if (settled) return;
      settled = true;
      if (errorTimer) { clearTimeout(errorTimer); errorTimer = null; }
      const buf = Buffer.concat(chunks);
      if (buf.length < 100) {
        try { ws.close(); } catch (e) {}
        reject('audio too small: ' + buf.length);
        return;
      }
      try {
        fs.writeFileSync(outPath, buf);
        try { ws.close(); } catch (e) {}
        resolve(buf.length);
      } catch (e) {
        reject('write ' + e.message);
      }
    }
    ws.onerror = function (e) {
      pendingError = describeWsError(e);
      if (errorTimer) clearTimeout(errorTimer);
      errorTimer = setTimeout(function () {
        if (!settled) {
          settled = true;
          errorTimer = null;
          reject(pendingError);
        }
      }, 1500);
    };
    ws.onclose = function (e) {
      if (settled) return;
      const code = e && e.code;
      const reason = e && e.reason;
      if (pendingError) {
        if (errorTimer) { clearTimeout(errorTimer); errorTimer = null; }
        settled = true;
        reject(pendingError + ' closed code=' + code + ' reason=' + String(reason || '').slice(0, 120));
        return;
      }
      reject('closed early code=' + code + ' reason=' + reason);
    };
    ws.onmessage = function (event) {
      if (settled) return;
      if (typeof event.data === 'string') {
        if (event.data.indexOf('Path:turn.end') >= 0) { finish(); return; }
        return;
      }
      const raw = Buffer.from(event.data);
      const marker = Buffer.from('Path:audio' + CRLF);
      const idx = raw.indexOf(marker);
      if (idx >= 0) {
        const body = raw.subarray(idx + marker.length);
        if (body.length > 0) chunks.push(body);
      } else if (raw.length > 0) {
        chunks.push(raw);
      }
    };
    ws.onopen = function () {
      const requestId = crypto.randomBytes(16).toString('hex');
      const speechConfig = { context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'true' }, outputFormat: 'audio-24khz-48kbitrate-mono-mp3' } } } };
      const ssml = '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="' + lang + '">' + '<voice name="' + xmlEscape(voice) + '">' + '<prosody rate="' + xmlEscape(rate) + '" pitch="' + xmlEscape(pitch) + '" volume="' + xmlEscape(volume) + '">' + xmlEscape(text) + '</prosody></voice></speak>';
      ws.send('Content-Type:application/json; charset=utf-8' + CRLF + 'Path:speech.config' + CRLF + CRLF + JSON.stringify(speechConfig));
      ws.send('X-RequestId:' + requestId + CRLF + 'Content-Type:application/ssml+xml' + CRLF + 'Path:ssml' + CRLF + CRLF + ssml);
    };
    setTimeout(function () {
      if (!settled) {
        settled = true;
        if (errorTimer) { clearTimeout(errorTimer); errorTimer = null; }
        try { ws.close(); } catch (e) {}
        reject('timeout after 20000ms without turn.end (endpoint slow or blocked)');
      }
    }, 20000);
  });
}
function findVoiceArgs() {
  const args = process.argv;
  const out = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--' || a === '-e') continue;
    if (a.indexOf('.cjs') >= 0 || a.indexOf('.mjs') >= 0 || a.indexOf('edge-tts-worker') >= 0) continue;
    out.push(a);
  }
  return out;
}
async function main() {
  const args = findVoiceArgs();
  const voice = args[0] || 'zh-CN-XiaoxuanNeural';
  const rate = args[1] || 'default';
  const pitch = args[2] || 'default';
  const volume = args[3] || 'default';
  const text = (await readStdin()).trim();
  if (!text) return fail('empty text');
  const vparts = String(voice).split('-');
  const lang = (vparts.length >= 2 ? vparts[0] + '-' + vparts[1] : 'zh-CN');
  const OUT_DIR = process.env.DSH_TTS_OUT_DIR || os.tmpdir();
  const outPath = path.join(OUT_DIR, 'dsh-tts-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.mp3');
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const size = await synthesizeOnce(voice, text, outPath, lang, rate, pitch, volume);
      console.log('OK ' + outPath);
      console.log('SIZE ' + size);
      process.exit(0);
    } catch (e) {
      lastErr = e;
      if (isHardWorkerError(String((e && e.message) || e))) break;
      if (attempt === 0) console.log('RETRY ' + String((e && e.message) || e).slice(0, 200));
      if (attempt === 0) await new Promise(function (r) { setTimeout(r, 800); });
    }
  }
  return fail(String(lastErr));
}
main().catch(function (e) {
  console.error('ERR fatal: ' + (e && e.stack ? e.stack : String(e)));
  process.exit(1);
});`;

// src/edge-pool-client.js
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var REQUEST_TIMEOUT_MS = 7e4;
var DEFAULT_VOICE = "zh-CN-XiaoxuanNeural";
var DEFAULT_VALUE = "default";
function workerEnv(extra = {}) {
  return { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...extra };
}
function normalize(opts) {
  const o = opts || {};
  return {
    text: String(o.text ?? ""),
    voice: String(o.voice || DEFAULT_VOICE),
    rate: String(o.rate || DEFAULT_VALUE),
    pitch: String(o.pitch || DEFAULT_VALUE),
    volume: String(o.volume || DEFAULT_VALUE)
  };
}
function createEdgeSynth({ poolSource, fallbackSource, cacheDir } = {}) {
  if (typeof poolSource !== "string" || !poolSource.trim()) {
    throw new TypeError("createEdgeSynth: poolSource (JS source string) is required");
  }
  if (typeof fallbackSource !== "string" || !fallbackSource.trim()) {
    throw new TypeError("createEdgeSynth: fallbackSource (JS source string) is required");
  }
  const dir = cacheDir ? path.resolve(String(cacheDir)) : path.join(os.tmpdir(), "openchamber-edge-pool");
  let pool = null;
  const fallbacks = /* @__PURE__ */ new Set();
  async function ensureDir() {
    await fs.promises.mkdir(dir, { recursive: true });
  }
  function dropPool(reason) {
    const p = pool;
    pool = null;
    if (!p) return;
    p.dead = true;
    for (const [, entry] of p.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`pool worker unavailable: ${reason}`));
    }
    p.pending.clear();
    try {
      p.child.kill("SIGTERM");
    } catch {
    }
  }
  function getPool() {
    if (pool && !pool.dead) return pool;
    const child = spawn(process.execPath, ["-e", poolSource], {
      stdio: ["pipe", "pipe", "pipe"],
      env: workerEnv()
    });
    const p = { child, pending: /* @__PURE__ */ new Map(), dead: false };
    pool = p;
    let buffer = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const entry = p.pending.get(msg && msg.id);
        if (!entry) continue;
        p.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(`pool speak failed: ${msg.error || "unknown error"}`));
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => {
      stderr = (stderr + c).slice(-4e3);
    });
    const died = (reason) => {
      if (p.dead) return;
      p.dead = true;
      if (pool === p) pool = null;
      const detail = stderr.trim() ? ` (${stderr.trim()})` : "";
      for (const [, entry] of p.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`pool worker exited: ${reason}${detail}`));
      }
      p.pending.clear();
    };
    child.stdin.on("error", (e) => died(`stdin error: ${e.message}`));
    child.on("error", (e) => died(`spawn error: ${e.message}`));
    child.on("close", (code, signal) => died(`exit code=${code} signal=${signal}`));
    return p;
  }
  function poolSpeak(p, req, outPath) {
    return new Promise((resolve, reject) => {
      if (p.dead) {
        reject(new Error("pool worker is dead"));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        p.pending.delete(id);
        if (pool === p) dropPool(`request timeout after ${REQUEST_TIMEOUT_MS}ms`);
        reject(new Error(`pool request timeout after ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      p.pending.set(id, { resolve, reject, timer });
      const line = JSON.stringify({
        id,
        op: "speak",
        text: req.text,
        voice: req.voice,
        outPath,
        rate: req.rate,
        pitch: req.pitch,
        volume: req.volume
      }) + "\n";
      try {
        p.child.stdin.write(line, (err) => {
          if (!err) return;
          if (p.pending.delete(id)) clearTimeout(timer);
          reject(new Error(`pool stdin write failed: ${err.message}`));
        });
      } catch (e) {
        if (p.pending.delete(id)) clearTimeout(timer);
        reject(e);
      }
    });
  }
  function fallbackSpeak(req) {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["-e", fallbackSource, req.voice, req.rate, req.pitch, req.volume],
        { stdio: ["pipe", "pipe", "pipe"], env: workerEnv({ DSH_TTS_OUT_DIR: dir }) }
      );
      fallbacks.add(child);
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timer = null;
      const finish = (err, produced) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fallbacks.delete(child);
        if (err) reject(err);
        else resolve(produced);
      };
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
        }
        finish(new Error(`fallback worker timeout after ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => {
        stdout += c;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c) => {
        stderr = (stderr + c).slice(-4e3);
      });
      child.stdin.on("error", (e) => finish(new Error(`fallback stdin error: ${e.message}`)));
      child.on("error", (e) => finish(new Error(`fallback spawn error: ${e.message}`)));
      child.on("close", () => {
        const okLine = stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.startsWith("OK "));
        const produced = okLine ? okLine.slice(3).trim() : "";
        if (!produced) {
          const detail = stderr.trim().split("\n").filter(Boolean).pop();
          finish(new Error(detail || stdout.trim() || "fallback worker returned no audio path"));
          return;
        }
        finish(null, produced);
      });
      try {
        child.stdin.end(req.text + "\n");
      } catch (e) {
        finish(e);
      }
    });
  }
  async function synthesize2(opts) {
    const req = normalize(opts);
    if (!req.text) throw new Error("edge synth: empty text");
    await ensureDir();
    const outPath = path.join(dir, `edge-pool-${Date.now()}-${randomUUID()}.mp3`);
    let reportedPath = null;
    try {
      const p = getPool();
      const res = await poolSpeak(p, req, outPath);
      reportedPath = res && res.path ? res.path : outPath;
      return await fs.promises.readFile(reportedPath);
    } catch {
    } finally {
      await fs.promises.unlink(outPath).catch(() => {
      });
      if (reportedPath && reportedPath !== outPath) {
        await fs.promises.unlink(reportedPath).catch(() => {
        });
      }
    }
    let produced = null;
    try {
      produced = await fallbackSpeak(req);
      return await fs.promises.readFile(produced);
    } finally {
      if (produced) await fs.promises.unlink(produced).catch(() => {
      });
    }
  }
  function stop() {
    dropPool("stop()");
    for (const child of fallbacks) {
      try {
        child.kill("SIGTERM");
      } catch {
      }
    }
    fallbacks.clear();
  }
  return { synthesize: synthesize2, stop };
}

// src/audio-cache.js
import { createHash } from "node:crypto";
import {
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  mkdirSync
} from "node:fs";
import path2 from "node:path";
var SUFFIX = ".cache";
var FILE_RE = /^[A-Za-z0-9_-]+\.cache$/u;
var TEMP_RE = /^\.[A-Za-z0-9_-]+\.\d+\.[a-f0-9]+\.tmp$/u;
var KEY_RE = /^[A-Za-z0-9_-]{1,128}$/u;
function createAudioCache({
  dir,
  maxEntries = 60,
  maxBytes = 200 * 1024 * 1024,
  ttlMs = 2 * 60 * 60 * 1e3
} = {}) {
  if (typeof dir !== "string" || !dir) throw new TypeError("dir must be a non-empty string");
  const cacheDir = path2.resolve(dir);
  mkdirSync(cacheDir, { recursive: true });
  const entryPath = (key) => path2.join(cacheDir, `${key}${SUFFIX}`);
  function assertKey(key) {
    if (typeof key !== "string" || !KEY_RE.test(key)) throw new TypeError("invalid cache key");
    return key;
  }
  function listEntries() {
    const out = [];
    for (const name of readdirSync(cacheDir)) {
      if (!FILE_RE.test(name)) continue;
      const file = path2.join(cacheDir, name);
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      out.push({ name, file, size: stat.size, mtimeMs: stat.mtimeMs, atimeMs: stat.atimeMs });
    }
    return out;
  }
  function isExpired(entry, now = Date.now()) {
    return ttlMs > 0 && now - entry.mtimeMs > ttlMs;
  }
  function keyOf(text, voice, rate, pitch, volume) {
    const parts = [text, voice, rate, pitch, volume].map((value) => value == null ? "" : String(value));
    return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex");
  }
  function get(key) {
    assertKey(key);
    const file = entryPath(key);
    let stat;
    try {
      stat = statSync(file);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
    if (!stat.isFile()) return null;
    if (ttlMs > 0 && Date.now() - stat.mtimeMs > ttlMs) {
      try {
        unlinkSync(file);
      } catch {
      }
      return null;
    }
    let buffer;
    try {
      buffer = readFileSync(file);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    try {
      utimesSync(file, /* @__PURE__ */ new Date(), new Date(stat.mtimeMs));
    } catch {
    }
    return buffer;
  }
  function set(key, buffer) {
    assertKey(key);
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? "");
    const finalPath = entryPath(key);
    const tmp = path2.join(
      cacheDir,
      `.${key}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
    );
    writeFileSync(tmp, data);
    let done = false;
    try {
      try {
        renameSync(tmp, finalPath);
      } catch (error) {
        if (error.code !== "EEXIST" && process.platform !== "win32") throw error;
        try {
          unlinkSync(finalPath);
        } catch {
        }
        renameSync(tmp, finalPath);
      }
      done = true;
    } finally {
      if (!done) {
        try {
          unlinkSync(tmp);
        } catch {
        }
      }
    }
  }
  function prune() {
    const entries = listEntries();
    const expired = entries.filter((entry) => isExpired(entry));
    const expiredSet = new Set(expired);
    let removed = 0;
    let bytes = 0;
    for (const entry of expired) {
      try {
        unlinkSync(entry.file);
        removed += 1;
        bytes += entry.size;
      } catch {
      }
    }
    const live = entries.filter((entry) => !expiredSet.has(entry));
    live.sort((a, b) => a.atimeMs - b.atimeMs || a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    let count = live.length;
    let total = live.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of live) {
      if (count <= maxEntries && total <= maxBytes) break;
      try {
        unlinkSync(entry.file);
        removed += 1;
        bytes += entry.size;
        count -= 1;
        total -= entry.size;
      } catch {
      }
    }
    return { removed, bytes };
  }
  function clear() {
    let removed = 0;
    for (const name of readdirSync(cacheDir)) {
      if (!FILE_RE.test(name) && !TEMP_RE.test(name)) continue;
      try {
        unlinkSync(path2.join(cacheDir, name));
        removed += 1;
      } catch {
      }
    }
    return removed;
  }
  function stats() {
    const entries = listEntries();
    return {
      entries: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.size, 0)
    };
  }
  return { keyOf, get, set, prune, clear, stats };
}

// src/playback.js
import { spawn as spawn2, spawnSync } from "node:child_process";
import { mkdirSync as mkdirSync2, mkdtempSync, rmSync, writeFileSync as writeFileSync2 } from "node:fs";
import os2 from "node:os";
import path3 from "node:path";

// src/text-split.js
var MAIN_SPLIT = /(?<=[。！？!?；;\n])\s*/u;
var SUB_SPLIT = /(?<=[，,、])\s*/u;
var BOUNDARY_RE = /[\s，。！？!?；;、,.：:]/u;
var URL_RE = /\b(?:https?|ftp):\/\/(?:[^\s<>"'）)】\]，。！？；、：.]|\.(?![\u4e00-\u9fff]))+/giu;
var EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/giu;
var VERSION_RE = /\bv?\d+(?:\.\d+){2,}\b/giu;
var DECIMAL_RE = /\b\d+\.\d+\b/gu;
var ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
var ORPHAN_MIN = 8;
var DEFAULT_MAX = 800;
function normalizeMax(maxChars) {
  const value = Number(maxChars);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_MAX;
}
function makeToken(length, used) {
  let token;
  do {
    let out = "";
    for (let i = 0; i < length; i += 1) {
      out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    }
    token = out;
  } while (used.has(token));
  used.add(token);
  return token;
}
function protect(text) {
  const map = /* @__PURE__ */ new Map();
  const used = /* @__PURE__ */ new Set();
  const patterns = [URL_RE, EMAIL_RE, VERSION_RE, DECIMAL_RE];
  let guarded = text;
  for (const pattern of patterns) {
    guarded = guarded.replace(pattern, (match) => {
      const original = match.includes("://") ? match.replace(/[.,;:!?]+$/u, "") : match;
      if (!original) return match;
      const token = makeToken(original.length, used);
      map.set(token, original);
      return token;
    });
  }
  return { guarded, tokens: [...map.keys()], map };
}
function restore(text, map) {
  let out = text;
  for (const [token, original] of map) out = out.split(token).join(original);
  return out;
}
function tokenRanges(piece, tokens) {
  const ranges = [];
  for (const token of tokens) {
    let from = 0;
    let index;
    while ((index = piece.indexOf(token, from)) !== -1) {
      ranges.push({ start: index, end: index + token.length });
      from = index + token.length;
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}
function safeEnd(piece, limit, ranges) {
  const minCut = Math.max(1, Math.floor(limit * 0.6));
  const upper = Math.min(limit, piece.length);
  let cut = -1;
  for (let i = upper; i >= minCut; i -= 1) {
    if (BOUNDARY_RE.test(piece[i - 1])) {
      cut = i;
      break;
    }
  }
  if (cut < 0) {
    cut = upper < piece.length && BOUNDARY_RE.test(piece[upper]) ? upper : upper;
  }
  const inside = ranges.find((r) => cut > r.start && cut < r.end);
  if (inside) {
    cut = inside.start > 0 && inside.start >= minCut ? inside.start : inside.end;
  }
  if (cut <= 0) cut = upper;
  if (cut > piece.length) cut = piece.length;
  return cut;
}
function hardCut(piece, limit, tokens) {
  const out = [];
  let rest = piece;
  while (rest.length > limit) {
    const cut = safeEnd(rest, limit, tokenRanges(rest, tokens));
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}
function splitText(text, maxChars = DEFAULT_MAX, keepSentences = false) {
  const raw = text == null ? "" : String(text);
  if (!raw.trim()) return [];
  const limit = normalizeMax(maxChars);
  const { guarded, tokens, map } = protect(raw.replace(/\r\n?/gu, "\n"));
  if (!guarded.trim()) return [];
  const sentences = guarded.split(MAIN_SPLIT).filter((part) => part.length > 0);
  const pieces = [];
  for (const sentence of sentences) {
    if (sentence.length <= limit) {
      pieces.push(sentence);
      continue;
    }
    const subParts = sentence.split(SUB_SPLIT).filter((part) => part.length > 0);
    for (const subPart of subParts.length > 1 ? subParts : [sentence]) {
      if (subPart.length <= limit) pieces.push(subPart);
      else pieces.push(...hardCut(subPart, limit, tokens));
    }
  }
  const chunks = [];
  if (keepSentences) {
    for (const piece of pieces) {
      const trimmed = piece.trim();
      if (trimmed) chunks.push(trimmed);
    }
    return chunks.map((chunk) => restore(chunk, map)).filter((chunk) => chunk.length > 0);
  }
  let current = "";
  for (const piece of pieces) {
    if (current && current.length + piece.length > limit) {
      chunks.push(current);
      current = "";
    }
    current += piece;
  }
  if (current) chunks.push(current);
  if (chunks.length > 1) {
    const last = chunks[chunks.length - 1];
    if (last.length < ORPHAN_MIN) {
      const prev = chunks.length - 2;
      if (chunks[prev].length + last.length <= limit) {
        chunks[prev] += last;
        chunks.pop();
      }
    }
  }
  return chunks.map((chunk) => restore(chunk, map)).filter((chunk) => chunk.length > 0);
}

// src/playback.js
var CHUNK_LIMIT = 800;
var PREWARM = 2;
function simDelay() {
  const n = Number(process.env.OCTTS_PLAY_DELAY_MS ?? 20);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var splitIntoChunks = (text, maxLen = CHUNK_LIMIT) => splitText(text, maxLen, true);
function clampSpeed(speed) {
  const n = Number(speed);
  if (!Number.isFinite(n)) return 1;
  return Math.min(2, Math.max(0.5, n));
}
function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once("close", finish);
  });
}
var ffplayCache;
function hasFFplay() {
  if (ffplayCache !== void 0) return ffplayCache;
  try {
    const r = spawnSync("ffplay", ["-hide_banner", "-version"], { stdio: "ignore", timeout: 3e3 });
    ffplayCache = !r.error && r.status === 0;
  } catch {
    ffplayCache = false;
  }
  return ffplayCache;
}
var afplayCache;
function hasAfplay() {
  if (afplayCache !== void 0) return afplayCache;
  try {
    const r = spawnSync("afplay", ["-h"], { stdio: "ignore", timeout: 3e3 });
    afplayCache = !r.error;
  } catch {
    afplayCache = false;
  }
  return afplayCache;
}
function createPlayback({ cacheDir, synth, onProgress } = {}) {
  if (typeof synth !== "function") throw new TypeError("createPlayback: synth \u5FC5\u987B\u662F async \u51FD\u6570");
  const dir = cacheDir || path3.join(os2.tmpdir(), "openchamber-playback");
  try {
    mkdirSync2(dir, { recursive: true });
  } catch {
  }
  let nextId = 1;
  let currentJob = null;
  const state = { playing: false, index: 0, total: 0, lastText: "", error: null };
  function report(job) {
    if (currentJob !== job) return;
    if (typeof onProgress === "function") {
      try {
        onProgress({ id: job.id, index: job.index, total: job.total, playing: job.playing });
      } catch {
      }
    }
    state.playing = job.playing;
    state.index = job.index;
    state.total = job.total;
    state.error = job.error;
  }
  function setIndex(job, n) {
    job.index = n;
    report(job);
  }
  function cleanupTemp(job) {
    for (const d of job.tempDirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
      }
    }
    job.tempDirs.clear();
  }
  function cancel(job) {
    job.cancelled = true;
    if (job.player) {
      try {
        job.player.kill();
      } catch {
      }
    }
    cleanupTemp(job);
    job.playing = false;
    report(job);
    if (currentJob === job) currentJob = null;
  }
  async function safeSynth(job, chunkText, settings) {
    if (job.cancelled) return null;
    const out = await synth({
      text: chunkText,
      voice: settings.voice,
      rate: settings.rate,
      pitch: settings.pitch,
      volume: settings.volume
    });
    if (job.cancelled) return null;
    if (out == null) return Buffer.alloc(0);
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  }
  function makeNullPlayer(job) {
    job.playerKind = "null";
    return {
      kind: "null",
      async write() {
        await sleep(simDelay());
      },
      async close() {
      },
      kill() {
      }
    };
  }
  function makeFFplayPlayer(job, speed) {
    job.playerKind = "ffplay";
    const child = spawn2("ffplay", [
      "-i",
      "-",
      "-nodisp",
      "-autoexit",
      "-loglevel",
      "quiet",
      "-af",
      `atempo=${clampSpeed(speed)}`
    ], { stdio: ["pipe", "ignore", "ignore"] });
    let closed = false;
    child.on("error", (e) => {
      job.spawnError = e;
    });
    child.on("close", () => {
      closed = true;
    });
    if (child.stdin) child.stdin.on("error", () => {
    });
    job.playerProcess = child;
    return {
      kind: "ffplay",
      get spawnError() {
        return job.spawnError;
      },
      async write(buf) {
        if (job.cancelled || closed || job.spawnError) return;
        const stdin = child.stdin;
        if (!stdin || stdin.destroyed) return;
        const ok = stdin.write(buf);
        if (!ok) {
          await new Promise((resolve) => {
            const cleanup = () => {
              stdin.off("drain", onDrain);
              child.off("close", onClose);
              resolve();
            };
            const onDrain = () => {
              cleanup();
            };
            const onClose = () => {
              cleanup();
            };
            stdin.once("drain", onDrain);
            child.once("close", onClose);
          });
        }
      },
      async close() {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
        await waitForExit(child, 5e3);
        job.playerProcess = null;
      },
      kill() {
        try {
          if (!child.killed) child.kill("SIGTERM");
        } catch {
        }
      }
    };
  }
  function makeAfplayPlayer(job, speed, prewarmed) {
    job.playerKind = "afplay";
    const tmp = mkdtempSync(path3.join(dir, "playback-"));
    job.tempDirs.add(tmp);
    const file = path3.join(tmp, "prewarm.mp3");
    writeFileSync2(file, Buffer.concat(prewarmed.length ? prewarmed : [Buffer.alloc(0)]));
    const child = spawn2("afplay", ["-r", String(clampSpeed(speed)), file], { stdio: "ignore" });
    child.on("error", (e) => {
      job.spawnError = e;
    });
    job.playerProcess = child;
    return {
      kind: "afplay",
      get spawnError() {
        return job.spawnError;
      },
      async write() {
      },
      async close() {
        await waitForExit(child, 15e3);
        job.playerProcess = null;
        cleanupTemp(job);
      },
      kill() {
        try {
          if (!child.killed) child.kill("SIGTERM");
        } catch {
        }
        cleanupTemp(job);
      }
    };
  }
  function startPlayer(job, speed, prewarmed) {
    if (process.env.OCTTS_NO_PLAY === "1") return makeNullPlayer(job);
    if (hasFFplay()) return makeFFplayPlayer(job, speed);
    if (hasAfplay()) return makeAfplayPlayer(job, speed, prewarmed);
    throw new Error("\u6CA1\u6709\u53EF\u7528\u7684\u64AD\u653E\u5668\uFF08\u9700\u8981 ffplay \u6216 afplay\uFF09");
  }
  async function run(job, chunks, settings, speed) {
    try {
      const prewarmCount = Math.min(PREWARM, chunks.length);
      const prewarmed = [];
      for (let i = 0; i < prewarmCount; i++) {
        const buf = await safeSynth(job, chunks[i], settings);
        if (job.cancelled) return;
        prewarmed.push(buf);
      }
      if (job.cancelled) return;
      const player = startPlayer(job, speed, prewarmed);
      job.player = player;
      job.playing = true;
      report(job);
      if (player.kind === "afplay") {
        setIndex(job, prewarmCount);
      } else {
        for (let i = 0; i < prewarmCount; i++) {
          if (job.cancelled) return;
          await player.write(prewarmed[i]);
          setIndex(job, i + 1);
        }
        for (let i = prewarmCount; i < chunks.length; i++) {
          if (job.cancelled) return;
          const buf = await safeSynth(job, chunks[i], settings);
          if (job.cancelled || !buf) return;
          await player.write(buf);
          setIndex(job, i + 1);
        }
      }
      await player.close();
      if (job.spawnError) throw job.spawnError;
    } catch (error) {
      job.error = error?.message || String(error);
      if (job.player) {
        try {
          job.player.kill();
        } catch {
        }
      }
      cleanupTemp(job);
    } finally {
      if (job.cancelled) return;
      job.playing = false;
      report(job);
      cleanupTemp(job);
      job.player = null;
      if (currentJob === job) currentJob = null;
    }
  }
  return {
    /**
     * 立即返回 job 描述，不等待合成。后台：分块 → 预热前 2 块 → 启动播放器
     * → 边播边合成。新调用会打断旧朗读。
     */
    play(text, settings = {}, { speed = 1 } = {}) {
      if (currentJob) cancel(currentJob);
      const chunks = splitIntoChunks(text);
      const job = {
        id: nextId++,
        total: chunks.length,
        index: 0,
        playing: false,
        cancelled: false,
        error: null,
        player: null,
        playerProcess: null,
        playerKind: null,
        spawnError: null,
        tempDirs: /* @__PURE__ */ new Set()
      };
      currentJob = job;
      state.playing = false;
      state.index = 0;
      state.total = chunks.length;
      state.lastText = String(text ?? "").slice(0, 160);
      state.error = null;
      report(job);
      if (!chunks.length) {
        job.error = "\u6CA1\u6709\u53EF\u6717\u8BFB\u7684\u6587\u5B57";
        state.error = job.error;
        job.playing = false;
        report(job);
        currentJob = null;
        return { id: job.id, total: 0, index: 0 };
      }
      queueMicrotask(() => {
        run(job, chunks, settings || {}, speed).catch((error) => {
          if (job.cancelled) return;
          job.error = error?.message || String(error);
          job.playing = false;
          report(job);
          cleanupTemp(job);
          if (currentJob === job) currentJob = null;
        });
      });
      return { id: job.id, total: job.total, index: 0 };
    },
    /** 立即 kill 播放进程、取消合成链（忽略其后续结果）、清理临时文件。 */
    stop() {
      const job = currentJob;
      if (!job) {
        state.playing = false;
        return { stopped: false };
      }
      cancel(job);
      return { stopped: true };
    },
    status() {
      return {
        playing: state.playing,
        index: state.index,
        total: state.total,
        lastText: state.lastText,
        error: state.error
      };
    }
  };
}

// src/service/main.js
var PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN || "";
var DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR || path4.join(os3.tmpdir(), "openchamber-edge-tts");
var CACHE_DIR = path4.join(DATA_DIR, "cache");
var AUDIO_CACHE_DIR = path4.join(DATA_DIR, "audio-cache");
var SETTINGS_FILE = path4.join(DATA_DIR, "settings.json");
if (!PORT || !TOKEN) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
mkdirSync3(CACHE_DIR, { recursive: true });
var VOICES = [
  "zh-CN-XiaoxuanNeural",
  "zh-CN-XiaoxiaoNeural",
  "zh-CN-XiaoyiNeural",
  "zh-CN-YunxiNeural",
  "zh-CN-YunyangNeural",
  "zh-CN-YunjianNeural",
  "zh-CN-YunxiaNeural",
  "zh-CN-liaoning-XiaobeiNeural",
  "zh-CN-shaanxi-XiaoniNeural",
  "zh-TW-HsiaoChenNeural",
  "zh-TW-HsiaoYuNeural",
  "zh-TW-YunJheNeural",
  "zh-HK-HiuGaaiNeural",
  "zh-HK-HiuMaanNeural",
  "zh-HK-WanLungNeural",
  "en-US-AriaNeural",
  "en-US-JennyNeural",
  "en-US-GuyNeural",
  "en-GB-SoniaNeural",
  "ja-JP-NanamiNeural",
  "ko-KR-SunHiNeural",
  "fr-FR-DeniseNeural",
  "ru-RU-SvetlanaNeural",
  "ru-RU-DmitryNeural"
];
var ALLOWED = {
  rate: /* @__PURE__ */ new Set(["default", "x-slow", "slow", "medium", "fast", "x-fast"]),
  pitch: /* @__PURE__ */ new Set(["default", "x-low", "low", "medium", "high", "x-high"]),
  volume: /* @__PURE__ */ new Set(["default", "silent", "x-low", "low", "medium", "high", "x-high"])
};
var DEFAULTS = {
  voice: "zh-CN-XiaoxuanNeural",
  rate: "default",
  pitch: "default",
  volume: "default",
  speed: 1,
  autoRead: false
};
var MAX_TEXT = 2e4;
var CHUNK_SIZE = 800;
function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
      if (raw.length > 1024 * 1024) {
        reject(new Error("\u8BF7\u6C42\u4F53\u8FC7\u5927"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}
function loadSettings() {
  try {
    const saved = JSON.parse(readSettingsFile());
    return normalizeSettings(saved);
  } catch {
    return { ...DEFAULTS };
  }
}
function readSettingsFile() {
  return readFileSync2(SETTINGS_FILE, "utf8");
}
function normalizeSettings(input) {
  const source = input && typeof input === "object" ? input : {};
  const voice = typeof source.voice === "string" && /^[a-zA-Z-]{2,80}$/.test(source.voice) ? source.voice : DEFAULTS.voice;
  const out = { voice };
  for (const key of ["rate", "pitch", "volume"]) {
    out[key] = ALLOWED[key].has(source[key]) ? source[key] : DEFAULTS[key];
  }
  const speed = Number(source.speed);
  out.speed = Number.isFinite(speed) ? Math.min(2, Math.max(0.5, speed)) : DEFAULTS.speed;
  out.autoRead = source.autoRead === true;
  return out;
}
function saveSettings(value) {
  const settings = normalizeSettings(value);
  writeFileSync3(SETTINGS_FILE, JSON.stringify(settings, null, 2) + "\n");
  return settings;
}
function cleanForSpeech(text) {
  return String(text || "").replace(/```[\s\S]*?```/g, " ").replace(/`([^`]+)`/g, "$1").replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/^#{1,6}\s*/gm, "").replace(/[*_~>]/g, "").replace(/\s+/g, " ").trim();
}
var edge = createEdgeSynth({ poolSource: edge_pool_default, fallbackSource: edge_worker_default, cacheDir: CACHE_DIR });
var audioCache = createAudioCache({
  dir: AUDIO_CACHE_DIR,
  maxEntries: 60,
  maxBytes: 200 * 1024 * 1024,
  ttlMs: 2 * 60 * 60 * 1e3
});
async function synthChunk(text, settings) {
  const clean = cleanForSpeech(text);
  if (!clean) throw new Error("\u6CA1\u6709\u53EF\u6717\u8BFB\u7684\u6587\u5B57");
  const key = audioCache.keyOf(clean, settings.voice, settings.rate, settings.pitch, settings.volume);
  const hit = audioCache.get(key);
  if (hit) return hit;
  const audio = await edge.synthesize({
    text: clean,
    voice: settings.voice,
    rate: settings.rate,
    pitch: settings.pitch,
    volume: settings.volume
  });
  audioCache.set(key, audio);
  return audio;
}
async function synthesize(text, settings) {
  const chunks = splitText(cleanForSpeech(text), CHUNK_SIZE);
  if (!chunks.length) throw new Error("\u6CA1\u6709\u53EF\u6717\u8BFB\u7684\u6587\u5B57");
  const pieces = [];
  for (const chunk of chunks) pieces.push(await synthChunk(chunk, settings));
  return Buffer.concat(pieces);
}
var playback = null;
var progress = { index: 0, total: 0, playing: false };
function getPlayback() {
  if (!playback) {
    playback = createPlayback({
      cacheDir: CACHE_DIR,
      synth: (request) => synthChunk(request.text, normalizeSettings(request)),
      onProgress: (event) => {
        progress = { index: event.index, total: event.total, playing: event.playing };
      }
    });
  }
  return playback;
}
function startPlayback(text, settings) {
  const clean = cleanForSpeech(text);
  if (!clean) throw new Error("\u6CA1\u6709\u53EF\u6717\u8BFB\u7684\u6587\u5B57");
  progress = { index: 0, total: 0, playing: false };
  return getPlayback().play(clean, settings, { speed: settings.speed });
}
function stopPlayback() {
  const result = getPlayback().stop();
  edge.stop();
  progress = { index: 0, total: 0, playing: false };
  return result;
}
var server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  let url;
  try {
    url = new URL(req.url || "/", "http://127.0.0.1");
  } catch {
    json(res, 400, { error: "bad-url" });
    return;
  }
  try {
    if (url.pathname === "/health") {
      json(res, 200, { ok: true, version: "0.3.0" });
      return;
    }
    if (url.pathname === "/voices") {
      json(res, 200, { voices: VOICES });
      return;
    }
    if (url.pathname === "/settings" && req.method === "GET") {
      json(res, 200, loadSettings());
      return;
    }
    if (url.pathname === "/settings" && req.method === "POST") {
      json(res, 200, saveSettings(JSON.parse(await readBody(req) || "{}")));
      return;
    }
    if (url.pathname === "/speak" && req.method === "POST") {
      const body = JSON.parse(await readBody(req) || "{}");
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim()) {
        json(res, 400, { error: "text is required" });
        return;
      }
      if (text.length > MAX_TEXT) {
        json(res, 400, { error: `text too long (max ${MAX_TEXT})` });
        return;
      }
      const settings = normalizeSettings({ ...loadSettings(), ...body });
      const audio = await synthesize(text, settings);
      const encoded = audio.toString("base64");
      if (encoded.length > 7e6) {
        json(res, 400, { error: "\u97F3\u9891\u8FC7\u957F\uFF0C\u8D85\u8FC7\u6587\u672C\u901A\u9053\u4E0A\u9650\uFF0C\u8BF7\u7F29\u77ED\u6587\u672C" });
        return;
      }
      json(res, 200, { format: "base64", bytes: audio.length, audio: encoded });
      return;
    }
    if (url.pathname === "/play" && req.method === "POST") {
      const body = JSON.parse(await readBody(req) || "{}");
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim()) {
        json(res, 400, { error: "text is required" });
        return;
      }
      const settings = normalizeSettings({ ...loadSettings(), ...body });
      const job = startPlayback(text, settings);
      json(res, 200, { ok: true, queued: true, ...job });
      return;
    }
    if (url.pathname === "/stop" && req.method === "POST") {
      json(res, 200, { ok: true, ...stopPlayback() });
      return;
    }
    if (url.pathname === "/status" && req.method === "GET") {
      const state = playback ? playback.status() : { playing: false, index: 0, total: 0, lastText: "", error: null };
      json(res, 200, {
        playing: state.playing,
        index: progress.index || state.index,
        total: progress.total || state.total,
        lastText: state.lastText,
        error: state.error,
        settings: loadSettings()
      });
      return;
    }
    if (url.pathname === "/session-events" && req.method === "POST") {
      const body = JSON.parse(await readBody(req) || "{}");
      const settings = loadSettings();
      const reply = body?.content?.type === "turn-finished" ? body.content.reply : "";
      if (settings.autoRead && typeof reply === "string" && reply.trim()) {
        startPlayback(reply, settings);
      }
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/cache-info" && req.method === "GET") {
      audioCache.prune();
      json(res, 200, audioCache.stats());
      return;
    }
    if (url.pathname === "/cache-clear" && req.method === "POST") {
      audioCache.clear();
      json(res, 200, { ok: true });
      return;
    }
    json(res, 404, { error: "not-found" });
  } catch (error) {
    json(res, 500, { error: error.message || String(error) });
  }
});
server.listen(PORT, "127.0.0.1");
