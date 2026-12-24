// Adds up the tokens that the sessions of this omp process used since a point in time. Each session counts
// only its own messages, so that a subagent's tokens are not counted again through the task result that its
// parent received.
const none = () => ({ written: 0, all: 0 });

function add(sum, usage) {
  if (!usage) return;
  const written = (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheWrite ?? 0);
  sum.written += written;
  sum.all += written + (usage.cacheRead ?? 0);
}

export class Usage {
  main = none();
  subagents = none();
  tasks = none(); // What omp says its finished subagents used.
  counted = new Set();
  places = new WeakMap(); // Session manager => how far it has been read.

  constructor(since = Date.now()) {
    this.since = since;
    this.sinceText = new Date(since).toISOString(); // Like the timestamps of entries.
  }

  // omp only ever appends entries to a session, so each call reads the new ones.
  read(sessionManager, isSubagent) {
    const id = sessionManager.getSessionId();
    const entries = sessionManager.getEntries();
    const place = this.places.get(sessionManager);
    let next = place?.id === id && place.next <= entries.length ? place.next : 0;
    for (; next < entries.length; next++) this.add(entries[next], isSubagent);
    this.places.set(sessionManager, { id, next });
  }

  add({ type, id, timestamp, usage, message }, isSubagent) {
    // A resumed session brings its earlier entries along.
    if (timestamp < this.sinceText) return;
    const isTask = type === 'message' && message.role === 'toolResult' && message.toolName === 'task';
    const isReply = type === 'message' && message.role === 'assistant';
    if (!isTask && !isReply && type !== 'model_usage') return;
    // A forked, branched or rewound session, and a subagent started with /tan, has copies of another's entries.
    const key = `${timestamp} ${id}`;
    if (this.counted.has(key)) return;
    this.counted.add(key);
    if (isTask) {
      if (!isSubagent) add(this.tasks, message.details?.usage);
    } else add(isSubagent ? this.subagents : this.main, isReply ? message.usage : usage);
  }

  // The larger of the two subagent counts: one may never have reported here, and omp counts only finished tasks.
  tokens(kind) {
    const key = kind === 'total' ? 'all' : 'written';
    return this.main[key] + Math.max(this.subagents[key], this.tasks[key]);
  }
}
