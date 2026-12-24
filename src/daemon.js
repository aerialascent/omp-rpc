// Holds the Discord connection and keeps the activity current for every omp process. Discord clears
// the activity when this process exits, which it does once no session is left. The next one starts it.
import fs from 'node:fs';
import path from 'node:path';
import { Discord } from './discord.js';
import { dropLock, isRunning, lockIsFresh, ownsLock, readProcesses, remove, takeLock } from './state.js';
import { detailsText, stateText } from './text.js';

const [dataDir, version, tick] = process.argv.slice(2);
const TICK_MS = Number(tick) || 2000;
const SEND_GAP_MS = 1.5 * TICK_MS; // Discord allows 5 updates per 20 s, so send on every second tick at most.
const LINGER_MS = 3 * TICK_MS; // Keeps the status up while omp restarts.
const SILENT_MS = 15 * TICK_MS; // omp writes its file every few seconds. One that stopped is suspended or gone.
const UNUSED_MS = 24 * 60 * 60_000;
const NAME = 'OMP'; // Shown after "Playing", in place of the Discord application's own name.
// assets/icon.png. Discord fetches it by link, so nothing has to be uploaded.
const ICON = 'https://raw.githubusercontent.com/aerialascent/omp-rpc/main/assets/icon.png';

const log = (message) =>
  fs.appendFileSync(path.join(dataDir, 'daemon.log'), `${new Date().toISOString()} ${message}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const totals = new Map(); // Tokens of every omp process since the start, ended ones included.
let discord;
let shown;
let sentAt = 0;
let lastError;
let start;
let tickedAt = Date.now();
let wokeAt = 0;
let seenAt = Date.now();

// Open sessions, starting with the one to show: working ones first, then whichever you prompted last.
// Going by prompts keeps the status from flipping between sessions that work side by side.
function openThreads(now) {
  // After sleep, give omp time to write its file again before calling it silent.
  if (now - tickedAt > 5 * TICK_MS) wokeAt = now;
  tickedAt = now;
  const threads = [];
  for (const each of readProcesses(dataDir)) {
    const running = isRunning(each.pid);
    const open = running && each.threads.length > 0 && now - Math.max(each.at, wokeAt) < SILENT_MS;
    const key = `${each.pid} ${each.since}`;
    // What ended before this status came on is not part of it.
    if (open || totals.has(key)) totals.set(key, each.tokens ?? 0);
    if (!running || !each.threads.length) remove(each.file);
    if (open) {
      threads.push(...each.threads.map((thread) => ({ ...thread, clientId: each.clientId })));
    }
  }
  return threads
    .filter(({ working, startedAt, promptedAt, idleSince }) => working || now - Math.max(startedAt, promptedAt, idleSince) < UNUSED_MS)
    .sort((a, b) => b.working - a.working || b.promptedAt - a.promptedAt || b.startedAt - a.startedAt);
}

function report(error) {
  if (error.message !== lastError) log(error.message);
  lastError = error.message;
}

async function update() {
  if (!ownsLock(dataDir)) return false;
  takeLock(dataDir, version);
  const now = Date.now();
  const threads = openThreads(now);
  const [thread] = threads;
  if (!thread) return now - seenAt < LINGER_MS;
  seenAt = now;

  if (discord && discord.clientId !== thread.clientId) discord.end(new Error('The application ID changed'));
  if (discord && !discord.open) {
    log(discord.error.message); // Discord does this whenever it loses its own internet connection.
    discord = undefined;
  }
  if (!discord) {
    try {
      discord = await Discord.connect(thread.clientId, report);
      shown = undefined;
      lastError = undefined;
      log('Connected to Discord');
    } catch (error) {
      report(error);
      return true;
    }
  }

  // One start time throughout, or Discord's timer would restart with every reconnection.
  start ??= Math.min(...threads.map((each) => each.startedAt));
  const total = [...totals.values()].reduce((sum, tokens) => sum + tokens, 0);
  const details = detailsText({ ...thread, tokens: thread.tokens ?? total });
  const state = stateText(threads);
  if (`${details}\n${state}` !== shown && Date.now() - sentAt >= SEND_GAP_MS) {
    discord.setActivity({
      name: NAME,
      type: 0,
      timestamps: { start },
      assets: { large_image: ICON, large_text: NAME },
      ...(details && { details }),
      state,
    });
    shown = `${details}\n${state}`;
    sentAt = Date.now();
  }
  return true;
}

if (!lockIsFresh(dataDir, version)) {
  takeLock(dataDir, version);
  await sleep(TICK_MS / 10); // When several start at once, the last to take the lock keeps it.
  if (ownsLock(dataDir)) remove(path.join(dataDir, 'daemon.log'));
  while (await update()) await sleep(TICK_MS);
  if (ownsLock(dataDir)) dropLock(dataDir);
}
process.exit(0);
