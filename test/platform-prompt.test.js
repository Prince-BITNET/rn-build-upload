/**
 * Platform question with the nested Android ABI pair: keystrokes are fed to
 * the real prompt through in-memory streams.
 */

const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { isCancel } = require('@clack/prompts');

const { selectPlatforms } = require('../lib/platform-prompt');

const PLATFORMS = [
  { value: 'android', label: 'Android', hint: 'Gradle release APK' },
  { value: 'ios', label: 'iOS' },
];
const ABIS = [
  { value: 'arm64-v8a', label: 'arm64-v8a' },
  { value: 'universal', label: 'Universal' },
];
const [SPACE, ENTER, DOWN, UP, CTRL_C] = [' ', '\r', '\x1b[B', '\x1b[A', '\x03'];

async function press(keys, { platforms = PLATFORMS, initialAbi = 'arm64-v8a' } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let screen = '';
  output.on('data', (d) => (screen += d));
  const done = selectPlatforms({ message: 'Select build platform(s)', platforms, abis: ABIS, initialAbi, input, output });
  for (const key of keys) {
    await new Promise((r) => setTimeout(r, 5));
    input.write(key);
  }
  return { result: await done, screen: screen.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '') };
}

test('ticking Android reveals the ABI pair with arm64-v8a preselected; no extra step', async () => {
  const { result, screen } = await press([SPACE, ENTER]);
  assert.deepEqual(result, { platforms: ['android'], abi: 'arm64-v8a' });
  assert.match(screen, /arm64-v8a/);
  assert.match(screen, /Android \(arm64-v8a\)/, 'the confirmed line names the choice');
  assert.match(screen, /↑\/↓ to navigate • Space: select • Enter: confirm/, 'instructions footer');
});

test('the nested pair is a radio: picking one unpicks the other, Android stays ticked', async () => {
  assert.deepEqual((await press([SPACE, DOWN, DOWN, SPACE, ENTER])).result, { platforms: ['android'], abi: 'universal' });
  assert.deepEqual((await press([SPACE, DOWN, DOWN, SPACE, UP, SPACE, SPACE, ENTER])).result, { platforms: ['android'], abi: 'arm64-v8a' });
  assert.deepEqual((await press([SPACE, ENTER], { initialAbi: 'universal' })).result, { platforms: ['android'], abi: 'universal' });
});

test('iOS alone has no ABI and never shows the pair', async () => {
  const { result, screen } = await press([DOWN, SPACE, ENTER]);
  assert.deepEqual(result, { platforms: ['ios'], abi: null });
  assert.doesNotMatch(screen, /arm64-v8a/);
  assert.deepEqual((await press([SPACE, ENTER], { platforms: [PLATFORMS[1]] })).result, { platforms: ['ios'], abi: null });
});

test('both platforms, untick, wrap-around and the a / i shortcuts', async () => {
  const both = { platforms: ['android', 'ios'], abi: 'arm64-v8a' };
  assert.deepEqual((await press([SPACE, DOWN, DOWN, DOWN, SPACE, ENTER])).result, both);
  assert.deepEqual((await press([UP, SPACE, UP, SPACE, ENTER])).result, both, 'platform order, not tick order');
  assert.deepEqual((await press([SPACE, SPACE, DOWN, SPACE, ENTER])).result, { platforms: ['ios'], abi: null });
  assert.deepEqual((await press(['a', ENTER])).result, both);
  /* cursor on iOS (last row) when the pair disappears: it must stay on a row */
  assert.deepEqual((await press([SPACE, DOWN, DOWN, DOWN, 'i', SPACE, SPACE, ENTER])).result, { platforms: ['ios'], abi: null });
});

test('nothing ticked is refused; Ctrl+C cancels', async () => {
  const { result, screen } = await press([ENTER, SPACE, ENTER]);
  assert.match(screen, /select at least one platform/);
  assert.deepEqual(result, { platforms: ['android'], abi: 'arm64-v8a' });
  assert.ok(isCancel((await press([SPACE, CTRL_C])).result));
});
