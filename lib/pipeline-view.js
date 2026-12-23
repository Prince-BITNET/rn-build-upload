/**
 * Build pipeline view for server builds: the stages of a Jenkins build as a
 * live list with one overall progress bar, instead of the raw console log.
 *
 * Input is Jenkins' Pipeline Graph data (`/job/<job>/<n>/stages/tree`, stages
 * with state, startTimeMillis, totalDurationMillis). Skipped stages are not
 * shown, so an Android-only build lists no iOS stage and vice versa.
 *
 * Estimates: per stage, the median duration of the last few successful builds
 * of the same platform; the overall bar uses Jenkins' estimatedDuration. An
 * ETA is shown only when there is history for it.
 */

const MARK = { success: '✓', running: '●', failed: '✗', pending: '○' };
/* Jenkins' state names seen on real builds: "failure" for a failed stage (checked
 * 2026-12-16); later stages are "skipped". Unknown names count as not yet run. */
const FAILED = new Set(['failure', 'failed', 'aborted', 'error']);
const NOT_RUN = new Set(['skipped', 'not_built', 'notbuilt']);
const BAR_WIDTH = 24;

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

/** Median duration per stage name over successful builds (history: array of stage arrays). */
function stageEstimates(history) {
  const byName = new Map();
  for (const stages of history) {
    for (const s of stages) {
      if (s.state !== 'success' || !(s.totalDurationMillis > 0)) continue;
      byName.set(s.name, [...(byName.get(s.name) || []), s.totalDurationMillis]);
    }
  }
  const out = new Map();
  for (const [name, values] of byName) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length / 2;
    out.set(name, sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2);
  }
  return out;
}

/** Rows for the stages that run: { name, state, mark, detail }. */
/** The stages that run for this build (not skipped / not built). */
function runningStages(stages) {
  return stages.filter((s) => !NOT_RUN.has(s.state));
}

/**
 * Estimated total of the stages that run, from history; null unless every
 * running stage has a median (then the caller falls back to Jenkins' estimate).
 */
function totalEstimate(stages, estimates) {
  const shown = runningStages(stages);
  if (!shown.length || !shown.every((s) => estimates.has(s.name))) return null;
  return shown.reduce((sum, s) => sum + estimates.get(s.name), 0);
}

function stageRows(stages, { now, estimates = new Map() }) {
  return runningStages(stages)
    .map((s) => {
      const est = estimates.get(s.name);
      const elapsed = now - (s.startTimeMillis ?? now);
      if (s.state === 'success' || FAILED.has(s.state)) {
        const ok = s.state === 'success';
        return { name: s.name, state: ok ? 'success' : 'failed', mark: ok ? MARK.success : MARK.failed, detail: formatDuration(s.totalDurationMillis || 0) };
      }
      if (s.state === 'running') {
        const left = est ? ` · ~${formatDuration(Math.max(est - elapsed, 0))} left` : '';
        return { name: s.name, state: 'running', mark: MARK.running, detail: `${formatDuration(elapsed)}${left}` };
      }
      return { name: s.name, state: 'pending', mark: MARK.pending, detail: est ? `~${formatDuration(est)}` : '' };
    });
}

/**
 * Overall progress: percent (capped at 99 until the build ends) and the
 * remaining time from Jenkins' estimate, or null when there is no estimate.
 */
function overallProgress({ elapsedMs, estimatedMs, done = false, ok = true }) {
  if (done) return { percent: ok ? 100 : null, text: ok ? `done in ${formatDuration(elapsedMs)}` : `failed after ${formatDuration(elapsedMs)}` };
  if (!(estimatedMs > 0)) return { percent: null, text: `${formatDuration(elapsedMs)} elapsed` };
  if (elapsedMs > estimatedMs) return { percent: 99, text: `${formatDuration(elapsedMs)} elapsed · longer than usual` };
  return {
    percent: Math.min(99, Math.floor((elapsedMs / estimatedMs) * 100)),
    text: `${formatDuration(elapsedMs)} elapsed · ~${formatDuration(estimatedMs - elapsedMs)} left`,
  };
}

function bar(percent) {
  if (percent === null) return ''.padEnd(BAR_WIDTH, '░');
  const filled = Math.round((percent / 100) * BAR_WIDTH);
  return `${'█'.repeat(filled)}${'░'.repeat(BAR_WIDTH - filled)} ${String(percent).padStart(3)}%`;
}

/** The lines of one frame (no prefix; the view adds it). */
function renderFrame({ title, rows, overall }) {
  const width = Math.max(0, ...rows.map((r) => r.name.length));
  const lines = [title, ...rows.map((r) => `  ${r.mark} ${r.name.padEnd(width)}  ${r.detail}`.trimEnd())];
  lines.push('');
  lines.push(`  ${bar(overall.percent)}  ${overall.text}`);
  return lines;
}

/** One line per stage transition, for CI and log files: "  ✓ Checkout  4s". */
function transitionLines(rows, printed) {
  const out = [];
  for (const r of rows) {
    const key = `${r.name}:${r.state}`;
    if (printed.has(key)) continue;
    printed.add(key);
    if (r.state === 'running') out.push(`  ${r.mark} ${r.name} started`);
    else out.push(`  ${r.mark} ${r.name}  ${r.detail}`.trimEnd());
  }
  return out;
}

/**
 * Writes frames. On a terminal the frame is redrawn in place (cursor up over
 * the previous frame). Otherwise only stage transitions are written.
 * `prefix` is added to every line (clack's guide bar in interactive mode).
 */
function createPipelineView({ write = (s) => process.stdout.write(s), tty = false, prefix = '', columns = process.stdout.columns || 0 } = {}) {
  let previousLines = 0;
  const printed = new Set();
  /* A line wider than the terminal wraps and throws the cursor-up count off. */
  const fit = (line) => (columns > 1 && line.length >= columns ? `${line.slice(0, columns - 2)}…` : line);
  return {
    update({ title, rows, overall }) {
      if (tty) {
        const lines = renderFrame({ title, rows, overall }).map((l) => fit(`${prefix}${l}`));
        if (previousLines) write(`\x1b[${previousLines}A\x1b[0J`);
        write(`${lines.join('\n')}\n`);
        previousLines = lines.length;
        return;
      }
      const lines = transitionLines(rows, printed).map((l) => `${prefix}${l}`);
      if (lines.length) write(`${lines.join('\n')}\n`);
    },
  };
}

module.exports = { MARK, formatDuration, stageEstimates, runningStages, totalEstimate, stageRows, overallProgress, renderFrame, transitionLines, createPipelineView };
