// The wording of the two lines under "Playing Oh My Pi".
const EFFORT = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' };

export function tokenText(n) {
  const short = (value, unit) => `${value.toFixed(1).replace(/\.0$/, '')}${unit}`;
  if (n >= 999_950) return `${short(n / 1e6, 'M')} tokens`;
  if (n >= 1000) return `${short(n / 1e3, 'K')} tokens`;
  return `${n} token${n === 1 ? '' : 's'}`;
}

export function durationText(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

export function detailsText({ model, effort, tokens }) {
  const left = [model, EFFORT[effort]].filter(Boolean).join(' ');
  return [left, tokens ? tokenText(tokens) : ''].filter(Boolean).join('・').slice(0, 128);
}

// `threads` are the open sessions, starting with the one to show.
export function stateText(threads, now = Date.now()) {
  const working = threads.filter((thread) => thread.working);
  const subagents = working.reduce((sum, thread) => sum + thread.subagents, 0);
  const agents = subagents ? `${subagents} subagent${subagents === 1 ? '' : 's'}` : '';
  if (!working.length) return `Idle・${durationText(now - Math.max(...threads.map((thread) => thread.idleSince)))}`;
  if (working.length > 1) return `Working・${working.length} threads${agents && ` (${agents})`}`;
  if (agents) return `Working・${agents}`;
  const [{ turnTokens, turnStart }] = working;
  // omp reports tokens only when a step finishes, so show the time until the first one does.
  return `Working・${turnTokens ? tokenText(turnTokens) : durationText(now - turnStart)}`;
}
