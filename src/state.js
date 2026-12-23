// Files shared by the omp processes and the presence process, all inside one data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOCK_FRESH_MS = 20_000;

// One folder for every omp profile, so that they share one Discord status.
export const defaultDataDir = () =>
  process.env.OMP_RPC_DIR || path.join(os.homedir(), process.env.PI_CONFIG_DIR || '.omp', 'omp-rpc');

const lockPath = (dataDir) => path.join(dataDir, 'daemon.lock');
export const processFile = (dataDir, pid = process.pid) => path.join(dataDir, 'sessions', `${pid}.json`);

// Windows refuses to read, replace or delete a file at the moment another process is doing so.
function retry(action) {
  for (let left = process.platform === 'win32' ? 20 : 0; ; left--) {
    try {
      return action();
    } catch (error) {
      if (!left || !['EACCES', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

export function remove(file) {
  try {
    retry(() => fs.rmSync(file, { force: true }));
  } catch {}
}

export function readJson(file) {
  try {
    return JSON.parse(retry(() => fs.readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  retry(() => fs.renameSync(tmp, file));
}

export function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function isOlder(version = '0', than) {
  const [a, b] = [version, than].map((text) => text.split('.').map(Number));
  const at = [0, 1, 2].find((i) => (a[i] ?? 0) !== (b[i] ?? 0));
  return at !== undefined && (a[at] ?? 0) < (b[at] ?? 0);
}

// The presence process rewrites its lock on every tick, so an old lock means it is gone, even if
// another program has its process ID by now. One from an older version of the plugin gets replaced.
export function lockIsFresh(dataDir, version) {
  try {
    if (Date.now() - fs.statSync(lockPath(dataDir)).mtimeMs >= LOCK_FRESH_MS) return false;
    const lock = readJson(lockPath(dataDir));
    return isRunning(lock.pid) && !isOlder(lock.version, version);
  } catch {
    return false;
  }
}

export const takeLock = (dataDir, version) => writeJson(lockPath(dataDir), { pid: process.pid, version });
export const ownsLock = (dataDir) => readJson(lockPath(dataDir))?.pid === process.pid;
export const dropLock = (dataDir) => remove(lockPath(dataDir));

export function readProcesses(dataDir) {
  const dir = path.join(dataDir, 'sessions');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {}
  return names
    .map((name) => ({ file: path.join(dir, name), ...readJson(path.join(dir, name)) }))
    .filter((each) => each.pid && Array.isArray(each.threads));
}
