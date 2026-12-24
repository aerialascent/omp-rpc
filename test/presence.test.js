import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fork, spawn } from 'node:child_process';
import { test } from 'node:test';
import { modelName } from '../src/model.js';
import { readJson } from '../src/state.js';
import { detailsText, stateText, tokenText } from '../src/text.js';
import { Tracker } from '../src/tracker.js';
import { session } from './fake-omp.js';

const ROOT = path.join(import.meta.dirname, '..');
const WINDOWS = process.platform === 'win32';
const CLIENT_ID = '123456789012345678';
const TICK_MS = 50;
process.env.OMP_RPC_CLIENT_ID = CLIENT_ID;
const VERSION = readJson(path.join(ROOT, 'package.json')).version;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (let i = 0; i < (WINDOWS ? 800 : 200); i++) {
    const value = check();
    if (value) return value;
    await wait(25);
  }
  return assert.fail(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
}

// Speaks the server side of Discord's local RPC protocol and records what it is sent.
function fakeDiscord(dir) {
  const seen = { handshakes: [], activities: [], times: [], closed: 0, open: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    seen.open++;
    let buffer = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('close', () => { seen.closed++; seen.open--; sockets.delete(socket); });
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 8 && buffer.length >= 8 + buffer.readInt32LE(4)) {
        const end = 8 + buffer.readInt32LE(4);
        const op = buffer.readInt32LE(0);
        const payload = JSON.parse(buffer.toString('utf8', 8, end));
        buffer = buffer.subarray(end);
        if (op === 0) {
          seen.handshakes.push(payload);
          const body = Buffer.from(JSON.stringify({ cmd: 'DISPATCH', evt: 'READY', data: {} }));
          const head = Buffer.alloc(8);
          head.writeInt32LE(1, 0);
          head.writeInt32LE(body.length, 4);
          socket.write(head); // Split on purpose: frames can arrive in pieces.
          setTimeout(() => socket.write(body), 10);
        } else {
          seen.activities.push(payload.args.activity);
          seen.times.push(Date.now());
        }
      }
    });
  });
  server.listen(WINDOWS ? '\\\\?\\pipe\\discord-ipc-0' : path.join(dir, 'discord-ipc-0'));
  const drop = () => { // What Discord does when it loses its internet connection.
    const body = Buffer.from(JSON.stringify({ code: 1000, message: 'User logout' }));
    const head = Buffer.alloc(8);
    head.writeInt32LE(2, 0);
    head.writeInt32LE(body.length, 4);
    sockets.forEach((s) => s.end(Buffer.concat([head, body])));
  };
  return { seen, drop, stop: () => new Promise((resolve) => { server.listening ? server.close(resolve) : resolve(); sockets.forEach((s) => s.destroy()); }) };
}

// A data folder, a Discord and as many omp processes as a test needs. All of it stops with the test,
// because Windows has only one address for Discord.
async function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'or-'));
  const dataDir = path.join(dir, 'data');
  const discord = fakeDiscord(dir);
  const processes = [];
  const state = () => discord.seen.activities.at(-1)?.state;
  const omp = async (env = {}) => {
    const child = fork(path.join(ROOT, 'test/fake-omp.js'), [dataDir, TICK_MS], {
      env: { ...process.env, TMPDIR: dir, XDG_RUNTIME_DIR: '', ...env },
    });
    processes.push(child);
    await new Promise((resolve) => child.once('message', resolve));
    return Object.assign(child, { tell: (...message) => child.send(message) });
  };
  const daemonPid = () => readJson(path.join(dataDir, 'daemon.lock'))?.pid;
  t.after(async () => {
    processes.forEach((child) => child.kill('SIGKILL'));
    try {
      process.kill(daemonPid(), 'SIGKILL');
    } catch {} // It has exited already.
    await discord.stop();
  });
  return {
    dir, dataDir, discord, omp, state, daemonPid,
    seen: discord.seen,
    shows: (text) => until(() => (text instanceof RegExp ? text.test(state() ?? '') : state() === text), () => `"${text}", still "${state()}"`),
  };
}

// A tracker without a presence process, for tests of what it writes.
function lone(options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'or-'));
  const tracker = new Tracker({ dataDir, beatMs: 1e6, graceMs: 50, ...options });
  tracker.startDaemon = () => {};
  tracker.settings = { clientId: CLIENT_ID, tokenCount: 'session', ...options.settings };
  tracker.refreshSettings = () => {};
  return tracker;
}
const only = (tracker) => { const all = tracker.snapshot(); assert.equal(all.length, 1); return all[0]; };
const tokens = (tracker) => { tracker.snapshot(); return tracker.usage.tokens(tracker.settings.tokenCount); };

test('formats the two lines', () => {
  assert.equal(detailsText({ model: 'Opus 5.6', effort: 'xhigh', tokens: 79_600 }), 'Opus 5.6 Extra・79.6K tokens');
  assert.equal(detailsText({ model: 'GPT-5.2', effort: 'off', tokens: 0 }), 'GPT-5.2');
  assert.equal(detailsText({ model: 'Opus 5.6', effort: 'inherit', tokens: 1 }), 'Opus 5.6・1 token');
  assert.equal(detailsText({ model: 'x'.repeat(200) }).length, 128);
  assert.deepEqual([999, 1000, 999_949, 999_950, 2_500_000].map(tokenText), ['999 tokens', '1K tokens', '999.9K tokens', '1M tokens', '2.5M tokens']);
  const now = 10_000_000;
  const thread = (values) => ({ working: true, subagents: 0, turnTokens: 0, turnStart: now - 44_000, idleSince: now - 658_000, ...values });
  const text = (...threads) => stateText(threads.map(thread), now);
  assert.equal(text({}), 'Working・44s');
  assert.equal(text({ turnTokens: 3200 }), 'Working・3.2K tokens');
  assert.equal(text({ turnTokens: 3200, subagents: 1 }), 'Working・1 subagent');
  assert.equal(text({ subagents: 2 }, { working: false }), 'Working・2 subagents');
  assert.equal(text({}, {}), 'Working・2 threads');
  assert.equal(text({ subagents: 1 }, { subagents: 2 }), 'Working・2 threads (3 subagents)');
  assert.equal(text({ working: false }), 'Idle・10m 58s');
  assert.equal(text({ working: false }, { working: false, idleSince: now - 3000 }), 'Idle・3s');
  assert.equal(text({ working: false, idleSince: now - 3_720_000 }), 'Idle・1h 2m');
});

test('never shows a private model name unless told to', () => {
  const name = (id, showCustom, shown = 'Secret Project X') => modelName({ provider: 'corp', id, name: shown }, showCustom);
  assert.equal(name('arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-6-v1'), 'Opus 5.6');
  assert.equal(name('claude-sonnet-4-20250514'), 'Sonnet 4');
  assert.equal(name('secret-project-x'), 'Custom model');
  assert.equal(name('secret-project-x', true), 'Secret Project X');
  assert.equal(modelName(undefined), undefined);
});

test('counts a session and its subagents without counting anything twice', () => {
  const tracker = lone();
  const main = session(tracker, { file: '/s/a.jsonl' });
  main.emit('session_start');
  main.emit('agent_start');
  main.reply(250);
  assert.equal(tokens(tracker), 1250);
  const worker = session(tracker, { kind: 'sub', id: 'W1', file: '/s/a/W1.jsonl' });
  worker.emit('session_start');
  worker.emit('agent_start');
  worker.reply(100);
  const nested = session(tracker, { kind: 'sub', id: 'W1.N', file: '/s/a/W1/N.jsonl' });
  nested.emit('agent_start');
  nested.reply(50);
  assert.deepEqual([tokens(tracker), only(tracker).turnTokens, only(tracker).subagents], [1250 + 1100 + 1050, 400, 2]);
  nested.emit('agent_end');
  worker.emit('agent_end');
  worker.emit('session_shutdown');
  main.taskResult(2150); // The same tokens, as omp reports them to the main session.
  assert.deepEqual([tokens(tracker), only(tracker).subagents], [3400, 0]);
  main.taskResult(7850); // A subagent this process never saw.
  assert.equal(tokens(tracker), 1250 + 10_000);
  main.save({ type: 'model_usage', usage: { input: 5 } });
  assert.equal(tokens(tracker), 1255 + 10_000);
  tracker.settings.tokenCount = 'context';
  assert.equal(only(tracker).tokens, 4321);
  tracker.settings.tokenCount = 'total';
  assert.equal(tokens(tracker), 1255 + 5000 + 12_150);
});

test('adds up all sessions since the start, without what copies and resumed sessions bring along', () => {
  const tracker = lone();
  const reply = (id, output, at = Date.now() + 1000) => ({ type: 'message', id, timestamp: new Date(at).toISOString(), message: { role: 'assistant', usage: { output } } });
  const old = reply('old', 9000, Date.now() - 60_000);
  const [first, branched] = [reply('a', 100), reply('c', 3)];
  const main = session(tracker, { file: '/s/a.jsonl', entries: [old, first] }); // Resumed.
  main.emit('session_start');
  assert.equal(tokens(tracker), 100);
  const fork = session(tracker, { kind: 'sub', id: 'Tan', file: '/s/a/Tan.jsonl', entries: [old, first, reply('b', 20)] }); // From /tan.
  fork.emit('agent_start');
  assert.equal(tokens(tracker), 120);
  main.set({ sessionId: 'branch', file: '/s/b.jsonl', entries: [old, first, branched] });
  main.emit('session_branch');
  assert.equal(tokens(tracker), 123, 'a branch adds only what is new');
  main.set({ sessionId: 'new', file: '/s/c.jsonl', entries: [] });
  main.emit('session_switch');
  assert.equal(tokens(tracker), 123, 'a new session goes on counting');
  main.set({ sessionId: 'branch', file: '/s/b.jsonl', entries: [old, first, branched, reply('d', 1000)] });
  main.emit('session_switch');
  const second = session(tracker, { file: '/s/d.jsonl', sessionId: 'd' });
  second.emit('session_start');
  second.reply(1000);
  assert.equal(tokens(tracker), 123 + 1000 + 2000);
  second.emit('session_shutdown');
  assert.equal(tokens(tracker), 3123, 'a closed session still counts');
});

test('follows a turn through background subagents without going idle', async () => {
  const tracker = lone();
  const main = session(tracker, { file: '/s/a.jsonl' });
  main.emit('session_start');
  assert.equal(only(tracker).working, false);
  main.emit('agent_start');
  main.reply(100);
  main.set({ jobs: [{ type: 'task' }] });
  main.emit('agent_end', { willContinue: true, awaitingAsyncWork: true });
  await wait(80);
  assert.equal(only(tracker).working, true, 'its subagent is about to start');
  const worker = session(tracker, { kind: 'sub', id: 'W1', file: '/s/a/W1.jsonl' });
  worker.emit('agent_start');
  main.set({ jobs: [] });
  await wait(80);
  assert.deepEqual([only(tracker).working, only(tracker).subagents], [true, 1]);
  worker.set({ jobs: [{ type: 'task' }] });
  worker.emit('agent_end', { willContinue: true, awaitingAsyncWork: true });
  await wait(80);
  assert.equal(only(tracker).subagents, 1, 'it waits for a subagent of its own');
  worker.set({ jobs: [] });
  worker.emit('agent_start');
  worker.emit('agent_end');
  assert.deepEqual([only(tracker).working, only(tracker).subagents], [true, 0], 'the result is on its way');
  const { turnStart } = only(tracker);
  main.emit('agent_start');
  main.reply(100);
  assert.deepEqual([only(tracker).turnTokens, only(tracker).turnStart], [200, turnStart], 'still the same turn');
  main.emit('agent_end', { willContinue: true });
  assert.equal(only(tracker).working, true, 'a retry follows');
  main.emit('agent_end');
  assert.equal(only(tracker).working, false);
  main.emit('agent_start');
  assert.deepEqual([only(tracker).turnTokens, only(tracker).working], [0, true], 'a new turn');
  main.set({ jobs: [{ type: 'bash' }] });
  main.emit('agent_end', { willContinue: true, awaitingAsyncWork: true });
  await wait(80);
  assert.equal(only(tracker).working, false, 'a development server in the background is not work');
});

test('leaves the advisor out of the subagents and copes with missing events', () => {
  const tracker = lone();
  const main = session(tracker, { file: '/s/a.jsonl' });
  main.emit('agent_start');
  const advisor = session(tracker, { kind: 'sub', id: 'advisor' });
  advisor.emit('agent_start');
  advisor.reply(10);
  assert.deepEqual([only(tracker).subagents, tokens(tracker)], [0, 1010]);
  main.set({ idle: true }); // Stopped without an event.
  for (let i = 0; i < 2; i++) tracker.beat();
  assert.equal(only(tracker).working, true, 'could be between two steps');
  tracker.beat();
  advisor.emit('agent_end');
  assert.equal(only(tracker).working, false);
});

test('explains once how to set the application ID', async () => {
  delete process.env.OMP_RPC_CLIENT_ID;
  try {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'or-'));
    const tracker = new Tracker({ dataDir, beatMs: 20 });
    const [a, b] = [session(tracker), session(tracker, { sessionId: 'b' })];
    a.emit('session_start');
    b.emit('session_start');
    await until(() => a.notes.length + b.notes.length, 'the notice');
    await wait(100);
    assert.match([...a.notes, ...b.notes].join('|'), /^Discord status needs an application ID: omp plugin config set omp-rpc client_id/);
    assert.deepEqual(fs.readdirSync(dataDir), []);
    process.env.OMP_RPC_CLIENT_ID = CLIENT_ID;
    tracker.startDaemon = () => {};
    await until(() => fs.existsSync(path.join(dataDir, 'sessions')), 'it to notice the ID without a restart');
    a.emit('session_shutdown');
    b.emit('session_shutdown');
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'sessions')), []);
  } finally {
    process.env.OMP_RPC_CLIENT_ID = CLIENT_ID;
  }
});

test('an error in the plugin never reaches omp', () => {
  const tracker = lone();
  const [main, other] = [session(tracker, { file: '/s/a.jsonl' }), session(tracker, { file: '/s/b.jsonl', sessionId: 'b' })];
  main.set({ entries: null });
  main.emit('agent_start');
  other.emit('agent_start');
  other.reply(100);
  assert.equal(tokens(tracker), 1100, 'one broken session leaves the others alone');
  tracker.dataDir = '\0';
  for (const event of ['session_start', 'agent_start', 'turn_end', 'agent_end', 'session_shutdown', 'session_start']) main.emit(event);
  tracker.safely(() => tracker.beat());
});

test('shows one status for many omp processes, sessions and subagents', async (t) => {
  const { omp, shows, seen, dataDir, daemonPid } = await world(t);
  const [a, b, c] = await Promise.all([omp(), omp(), omp()]); // Three windows opened at the same time.
  for (const each of [a, b, c]) {
    each.tell('main', 'new', { file: '/s/x.jsonl', sessionId: String(each.pid) });
    each.tell('main', 'emit', 'session_start');
  }
  await shows(/^Idle・\ds$/);
  assert.equal(seen.activities[0].name, 'OMP');
  assert.equal(seen.handshakes[0].client_id, CLIENT_ID);
  const pid = daemonPid();

  a.tell('main', 'emit', 'agent_start');
  a.tell('main', 'reply', 3200);
  await shows('Working・3.2K tokens');
  assert.equal(seen.activities.at(-1).details, 'Opus 5.6 Extra・4.2K tokens');
  b.tell('main', 'emit', 'agent_start');
  await shows('Working・2 threads');
  for (const n of [1, 2]) {
    b.tell(`w${n}`, 'new', { kind: 'sub', id: `W${n}`, file: `/s/x/W${n}.jsonl` });
    b.tell(`w${n}`, 'emit', 'agent_start');
  }
  await shows('Working・2 threads (2 subagents)');
  b.tell('second', 'new', { file: '/s/y.jsonl', sessionId: 'y' }); // Editors can host several in one process.
  b.tell('second', 'emit', 'agent_start');
  b.tell('w3', 'new', { kind: 'sub', id: 'W1', file: '/s/y/W1.jsonl' });
  b.tell('w3', 'emit', 'agent_start');
  await shows('Working・3 threads (3 subagents)');
  a.tell('main', 'emit', 'agent_end');
  b.tell('second', 'emit', 'agent_end');
  b.tell('w3', 'emit', 'agent_end');
  await shows('Working・2 subagents');
  b.tell('w1', 'emit', 'agent_end');
  await shows('Working・1 subagent');
  b.kill('SIGKILL'); // Crashed in the middle of its work.
  await shows(/^Idle/);
  c.kill('SIGKILL');
  a.tell('main', 'emit', 'session_shutdown');
  await until(() => seen.closed === seen.handshakes.length, 'the status to disappear');
  assert.equal(seen.handshakes.length, 1, 'one connection from start to end');
  assert.equal(new Set(seen.activities.map((each) => each.timestamps.start)).size, 1, 'one start time');
  assert.ok(pid);
  await until(() => !fs.existsSync(path.join(dataDir, 'daemon.lock')), 'the presence process to exit');
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'sessions')), []);
});

test('keeps one token count for all sessions, also after they end', async (t) => {
  const { omp, seen, daemonPid, dataDir } = await world(t);
  const details = (text) => until(() => seen.activities.at(-1)?.details === text, () => `"${text}", still "${seen.activities.at(-1)?.details}"`);
  const start = async (sessionId) => {
    const each = await omp();
    each.tell('main', 'new', { file: `/s/${sessionId}.jsonl`, sessionId });
    each.tell('main', 'emit', 'agent_start');
    return each;
  };
  const a = await start('a');
  a.tell('main', 'reply', 1000);
  await details('Opus 5.6 Extra・2K tokens');
  const b = await start('b');
  b.tell('main', 'reply', 2000);
  await details('Opus 5.6 Extra・5K tokens');
  a.tell('main', 'reply', 3000); // Its last reply, right before it closes.
  a.tell('main', 'emit', 'session_shutdown');
  a.disconnect();
  await details('Opus 5.6 Extra・9K tokens');
  b.kill('SIGKILL');
  const c = await start('c'); // While the status is still up.
  c.tell('main', 'reply', 0);
  await details('Opus 5.6 Extra・10K tokens');
  assert.equal(seen.handshakes.length, 1);

  c.tell('main', 'emit', 'session_shutdown'); // This process goes on, like an editor's.
  await until(() => !daemonPid(), 'the presence process to exit');
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'sessions')), []);
  c.tell('next', 'new', { file: '/s/next.jsonl', sessionId: 'next' });
  c.tell('next', 'emit', 'agent_start');
  c.tell('next', 'reply', 500);
  await details('Opus 5.6 Extra・1.5K tokens');
  assert.equal(seen.handshakes.length, 2);
});

test('keeps within the update limit of Discord', async (t) => {
  const { omp, shows, seen } = await world(t);
  const a = await omp();
  a.tell('main', 'new', { file: '/s/a.jsonl' });
  a.tell('main', 'emit', 'agent_start');
  for (let i = 0; i < 60; i++) {
    a.tell('main', 'reply', 1000);
    await wait(10);
  }
  await shows('Working・60K tokens');
  const gaps = seen.times.slice(1).map((time, i) => time - seen.times[i]);
  assert.ok(gaps.every((gap) => gap >= 1.4 * TICK_MS), `sent too quickly: ${gaps}`);
});

test('comes back after Discord restarts or loses its connection', async (t) => {
  const { omp, shows, seen, discord, dir } = await world(t);
  const a = await omp();
  a.tell('main', 'new', { file: '/s/a.jsonl' });
  a.tell('main', 'emit', 'agent_start');
  a.tell('main', 'reply', 500);
  await shows('Working・500 tokens');
  discord.drop();
  await until(() => seen.handshakes.length === 2 && seen.activities.length >= 2, 'the status to return');
  await discord.stop();
  await wait(4 * TICK_MS);
  const again = fakeDiscord(dir);
  t.after(again.stop);
  await until(() => again.seen.activities.length, 'the status to return after a restart');
  assert.equal(again.seen.activities[0].timestamps.start, seen.activities[0].timestamps.start, 'the timer goes on');
});

test('replaces a presence process that died, and an older version of it', async (t) => {
  const { omp, shows, seen, daemonPid, dataDir } = await world(t);
  const a = await omp();
  a.tell('main', 'new', { file: '/s/a.jsonl' });
  a.tell('main', 'emit', 'session_start');
  await shows(/^Idle/);
  const first = daemonPid();
  process.kill(first, 'SIGKILL');
  const second = await until(() => daemonPid() !== first && daemonPid(), 'a new presence process');
  await until(() => seen.handshakes.length === 2, 'the new connection');

  const old = path.join(dataDir, 'daemon.lock');
  process.kill(second, 'SIGKILL');
  const stand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)']); // Alive, with a fresh lock.
  t.after(() => stand.kill());
  fs.writeFileSync(old, JSON.stringify({ pid: stand.pid, version: '99.0.0' }));
  await wait(400);
  assert.equal(daemonPid(), stand.pid, 'a newer version stays');
  fs.writeFileSync(old, JSON.stringify({ pid: stand.pid, version: '0.9.0' }));
  await until(() => daemonPid() !== stand.pid, 'the old version to be replaced');
  assert.equal(readJson(old).version, VERSION);
});

test('drops a suspended omp, but not everything after the computer sleeps', { skip: WINDOWS }, async (t) => {
  const { omp, shows, seen, daemonPid } = await world(t);
  const [a, b] = [await omp(), await omp()];
  for (const each of [a, b]) {
    each.tell('main', 'new', { file: '/s/x.jsonl', sessionId: String(each.pid) });
    each.tell('main', 'emit', 'agent_start');
  }
  await shows('Working・2 threads');
  b.kill('SIGSTOP');
  await shows(/^Working・\ds/);
  b.kill('SIGCONT');
  await shows('Working・2 threads');
  const pid = daemonPid();
  const all = [a.pid, b.pid, pid];
  all.forEach((each) => process.kill(each, 'SIGSTOP'));
  await wait(20 * TICK_MS);
  const before = seen.activities.length;
  process.kill(pid, 'SIGCONT');
  await wait(4 * TICK_MS);
  a.kill('SIGCONT');
  b.kill('SIGCONT');
  await wait(4 * TICK_MS);
  assert.equal(daemonPid(), pid);
  assert.equal(seen.handshakes.length, 1);
  assert.deepEqual(new Set(seen.activities.slice(before).map((each) => each.state)), new Set());
});
