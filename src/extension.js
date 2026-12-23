// omp calls this once for each session and each subagent. Nothing happens before a session starts, because
// installing the plugin calls it too.
import { Tracker } from './tracker.js';

const KEY = Symbol.for('omp-rpc'); // Reloading extensions gives new modules, but the same process.

export default function ompRpc(pi) {
  globalThis[KEY] ??= new Tracker({
    tickMs: process.env.OMP_RPC_TICK_MS,
    beatMs: Number(process.env.OMP_RPC_BEAT_MS) || undefined,
  });
  globalThis[KEY].attach(pi);
}
