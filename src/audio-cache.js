/**
 * 基于磁盘的音频缓存：key 由文本与语音参数哈希得到，文件以原子写落盘，
 * 用 mtime 判 TTL、atime 维护 LRU，prune 同时受 TTL / 条数 / 体积约束。
 * 不依赖项目内其他模块。
 */

import { createHash } from 'node:crypto';
import {
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import path from 'node:path';

const SUFFIX = '.cache';
const FILE_RE = /^[A-Za-z0-9_-]+\.cache$/u;
const TEMP_RE = /^\.[A-Za-z0-9_-]+\.\d+\.[a-f0-9]+\.tmp$/u;
const KEY_RE = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * @param {object} options
 * @param {string} options.dir 缓存目录
 * @param {number} [options.maxEntries=60]
 * @param {number} [options.maxBytes=209715200]
 * @param {number} [options.ttlMs=7200000]
 */
export function createAudioCache({
  dir,
  maxEntries = 60,
  maxBytes = 200 * 1024 * 1024,
  ttlMs = 2 * 60 * 60 * 1000,
} = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir must be a non-empty string');
  const cacheDir = path.resolve(dir);
  mkdirSync(cacheDir, { recursive: true });

  const entryPath = (key) => path.join(cacheDir, `${key}${SUFFIX}`);

  function assertKey(key) {
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw new TypeError('invalid cache key');
    return key;
  }

  function listEntries() {
    const out = [];
    for (const name of readdirSync(cacheDir)) {
      if (!FILE_RE.test(name)) continue;
      const file = path.join(cacheDir, name);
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
    const parts = [text, voice, rate, pitch, volume].map((value) => (value == null ? '' : String(value)));
    return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
  }

  function get(key) {
    assertKey(key);
    const file = entryPath(key);
    let stat;
    try {
      stat = statSync(file);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
    if (!stat.isFile()) return null;

    if (ttlMs > 0 && Date.now() - stat.mtimeMs > ttlMs) {
      try { unlinkSync(file); } catch { /* 过期文件清理失败不影响读取结果 */ }
      return null;
    }

    let buffer;
    try {
      buffer = readFileSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }

    // 命中刷新 atime 作为 LRU 顺序，保留 mtime 不重置 TTL。
    try {
      utimesSync(file, new Date(), new Date(stat.mtimeMs));
    } catch { /* 某些文件系统不支持，退化为按写入顺序 LRU */ }
    return buffer;
  }

  function set(key, buffer) {
    assertKey(key);
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '');
    const finalPath = entryPath(key);
    const tmp = path.join(
      cacheDir,
      `.${key}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`,
    );
    writeFileSync(tmp, data);

    let done = false;
    try {
      try {
        renameSync(tmp, finalPath);
      } catch (error) {
        if (error.code !== 'EEXIST' && process.platform !== 'win32') throw error;
        try { unlinkSync(finalPath); } catch { /* 目标不存在时忽略 */ }
        renameSync(tmp, finalPath);
      }
      done = true;
    } finally {
      if (!done) {
        try { unlinkSync(tmp); } catch { /* 临时文件清理失败可忽略 */ }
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
      } catch { /* 文件可能已被其他进程删掉 */ }
    }

    const live = entries.filter((entry) => !expiredSet.has(entry));
    live.sort((a, b) => (
      a.atimeMs - b.atimeMs
      || a.mtimeMs - b.mtimeMs
      || a.name.localeCompare(b.name)
    ));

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
      } catch { /* 同上 */ }
    }

    return { removed, bytes };
  }

  function clear() {
    let removed = 0;
    for (const name of readdirSync(cacheDir)) {
      if (!FILE_RE.test(name) && !TEMP_RE.test(name)) continue;
      try {
        unlinkSync(path.join(cacheDir, name));
        removed += 1;
      } catch { /* 忽略并发删除 */ }
    }
    return removed;
  }

  function stats() {
    const entries = listEntries();
    return {
      entries: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    };
  }

  return { keyOf, get, set, prune, clear, stats };
}
