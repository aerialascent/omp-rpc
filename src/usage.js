// Adds up the tokens of omp sessions. Each session counts only its own messages, so that a subagent's
// tokens are not counted again through the task result that its parent received.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const none = () => ({ written: 0, all: 0 });

function add(sum, usage) {
  if (!usage) return;
  const written = (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheWrite ?? 0);
  sum.written += written;
  sum.all += written + (usage.cacheRead ?? 0);
}

// Adds what one entry of a session used. A subagent can start with a copy of the conversation (/tan
// does that); entries older than its session are such copies, which the main session counts already.
function addEntry(sum, { type, timestamp, usage, message }, startedAt) {
  if (timestamp < startedAt) return;
  if (type === 'model_usage') add(sum, usage);
  else if (type === 'message' && message.role === 'assistant') add(sum, message.usage);
}

// The live count of one session. omp only ever appends entries, so each call reads the new ones.
export class SessionUsage {
  constructor() {
    this.reset();
  }

  reset(id) {
    this.id = id;
    this.seen = 0;
    this.own = none();
    this.tasks = none(); // What omp says its finished subagents used.
  }

  read(sessionManager, isSubagent) {
    const id = sessionManager.getSessionId();
    const entries = sessionManager.getEntries();
    if (id !== this.id || entries.length < this.seen) this.reset(id);
    const startedAt = isSubagent ? sessionManager.getHeader()?.timestamp : undefined;
    for (; this.seen < entries.length; this.seen++) {
      const entry = entries[this.seen];
      addEntry(this.own, entry, startedAt);
      const result = entry.type === 'message' && entry.message.role === 'toolResult' ? entry.message : undefined;
      if (result?.toolName === 'task') add(this.tasks, result.details?.usage);
    }
    return this;
  }
}

// The subagents of a resumed session, from the files omp keeps next to it: session file => tokens.
export async function readSubagentFiles(sessionFile) {
  const dir = sessionFile.replace(/\.jsonl$/, '');
  const found = new Map();
  let names = [];
  try {
    names = await fs.promises.readdir(dir, { recursive: true });
  } catch {}
  for (const name of names.filter((each) => each.endsWith('.jsonl'))) {
    const file = path.join(dir, name);
    const sum = none();
    let startedAt;
    try {
      for await (const line of readline.createInterface({ input: fs.createReadStream(file) })) {
        if (!startedAt && line.includes('"type":"session"')) startedAt = JSON.parse(line).timestamp;
        else if (line.includes('"usage"')) addEntry(sum, JSON.parse(line), startedAt);
      }
    } catch {} // Being written right now. Its own live count replaces this one.
    found.set(file, sum);
  }
  return found;
}

// The larger of the two subagent counts: files can be missing, and omp counts only finished tasks.
export function sessionTokens({ own, tasks }, subagents, kind) {
  const key = kind === 'total' ? 'all' : 'written';
  let live = 0;
  for (const sum of subagents.values()) live += sum[key];
  return own[key] + Math.max(live, tasks[key]);
}
