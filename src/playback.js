// src/playback.js — 自适应流式 TTS 播放模块（独立于 service / panel）。
//
// 设计要点：
//   1. 先按句分块，预热前 2 块，再启动播放器；
//   2. macOS 优先 ffplay 从 stdin 流式收 MP3，播放当前块时后台继续合成后续块
//      （写 stdin 遇到反压时等待 'drain'，天然把合成速度跟播放速度对齐）；
//   3. ffplay 不可用回退 afplay -r <speed> <临时文件>。回退限制：afplay 只能
//      读文件、不能从 stdin 收流，因此回退模式只播放预热块（前 2 块），
//      其余块不会在本次朗读中播出，并且 index 只推进到预热块数；
//   4. OCTTS_NO_PLAY=1 时用空播放器跑完整状态机，便于测试，不出声。
//
// 本模块只依赖 Node 内置模块；synth 由调用方注入，不触碰 @openchamber/sdk。

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitText } from './text-split.js';

const CHUNK_LIMIT = 800;
const PREWARM = 2;

/** 测试用：空播放器每“播放”一块的模拟耗时，可被 OCTTS_PLAY_DELAY_MS 调整。 */
function simDelay() {
  const n = Number(process.env.OCTTS_PLAY_DELAY_MS ?? 20);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 稳健分句：先按 [。！？!?；;\n] 切，超长再按逗号切，块上限 maxLen 字。
 * 不 import 任何外部/尚未存在的模块。
 */
export const splitIntoChunks = (text, maxLen = CHUNK_LIMIT) => splitText(text, maxLen, true);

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
      child.off('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once('close', finish);
  });
}

let ffplayCache;
function hasFFplay() {
  if (ffplayCache !== undefined) return ffplayCache;
  try {
    const r = spawnSync('ffplay', ['-hide_banner', '-version'], { stdio: 'ignore', timeout: 3000 });
    ffplayCache = !r.error && r.status === 0;
  } catch {
    ffplayCache = false;
  }
  return ffplayCache;
}

let afplayCache;
function hasAfplay() {
  if (afplayCache !== undefined) return afplayCache;
  try {
    const r = spawnSync('afplay', ['-h'], { stdio: 'ignore', timeout: 3000 });
    afplayCache = !r.error; // afplay -h 可能非零退出，只要不是 ENOENT 就算存在
  } catch {
    afplayCache = false;
  }
  return afplayCache;
}

export function createPlayback({ cacheDir, synth, onProgress } = {}) {
  if (typeof synth !== 'function') throw new TypeError('createPlayback: synth 必须是 async 函数');

  const dir = cacheDir || path.join(os.tmpdir(), 'openchamber-playback');
  try { mkdirSync(dir, { recursive: true }); } catch { /* 只读环境下交由测试用临时目录 */ }

  let nextId = 1;
  let currentJob = null;
  const state = { playing: false, index: 0, total: 0, lastText: '', error: null };

  function report(job) {
    if (currentJob !== job) return; // 旧 job 的迟到事件不覆盖新朗读
    if (typeof onProgress === 'function') {
      try {
        onProgress({ id: job.id, index: job.index, total: job.total, playing: job.playing });
      } catch { /* 用户回调异常不影响播放 */ }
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
      try { rmSync(d, { recursive: true, force: true }); } catch { /* 已清理 */ }
    }
    job.tempDirs.clear();
  }

  function cancel(job) {
    job.cancelled = true;
    if (job.player) {
      try { job.player.kill(); } catch { /* 已退出 */ }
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
      volume: settings.volume,
    });
    if (job.cancelled) return null;
    if (out == null) return Buffer.alloc(0);
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  }

  function makeNullPlayer(job) {
    job.playerKind = 'null';
    return {
      kind: 'null',
      async write() { await sleep(simDelay()); },
      async close() {},
      kill() {},
    };
  }

  function makeFFplayPlayer(job, speed) {
    job.playerKind = 'ffplay';
    const child = spawn('ffplay', [
      '-i', '-', '-nodisp', '-autoexit', '-loglevel', 'quiet',
      '-af', `atempo=${clampSpeed(speed)}`,
    ], { stdio: ['pipe', 'ignore', 'ignore'] });
    let closed = false;
    child.on('error', (e) => { job.spawnError = e; });
    child.on('close', () => { closed = true; });
    if (child.stdin) child.stdin.on('error', () => { /* EPIPE：播放器先退出 */ });
    job.playerProcess = child;
    return {
      kind: 'ffplay',
      get spawnError() { return job.spawnError; },
      async write(buf) {
        if (job.cancelled || closed || job.spawnError) return;
        const stdin = child.stdin;
        if (!stdin || stdin.destroyed) return;
        const ok = stdin.write(buf);
        if (!ok) {
          await new Promise((resolve) => {
            const cleanup = () => {
              stdin.off('drain', onDrain);
              child.off('close', onClose);
              resolve();
            };
            const onDrain = () => { cleanup(); };
            const onClose = () => { cleanup(); };
            stdin.once('drain', onDrain);
            child.once('close', onClose);
          });
        }
      },
      async close() {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
        await waitForExit(child, 5000);
        job.playerProcess = null;
      },
      kill() {
        try { if (!child.killed) child.kill('SIGTERM'); } catch { /* 已退出 */ }
      },
    };
  }

  function makeAfplayPlayer(job, speed, prewarmed) {
    job.playerKind = 'afplay';
    // afplay 不能从 stdin 流式读，只能把预热块写成临时文件后播放。
    const tmp = mkdtempSync(path.join(dir, 'playback-'));
    job.tempDirs.add(tmp);
    const file = path.join(tmp, 'prewarm.mp3');
    writeFileSync(file, Buffer.concat(prewarmed.length ? prewarmed : [Buffer.alloc(0)]));
    const child = spawn('afplay', ['-r', String(clampSpeed(speed)), file], { stdio: 'ignore' });
    child.on('error', (e) => { job.spawnError = e; });
    job.playerProcess = child;
    return {
      kind: 'afplay',
      get spawnError() { return job.spawnError; },
      async write() { /* 回退限制：无法边播边合成，忽略后续块 */ },
      async close() {
        await waitForExit(child, 15000);
        job.playerProcess = null;
        cleanupTemp(job);
      },
      kill() {
        try { if (!child.killed) child.kill('SIGTERM'); } catch { /* 已退出 */ }
        cleanupTemp(job);
      },
    };
  }

  function startPlayer(job, speed, prewarmed) {
    if (process.env.OCTTS_NO_PLAY === '1') return makeNullPlayer(job);
    if (hasFFplay()) return makeFFplayPlayer(job, speed);
    if (hasAfplay()) return makeAfplayPlayer(job, speed, prewarmed);
    throw new Error('没有可用的播放器（需要 ffplay 或 afplay）');
  }

  async function run(job, chunks, settings, speed) {
    try {
      // 1) 预热前 2 块
      const prewarmCount = Math.min(PREWARM, chunks.length);
      const prewarmed = [];
      for (let i = 0; i < prewarmCount; i++) {
        const buf = await safeSynth(job, chunks[i], settings);
        if (job.cancelled) return;
        prewarmed.push(buf);
      }
      if (job.cancelled) return;

      // 2) 启动播放器
      const player = startPlayer(job, speed, prewarmed);
      job.player = player;
      job.playing = true;
      report(job);

      if (player.kind === 'afplay') {
        // 回退限制：只播预热块，index 不推进到未播出的块
        setIndex(job, prewarmCount);
      } else {
        // 3) 边播边合成：写入预热块，随后逐块合成并写入 stdin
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
        try { job.player.kill(); } catch { /* 已退出 */ }
      }
      cleanupTemp(job);
    } finally {
      if (job.cancelled) return; // stop()/新 play 已处理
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
        tempDirs: new Set(),
      };
      currentJob = job;
      state.playing = false;
      state.index = 0;
      state.total = chunks.length;
      state.lastText = String(text ?? '').slice(0, 160);
      state.error = null;
      report(job);

      if (!chunks.length) {
        job.error = '没有可朗读的文字';
        state.error = job.error;
        job.playing = false;
        report(job);
        currentJob = null;
        return { id: job.id, total: 0, index: 0 };
      }

      // 不 await：微任务里启动后台流程，保证 play() 同步返回时连 synth 都尚未调用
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
        error: state.error,
      };
    },
  };
}

export default createPlayback;
