// edge-pool-client.js — pool-backed Edge TTS with stock-worker fallback.
//
// The pool worker (src/edge-pool.txt) keeps one Edge WebSocket alive across
// utterances, so a long reply no longer pays the WSS handshake per chunk.
// This module owns that worker's lifecycle and falls back to the stock one-shot
// worker whenever the pool cannot produce audio (spawn error, early exit,
// timeout, ok:false, or an unreadable output file).
//
// Deliberately dependency-free: no @openchamber/sdk, no service/main.js import.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REQUEST_TIMEOUT_MS = 70_000;
const DEFAULT_VOICE = 'zh-CN-XiaoxuanNeural';
const DEFAULT_VALUE = 'default';

function workerEnv(extra = {}) {
  // ELECTRON_RUN_AS_NODE matters when process.execPath is the Electron binary.
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...extra };
}

function normalize(opts) {
  const o = opts || {};
  return {
    text: String(o.text ?? ''),
    voice: String(o.voice || DEFAULT_VOICE),
    rate: String(o.rate || DEFAULT_VALUE),
    pitch: String(o.pitch || DEFAULT_VALUE),
    volume: String(o.volume || DEFAULT_VALUE),
  };
}

/**
 * @param {{ poolSource: string, fallbackSource: string, cacheDir?: string }} options
 * @returns {{ synthesize: (o: {text: string, voice?: string, rate?: string, pitch?: string, volume?: string}) => Promise<Buffer>, stop: () => void }}
 */
export function createEdgeSynth({ poolSource, fallbackSource, cacheDir } = {}) {
  if (typeof poolSource !== 'string' || !poolSource.trim()) {
    throw new TypeError('createEdgeSynth: poolSource (JS source string) is required');
  }
  if (typeof fallbackSource !== 'string' || !fallbackSource.trim()) {
    throw new TypeError('createEdgeSynth: fallbackSource (JS source string) is required');
  }

  const dir = cacheDir ? path.resolve(String(cacheDir)) : path.join(os.tmpdir(), 'openchamber-edge-pool');

  // The pool child is long-lived and reused; requests are correlated by id.
  // The worker itself serializes requests, but we still track each one for
  // per-request timeouts and for fallback on failure.
  let pool = null; // { child, pending: Map<id, {resolve, reject, timer}>, dead }
  const fallbacks = new Set();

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
    try { p.child.kill('SIGTERM'); } catch { /* already gone */ }
  }

  function getPool() {
    if (pool && !pool.dead) return pool;

    const child = spawn(process.execPath, ['-e', poolSource], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: workerEnv(),
    });
    const p = { child, pending: new Map(), dead: false };
    pool = p;

    let buffer = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const entry = p.pending.get(msg && msg.id);
        if (!entry) continue;
        p.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(`pool speak failed: ${msg.error || 'unknown error'}`));
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });

    const died = (reason) => {
      if (p.dead) return;
      p.dead = true;
      if (pool === p) pool = null;
      const detail = stderr.trim() ? ` (${stderr.trim()})` : '';
      for (const [, entry] of p.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`pool worker exited: ${reason}${detail}`));
      }
      p.pending.clear();
    };
    child.stdin.on('error', (e) => died(`stdin error: ${e.message}`));
    child.on('error', (e) => died(`spawn error: ${e.message}`));
    child.on('close', (code, signal) => died(`exit code=${code} signal=${signal}`));

    return p;
  }

  function poolSpeak(p, req, outPath) {
    return new Promise((resolve, reject) => {
      if (p.dead) {
        reject(new Error('pool worker is dead'));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        p.pending.delete(id);
        // A late reply must not be misattributed to a newer request.
        if (pool === p) dropPool(`request timeout after ${REQUEST_TIMEOUT_MS}ms`);
        reject(new Error(`pool request timeout after ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      p.pending.set(id, { resolve, reject, timer });
      const line = JSON.stringify({
        id,
        op: 'speak',
        text: req.text,
        voice: req.voice,
        outPath,
        rate: req.rate,
        pitch: req.pitch,
        volume: req.volume,
      }) + '\n';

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
        ['-e', fallbackSource, req.voice, req.rate, req.pitch, req.volume],
        { stdio: ['pipe', 'pipe', 'pipe'], env: workerEnv({ DSH_TTS_OUT_DIR: dir }) },
      );
      fallbacks.add(child);

      let stdout = '';
      let stderr = '';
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
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        finish(new Error(`fallback worker timeout after ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
      child.stdin.on('error', (e) => finish(new Error(`fallback stdin error: ${e.message}`)));
      child.on('error', (e) => finish(new Error(`fallback spawn error: ${e.message}`)));
      child.on('close', () => {
        const okLine = stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.startsWith('OK '));
        const produced = okLine ? okLine.slice(3).trim() : '';
        if (!produced) {
          const detail = stderr.trim().split('\n').filter(Boolean).pop();
          finish(new Error(detail || stdout.trim() || 'fallback worker returned no audio path'));
          return;
        }
        finish(null, produced);
      });

      try { child.stdin.end(req.text + '\n'); }
      catch (e) { finish(e); }
    });
  }

  async function synthesize(opts) {
    const req = normalize(opts);
    if (!req.text) throw new Error('edge synth: empty text');
    await ensureDir();

    // 1) Preferred path: pooled worker, one socket for many utterances.
    const outPath = path.join(dir, `edge-pool-${Date.now()}-${randomUUID()}.mp3`);
    let reportedPath = null;
    try {
      const p = getPool();
      const res = await poolSpeak(p, req, outPath);
      reportedPath = res && res.path ? res.path : outPath;
      return await fs.promises.readFile(reportedPath);
    } catch {
      // Pool failed for this request; fall through to the stock worker.
    } finally {
      await fs.promises.unlink(outPath).catch(() => {});
      if (reportedPath && reportedPath !== outPath) {
        await fs.promises.unlink(reportedPath).catch(() => {});
      }
    }

    // 2) Fallback: one-shot stock worker, same OK <path> contract.
    let produced = null;
    try {
      produced = await fallbackSpeak(req);
      return await fs.promises.readFile(produced);
    } finally {
      if (produced) await fs.promises.unlink(produced).catch(() => {});
    }
  }

  function stop() {
    dropPool('stop()');
    for (const child of fallbacks) {
      try { child.kill('SIGTERM'); } catch { /* gone */ }
    }
    fallbacks.clear();
  }

  return { synthesize, stop };
}

export default createEdgeSynth;
