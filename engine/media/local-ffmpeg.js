/** Local preview helper. Discovery only reads the data directory or PATH; never downloads. */
import { existsSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { spawn } from 'node:child_process';

export function createLocalFfmpegKit({ pluginDataDir, env = process.env, spawnProcess = spawn }) {
  const active = new Set();
  async function resolveFfmpeg() {
    const candidates = [join(pluginDataDir(), 'ffmpeg', 'ffmpeg.exe')];
    for (const dir of String(env.PATH || env.Path || '').split(delimiter)) {
      if (!dir.trim()) continue;
      candidates.push(join(dir.replace(/^"|"$/g, ''), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'));
    }
    for (const file of candidates) {
      try { if (existsSync(file) && statSync(file).isFile()) return file; } catch { /* try next */ }
    }
    return null;
  }
  function spawnFfmpeg(file, args, budgetMs = 60_000, opts = {}) {
    if (!file) return Promise.reject(new Error('local ffmpeg unavailable'));
    if (opts.signal?.aborted) return Promise.reject(new Error('ffmpeg aborted'));
    return new Promise((resolve, reject) => {
      let child = null, done = false;
      let detachListeners = () => {};
      const settle = err => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        active.delete(stop);
        detachListeners();
        opts.signal?.removeEventListener('abort', abort);
        if (err) reject(err); else resolve();
      };
      const stop = reason => {
        if (done) return;
        const running = child;
        settle(reason instanceof Error ? reason : new Error(reason));
        if (running) {
          running.once('error', () => {}); // A failed kill must not become an unhandled error.
          try { running.kill(); } catch { /* already exited */ }
        }
      };
      const abort = () => stop('ffmpeg aborted');
      const timer = setTimeout(() => stop('ffmpeg preview timeout'), Math.max(1, budgetMs));
      const start = detached => {
        if (done) return;
        let current;
        try {
          current = spawnProcess(file, args, {
            cwd: process.env.SystemRoot || undefined,
            windowsHide: true,
            stdio: 'ignore',
            ...(detached ? { detached: true } : {}),
          });
        } catch (err) {
          if (detached) start(false); else settle(err);
          return;
        }
        child = current;
        let spawned = false;
        const onSpawn = () => { spawned = true; };
        const onError = err => {
          if (done || child !== current) return;
          if (spawned) { stop(err); return; }
          detachListeners();
          child = null;
          if (detached) start(false); else settle(err);
        };
        const onExit = (code, signal) => {
          if (!done && child === current) settle(code === 0
            ? null : new Error('ffmpeg preview failed: ' + (code ?? signal)));
        };
        detachListeners = () => {
          current.removeListener('spawn', onSpawn);
          current.removeListener('error', onError);
          current.removeListener('exit', onExit);
        };
        current.once('spawn', onSpawn);
        current.once('error', onError);
        current.once('exit', onExit);
      };
      active.add(stop);
      opts.signal?.addEventListener('abort', abort, { once: true });
      if (opts.signal?.aborted) abort(); else start(true);
    });
  }
  function dispose() {
    for (const stop of [...active]) stop('ffmpeg disposed');
  }
  return { resolveFfmpeg, spawnFfmpeg, dispose };
}
