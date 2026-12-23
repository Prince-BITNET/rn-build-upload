/**
 * Pipeline view for server builds (lib/pipeline-view.js): pure logic and
 * the terminal / CI writers. No Jenkins involved.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { formatDuration, stageEstimates, stageRows, overallProgress, renderFrame, transitionLines, createPipelineView } = require('../lib/pipeline-view');

const ANDROID_HISTORY = [
  [{ name: 'Checkout', state: 'success', totalDurationMillis: 4000 }, { name: 'Android (APK)', state: 'success', totalDurationMillis: 240000 }],
  [{ name: 'Checkout', state: 'success', totalDurationMillis: 6000 }, { name: 'Android (APK)', state: 'success', totalDurationMillis: 120000 }],
  [{ name: 'Checkout', state: 'success', totalDurationMillis: 5000 }, { name: 'Android (APK)', state: 'failed', totalDurationMillis: 9000 }],
];

test('durations read like the Jenkins UI', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(4300), '4s');
  assert.equal(formatDuration(125000), '2m 05s');
  assert.equal(formatDuration(-5), '0s');
});

test('ETAs are medians of successful runs only', () => {
  const est = stageEstimates(ANDROID_HISTORY);
  assert.equal(est.get('Checkout'), 5000);
  assert.equal(est.get('Android (APK)'), 180000, 'the failed run is not counted');
  assert.equal(stageEstimates([]).size, 0);
});

test('skipped stages are not shown; running, pending and done stages show their times', () => {
  const now = 1_000_000;
  const rows = stageRows(
    [
      { name: 'Validate release', state: 'skipped' },
      { name: 'Checkout', state: 'success', totalDurationMillis: 4100, startTimeMillis: now - 9000 },
      { name: 'Android (APK)', state: 'running', startTimeMillis: now - 60000 },
      { name: 'iOS (ad-hoc IPA)', state: 'skipped' },
      { name: 'Upload', state: 'pending' },
    ],
    { now, estimates: stageEstimates(ANDROID_HISTORY) },
  );
  assert.deepEqual(rows.map((r) => r.name), ['Checkout', 'Android (APK)', 'Upload']);
  assert.equal(rows[0].detail, '4s');
  assert.equal(rows[1].detail, '1m 00s · ~2m 00s left', 'running: elapsed and the stage ETA');
  assert.equal(rows[2].detail, '', 'no history for this stage: no invented ETA');
});

test('a running stage without history shows elapsed time only', () => {
  const [row] = stageRows([{ name: 'Install deps', state: 'running', startTimeMillis: 0 }], { now: 3000 });
  assert.equal(row.detail, '3s');
});

test('overall progress is capped until the build ends; over-estimate is flagged', () => {
  assert.deepEqual(overallProgress({ elapsedMs: 210000, estimatedMs: 420000 }), { percent: 50, text: '3m 30s elapsed · ~3m 30s left' });
  assert.equal(overallProgress({ elapsedMs: 999000, estimatedMs: 420000 }).percent, 99);
  assert.match(overallProgress({ elapsedMs: 999000, estimatedMs: 420000 }).text, /longer than usual/);
  assert.deepEqual(overallProgress({ elapsedMs: 5000, estimatedMs: 0 }), { percent: null, text: '5s elapsed' });
  assert.deepEqual(overallProgress({ elapsedMs: 150000, estimatedMs: 420000, done: true, ok: true }), { percent: 100, text: 'done in 2m 30s' });
  assert.equal(overallProgress({ elapsedMs: 150000, estimatedMs: 420000, done: true, ok: false }).percent, null);
});

test('a frame lists the stages, then a progress bar', () => {
  const lines = renderFrame({
    title: 'jenkins · PTE Now WL App #40 · both',
    rows: [
      { name: 'Checkout', mark: '✓', detail: '4s' },
      { name: 'Android (APK)', mark: '●', detail: '1m 00s' },
    ],
    overall: { percent: 50, text: '3m elapsed · ~3m left' },
  });
  assert.equal(lines[0], 'jenkins · PTE Now WL App #40 · both');
  assert.equal(lines[1], '  ✓ Checkout       4s');
  assert.equal(lines[2], '  ● Android (APK)  1m 00s');
  assert.match(lines.at(-1), /^ {2}█{12}░{12} {2}50%  3m elapsed · ~3m left$/);
});

test('CI output: one line per stage transition, each printed once, no cursor codes', () => {
  const out = [];
  const view = createPipelineView({ write: (s) => out.push(s), tty: false });
  const rows = (states) => states.map(([name, state, detail]) => ({ name, state, mark: state === 'success' ? '✓' : '●', detail: detail || '' }));
  const overall = { percent: 0, text: '' };
  view.update({ title: 't', rows: rows([['Checkout', 'running']]), overall });
  view.update({ title: 't', rows: rows([['Checkout', 'running']]), overall });
  view.update({ title: 't', rows: rows([['Checkout', 'success', '4s']]), overall });
  view.update({ title: 't', rows: rows([['Checkout', 'success', '4s']]), overall });
  const text = out.join('');
  assert.equal(text, '  ● Checkout started\n  ✓ Checkout  4s\n');
  assert.doesNotMatch(text, /\x1b/);
});

test('terminal output redraws the frame in place, with the guide prefix', () => {
  const out = [];
  const view = createPipelineView({ write: (s) => out.push(s), tty: true, prefix: '│  ' });
  const frame = { title: 'T', rows: [{ name: 'A', state: 'running', mark: '●', detail: '1s' }], overall: { percent: 10, text: 'x' } };
  view.update(frame);
  view.update(frame);
  const joined = out.join('');
  assert.match(joined, /│  T\n│    ● A  1s/);
  assert.equal((joined.match(/\x1b\[4A\x1b\[0J/g) || []).length, 1, 'second frame moves up over the 4-line first frame');
});

test('transitionLines ignores states it already printed', () => {
  const printed = new Set();
  const rows = [{ name: 'X', state: 'success', mark: '✓', detail: '1s' }];
  assert.equal(transitionLines(rows, printed).length, 1);
  assert.equal(transitionLines(rows, printed).length, 0);
});

const { totalEstimate, runningStages } = require('../lib/pipeline-view');

test('a failed stage shows ✗ with its time; the stages after it are not listed', () => {
  const now = 100000;
  const rows = stageRows(
    [
      { name: 'Checkout', state: 'success', totalDurationMillis: 4000, startTimeMillis: 0 },
      { name: 'Android (APK)', state: 'failure', totalDurationMillis: 65000, startTimeMillis: 4000 },
      { name: 'iOS (ad-hoc IPA)', state: 'skipped' },
      { name: 'Upload', state: 'not_built' },
    ],
    { now },
  );
  assert.deepEqual(rows.map((r) => [r.name, r.mark, r.detail]), [
    ['Checkout', '✓', '4s'],
    ['Android (APK)', '✗', '1m 05s'],
  ]);
  assert.deepEqual(runningStages([{ name: 'x', state: 'aborted' }, { name: 'y', state: 'skipped' }]).map((s) => s.name), ['x']);
});

test('the estimate is the sum over the stages that run: an Android-only bar gets to ~100%', () => {
  const estimates = new Map([['Checkout', 5000], ['Install deps', 3000], ['Android (APK)', 120000], ['iOS (ad-hoc IPA)', 150000]]);
  const androidOnly = [
    { name: 'Checkout', state: 'success' },
    { name: 'Install deps', state: 'success' },
    { name: 'Android (APK)', state: 'running' },
    { name: 'iOS (ad-hoc IPA)', state: 'skipped' },
  ];
  const total = totalEstimate(androidOnly, estimates);
  assert.equal(total, 128000, 'iOS is not in the sum');
  const near = overallProgress({ elapsedMs: 126000, estimatedMs: total });
  assert.equal(near.percent, 98);
  assert.equal(totalEstimate([{ name: 'Checkout', state: 'running' }, { name: 'Brand new', state: 'running' }], estimates), null, 'a stage without history: fall back to Jenkins');
});

test('terminal lines are cut to the width so a wrapped line cannot break the redraw', () => {
  const out = [];
  const view = createPipelineView({ write: (s) => out.push(s), tty: true, prefix: '│  ', columns: 30 });
  view.update({ title: 'x'.repeat(80), rows: [{ name: 'Android (APK)', state: 'running', mark: '●', detail: '1m 00s · ~2m 00s left' }], overall: { percent: 50, text: 'y'.repeat(60) } });
  const lines = out.join('').split('\n').filter(Boolean);
  assert.ok(lines.every((l) => l.length <= 29), lines.map((l) => l.length).join(','));
});
