// Follows every session in this omp process and writes what they are doing to one small file, which
// the presence process reads. omp loads the extension once for each session and again for each subagent,
// all in one process, so one tracker serves them all.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadModels, modelName } from './model.js';
import { isClientId, readSettings } from './settings.js';
import { defaultDataDir, lockIsFresh, processFile, readJson, remove, writeJson } from './state.js';
import { SessionUsage, readSubagentFiles, sessionTokens } from './usage.js';

const { version: VERSION } = readJson(fileURLToPath(new URL('../package.json', import.meta.url)));
const DAEMON = fileURLToPath(new URL('./daemon.js', import.meta.url));

export class Tracker {
  threads = new Set(); // Open main sessions. Subagents belong to one of these.
  settings = { clientId: '' };

  constructor({ dataDir = defaultDataDir(), beatMs = 3000, graceMs = 3000, tickMs = '' } = {}) {
    Object.assign(this, { dataDir, beatMs, graceMs, tickMs });
  }

  // An error in here must never reach omp, so every way in goes through this.
  safely(action) {
    try {
      return action();
    } catch {
      return undefined;
    }
  }

  attach(pi) {
    const agent = { pi, usage: new SessionUsage(), running: false };
    const on = (event, handler) =>
      pi.on(event, (data, ctx) => {
        this.safely(() => {
          agent.ctx = ctx;
          if (agent.closed && !event.endsWith('_start')) return;
          agent.closed = false;
          this.place(agent);
          handler?.(data ?? {});
          this.changed();
        });
      });

    const opened = () => {
      this.refreshSettings(agent);
      if (agent.isMain) this.openSession(agent);
    };
    on('session_start', opened);
    on('session_switch', opened);
    on('session_branch', opened);
    on('input', () => {
      if (agent.isMain) agent.thread.inputAt = Date.now();
    });
    on('agent_start', () => {
      this.refreshSettings(agent);
      this.settle(agent.thread); // Close a finished turn first, so that this one starts from zero.
      Object.assign(agent, { running: true, awaiting: false, idleChecks: 0 });
      this.settle(agent.thread);
    });
    on('message_end', ({ message }) => {
      if (message?.role === 'assistant' && agent.thread) agent.thread.turnTokens += message.usage?.output ?? 0;
    });
    on('turn_end');
    on('agent_end', ({ willContinue, awaitingAsyncWork }) => {
      if (willContinue && !awaitingAsyncWork) return; // It goes on right away.
      this.settle(agent.thread); // Up to this moment it was working.
      Object.assign(agent, { running: false, awaiting: awaitingAsyncWork === true });
    });
    on('session_shutdown', () => {
      this.count(agent);
      this.settle(agent.thread);
      Object.assign(agent, { closed: true, running: false, awaiting: false });
      if (!agent.isMain) return;
      this.threads.delete(agent.thread);
      agent.isMain = undefined;
      this.publish(); // At once, because omp is about to exit.
    });
  }

  // Works out whether this is a main session or a subagent, and of which session.
  place(agent) {
    if (agent.isMain === undefined) {
      agent.isMain = agent.ctx.agent?.kind !== 'sub';
      agent.isHelper = agent.ctx.agent?.id === 'advisor'; // Reviews along, but is not a subagent you started.
      if (agent.isMain) {
        const now = Date.now();
        agent.thread = { main: agent, startedAt: now, idleSince: now, promptedAt: 0, inputAt: 0, turnStart: now, turnTokens: 0, agents: new Set([agent]) };
        this.threads.add(agent.thread);
        this.openSession(agent);
        this.startBeat();
      }
    }
    if (!agent.isMain && !this.threads.has(agent.thread)) {
      const file = agent.ctx.sessionManager.getSessionFile() ?? '';
      const threads = [...this.threads];
      const owner = threads.find(({ file: main }) => main && file.startsWith(main.replace(/\.jsonl$/, path.sep)));
      agent.thread = owner ?? threads.sort((a, b) => b.working - a.working || b.turnStart - a.turnStart)[0];
      agent.thread?.agents.add(agent);
      agent.subagents = agent.thread?.subagents;
    }
  }

  // A main session shows another conversation from now on: a new, resumed or branched one.
  openSession({ thread, ctx }) {
    const id = ctx.sessionManager.getSessionId();
    if (thread.sessionId === id) return;
    const file = ctx.sessionManager.getSessionFile();
    Object.assign(thread, { sessionId: id, file });
    const subagents = (thread.subagents = new Map()); // Session file => tokens.
    if (!file) return;
    readSubagentFiles(file).then((found) => {
      for (const [name, sum] of found) if (!subagents.has(name)) subagents.set(name, sum);
      if (found.size) this.changed();
    }, () => {});
  }

  count(agent) {
    const { sessionManager } = agent.ctx;
    agent.usage.read(sessionManager, !agent.isMain);
    if (!agent.isMain) agent.subagents?.set(sessionManager.getSessionFile() ?? agent, { ...agent.usage.own });
  }

  // Brings `working`, the turn and the idle time up to date.
  settle(thread, now = Date.now()) {
    if (!thread) return;
    const { main, agents } = thread;
    const subagents = [...agents].filter((agent) => !agent.isMain && !agent.isHelper && this.isBusy(agent, now)).length;
    if (subagents) main.busyAt = now;
    const working = this.isBusy(main, now) || subagents > 0;
    if (working && !thread.working) {
      thread.turnStart = now;
      thread.turnTokens = 0;
    }
    if (thread.working && !working) thread.idleSince = main.busyAt;
    // Not every way to run omp reports what you type, so go by turns there.
    thread.promptedAt = thread.inputAt || (working ? thread.turnStart : thread.promptedAt);
    Object.assign(thread, { working, count: subagents });
  }

  // It works, or waits for subagents. Their results arrive a moment after they finish, so that moment
  // counts too.
  isBusy(agent, now) {
    if (agent.running || (agent.awaiting && this.awaitsTask(agent))) {
      agent.busyAt = now;
      return true;
    }
    return agent.awaiting === true && now - agent.busyAt < this.graceMs;
  }

  // Whether it waits for subagents that are yet to start or report. Other background jobs, such as a
  // development server, can run for hours without it doing anything.
  awaitsTask({ ctx }) {
    return this.safely(() => ctx.getAsyncJobSnapshot?.()?.running.some((job) => job.type === 'task')) ?? false;
  }

  snapshot(now = Date.now()) {
    return [...this.threads].map((thread) => {
      const { main } = thread;
      for (const agent of thread.agents) {
        if (!agent.closed) this.safely(() => this.count(agent));
        else if (!agent.isMain) thread.agents.delete(agent);
      }
      this.settle(thread, now);
      const { tokenCount, showCustomModels } = this.settings;
      const context = tokenCount === 'context' && this.safely(() => main.ctx.getContextUsage()?.tokens);
      return {
        model: this.safely(() => modelName(main.ctx.model, showCustomModels)),
        effort: this.safely(() => main.pi.getThinkingLevel()),
        tokens: tokenCount === 'context' ? context || 0 : sessionTokens(main.usage, thread.subagents, tokenCount),
        working: thread.working ?? false,
        subagents: thread.count,
        turnTokens: thread.turnTokens,
        turnStart: thread.turnStart,
        startedAt: thread.startedAt,
        promptedAt: thread.promptedAt,
        idleSince: thread.idleSince,
      };
    });
  }

  // Several events often come at once, so write the file once for all of them.
  changed() {
    this.pending ??= setTimeout(() => {
      this.pending = undefined;
      this.safely(() => this.publish());
    }, 50);
    this.pending.unref?.();
  }

  publish() {
    const file = processFile(this.dataDir);
    if (!this.threads.size) return remove(file);
    if (!isClientId(this.settings.clientId)) return undefined;
    writeJson(file, { pid: process.pid, at: Date.now(), clientId: this.settings.clientId, threads: this.snapshot() });
    return this.startDaemon();
  }

  // Shows that this process is alive, notices what events left out, and replaces a presence process
  // that died.
  beat() {
    if (!this.threads.size) {
      clearInterval(this.beating);
      this.beating = undefined;
      return;
    }
    for (const { agents } of this.threads) {
      for (const agent of agents) {
        // Some ways to end a run send no event. Between two steps a session is idle only briefly.
        if (!agent.running || !this.safely(() => agent.ctx.isIdle())) agent.idleChecks = 0;
        else if (++agent.idleChecks >= 3) agent.running = false;
      }
    }
    if (!isClientId(this.settings.clientId)) this.refreshSettings([...this.threads][0].main);
    this.publish();
  }

  startBeat() {
    this.beating ??= setInterval(() => this.safely(() => this.beat()), this.beatMs);
    this.beating.unref?.();
  }

  refreshSettings(agent) {
    this.loading ??= loadModels();
    this.loading.then(() => readSettings(agent.ctx.cwd)).then((settings) => {
      this.settings = settings;
      if (isClientId(settings.clientId)) return this.changed();
      if (agent.isMain && agent.ctx.hasUI && !this.told) {
        this.told = true;
        agent.ctx.ui.notify(
          `${settings.clientId ? 'client_id has to be 17 to 20 digits' : 'Discord status needs an application ID'}: omp plugin config set omp-rpc client_id YOUR_APPLICATION_ID`,
          'warning',
        );
      }
      return undefined;
    }).catch(() => {});
  }

  startDaemon() {
    if (lockIsFresh(this.dataDir, VERSION) || Date.now() - (this.startedDaemonAt ?? 0) < this.beatMs) return;
    this.startedDaemonAt = Date.now();
    fs.mkdirSync(this.dataDir, { recursive: true });
    // omp is built on Bun, and this variable makes it run a script like Bun would. In the home folder,
    // because Windows does not let anyone delete a folder that a program runs in.
    const child = spawn(process.execPath, [DAEMON, path.resolve(this.dataDir), VERSION, String(this.tickMs)], {
      cwd: os.homedir(),
      detached: true,
      env: { ...process.env, BUN_BE_BUN: '1' },
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  }
}
