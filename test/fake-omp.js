// One omp process: runs the real tracker with stand-in sessions, which the tests control by message.
import { Tracker } from '../src/tracker.js';

const [dataDir, tickMs] = process.argv.slice(2);
const tracker = new Tracker({ dataDir, beatMs: 100, graceMs: 200, tickMs });
const sessions = {};
let saved = 0;

export function session(owner, { kind = 'main', id = 'Main', sessionId = id, file, model, effort = 'xhigh', entries = [] } = {}) {
  const handlers = {};
  const self = { sessionId, file, entries, idle: true, jobs: [], notes: [] };
  const ctx = {
    agent: { kind, id },
    cwd: process.cwd(),
    hasUI: true,
    ui: { notify: (text) => self.notes.push(text) },
    model: model ?? { provider: 'anthropic', id: 'claude-opus-5-6', name: 'Claude Opus 5.6' },
    sessionManager: {
      getSessionId: () => self.sessionId,
      getSessionFile: () => self.file,
      getEntries: () => [...self.entries],
    },
    isIdle: () => self.idle,
    getAsyncJobSnapshot: () => ({ running: self.jobs }),
    getContextUsage: () => ({ tokens: 4321 }),
  };
  owner.attach({ on: (event, handler) => { handlers[event] = handler; }, getThinkingLevel: () => effort });
  self.emit = (event, data = {}) => {
    if (event === 'agent_start') self.idle = false;
    if (event === 'agent_end' && (!data.willContinue || data.awaitingAsyncWork)) self.idle = true;
    if (handlers[event]?.(data, ctx) !== undefined) throw new Error(`${event} must not change what omp does`);
  };
  self.save = (entry) => self.entries.push({ id: `e${++saved}`, timestamp: new Date().toISOString(), ...entry });
  // 100 in, 900 to the cache, 5000 from the cache.
  self.reply = (output) => {
    const message = { role: 'assistant', usage: { input: 100, output, cacheWrite: 900, cacheRead: 5000 } };
    self.emit('message_end', { message }); // omp saves the message only after telling extensions.
    self.save({ type: 'message', message });
    self.emit('turn_end');
  };
  self.taskResult = (input) => self.save({ type: 'message', message: { role: 'toolResult', toolName: 'task', details: { usage: { input } } } });
  self.set = (values) => Object.assign(self, values);
  return self;
}

if (process.send) {
  process.on('message', ([name, action, ...args]) => {
    if (action === 'new') sessions[name] = session(tracker, ...args);
    else sessions[name][action](...args);
  });
  process.on('disconnect', () => process.exit(0));
  process.send('ready');
}
