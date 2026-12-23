/**
 * Lightweight host liveness guard for Antigravity sidecar processes.
 *
 * When launched under Antigravity (`ANTIGRAVITY_LS_ADDRESS` set), periodically
 * probes the loopback Language Server TCP socket. If the host goes away for
 * several consecutive checks after initial grace, invokes `onHostGone()` so
 * the sidecar exits cleanly without leaking background Node processes.
 */
import net from 'node:net';

export function parseLoopbackAddress(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f@]/.test(trimmed)) return null;
  let host = '';
  let portStr = '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      host = u.hostname;
      portStr = u.port;
    } catch {
      return null;
    }
  } else {
    const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
    if (v6) {
      host = v6[1];
      portStr = v6[2];
    } else {
      const idx = trimmed.lastIndexOf(':');
      if (idx <= 0) return null;
      host = trimmed.slice(0, idx);
      portStr = trimmed.slice(idx + 1);
    }
  }
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const lower = host.toLowerCase();
  if (lower === '127.0.0.1' || lower === 'localhost') return { host: '127.0.0.1', port };
  if (lower === '::1') return { host: '::1', port };
  return null;
}

function probeTcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => {
      sock.destroy();
      done(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      done(false);
    });
    sock.once('error', () => {
      sock.destroy();
      done(false);
    });
  });
}

export function createHostLivenessGuard({
  lsAddress,
  onHostGone,
  intervalMs = 15_000,
  failThreshold = 3,
} = {}) {
  const target = parseLoopbackAddress(lsAddress);
  if (!target || typeof onHostGone !== 'function') {
    return { start() {}, stop() {} };
  }
  let timer = null;
  let stopped = false;
  let consecutiveFailures = 0;
  let checking = false;

  const tick = async () => {
    if (stopped || checking) return;
    checking = true;
    try {
      const alive = await probeTcp(target.host, target.port);
      if (stopped) return;
      if (alive) {
        consecutiveFailures = 0;
      } else {
        consecutiveFailures += 1;
        if (consecutiveFailures >= failThreshold) {
          stop();
          onHostGone();
        }
      }
    } finally {
      checking = false;
    }
  };

  const start = () => {
    if (stopped || timer) return;
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref?.();
  };

  const stop = () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return { start, stop };
}
