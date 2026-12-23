/**
 * Spawn-level tests of the real `ship` entry point in throwaway projects.
 *
 * MOCKED: gradlew / xcodebuild / apksigner / pbcopy are shell stand-ins and
 * every upload provider is stubbed (test/helpers/ship-harness.js). These
 * tests prove the CLI contract — exit codes, --output-json, locking,
 * APPConfig restoration, cleanup, cancellation, no clipboard in CI — not
 * that a real Gradle/Xcode build or upload works.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { makeSandbox, spawnShip, waitForFile } = require('./helpers/fixture');

const ANDROID_CI = ['--platform', 'android', '--ci'];

function assertClean(sb, label = '') {
  assert.equal(sb.readAppConfig(), sb.originalAppConfig, `${label}APPConfig.js restored byte-for-byte`);
  assert.deepEqual(sb.locks(), [], `${label}project lock released`);
  assert.deepEqual(sb.leftoverTemp(), [], `${label}no rn-build-upload temp dirs left`);
  assert.equal(fs.existsSync(sb.pbcopyMarker), false, `${label}pbcopy never called`);
}

test('CI success: exit 0, JSON success with URL + sha256, share message last, no clipboard', async () => {
  const sb = makeSandbox({ git: true });
  try {
    const { done } = spawnShip(sb, [...ANDROID_CI, '--prod', '--output-json', sb.resultPath]);
    const r = await done;
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines[lines.length - 1], 'Demo-App (PROD): [Android Build Link](https://install.example.test/appshare/app-release.apk)');
    assert.doesNotMatch(r.stdout, /clipboard/i);
    assert.equal(r.stderr, '');

    const doc = sb.readResult();
    assert.equal(doc.outcome, 'success');
    assert.equal(doc.exitCode, 0);
    assert.equal(doc.request.environment, 'prod');
    assert.equal(doc.request.provider, 'appshare');
    assert.equal(doc.request.expiresInDays, 90, 'AppShare links default to 90 days');
    assert.match(doc.project.commitSha, /^[0-9a-f]{40}$/);
    assert.equal(doc.project.workingTreeDirty, false, 'git state is read before APPConfig.js is patched');
    const [android] = doc.platforms;
    assert.equal(android.artifactUrl, 'https://install.example.test/appshare/app-release.apk');
    assert.match(android.artifact.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(android.artifact.signature.schemes, ['v2']);
    assert.deepEqual(android.version, { name: '1.2.3', code: '7' });
    assert.equal(typeof android.durations.buildMs, 'number');
    assert.equal(typeof android.durations.uploadMs, 'number');
    assert.deepEqual(sb.uploadCalls().map((c) => c.ci), [true]);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('CI upload failure: exit 1, JSON failure without URL, APK kept, state restored', async () => {
  const sb = makeSandbox();
  try {
    const { done } = spawnShip(sb, [...ANDROID_CI, '--prod', '--output-json', sb.resultPath], { upload: 'fail' });
    const r = await done;
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Upload failed\./);
    assert.match(r.stderr, /APK built successfully: android\/app\/build\/outputs\/apk\/release\/app-release\.apk/);
    assert.doesNotMatch(r.stdout, /Build Link\]\(/, 'no share message on failure');
    const doc = sb.readResult();
    assert.equal(doc.outcome, 'failure');
    assert.equal(doc.exitCode, 1);
    assert.equal(doc.error.code, 'UPLOAD_FAILED');
    assert.equal(doc.error.platform, 'android');
    assert.equal(doc.platforms[0].status, 'failure');
    assert.equal(doc.platforms[0].artifactUrl, null);
    assert.ok(fs.existsSync(path.join(sb.project, 'android/app/build/outputs/apk/release/app-release.apk')), 'the build output (not a temp file) is kept');
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

for (const [mode, code] of [
  ['unsigned', 'APK_UNSIGNED'],
  ['invalid', 'APK_SIGNATURE_INVALID'],
  ['nojava', 'APK_VERIFY_UNAVAILABLE'],
]) {
  test(`APK signature "${mode}" fails closed before any upload (${code})`, async () => {
    const sb = makeSandbox();
    try {
      const { done } = spawnShip(sb, [...ANDROID_CI, '--uat', '--output-json', sb.resultPath], { env: { SHIP_TEST_APKSIGNER: mode } });
      const r = await done;
      assert.equal(r.code, 1);
      assert.match(r.stderr, /not uploading/);
      assert.deepEqual(sb.uploadCalls(), [], 'the upload provider was never called');
      const doc = sb.readResult();
      assert.equal(doc.outcome, 'failure');
      assert.equal(doc.error.code, code);
      assert.equal(doc.error.phase, 'artifact');
      assert.equal(doc.platforms[0].artifactUrl, null);
      assertClean(sb);
    } finally {
      sb.cleanup();
    }
  });
}

test('apksigner missing entirely: APK_VERIFY_UNAVAILABLE, nothing uploaded', async () => {
  const sb = makeSandbox();
  try {
    const { done } = spawnShip(sb, [...ANDROID_CI, '--uat', '--output-json', sb.resultPath], {
      /* empty SDK locations, PATH without apksigner (but with node's dir for the shebang-less tools) */
      env: { SHIP_APKSIGNER: '', ANDROID_HOME: path.join(sb.base, 'no-sdk'), ANDROID_SDK_ROOT: '', PATH: `${sb.bin}${path.delimiter}/usr/bin${path.delimiter}/bin` },
    });
    const r = await done;
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /apksigner was not found/);
    assert.deepEqual(sb.uploadCalls(), []);
    assert.equal(sb.readResult().error.code, 'APK_VERIFY_UNAVAILABLE');
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('build failure: exit 1 with BUILD_FAILED and APPConfig restored', async () => {
  const sb = makeSandbox();
  try {
    const { done } = spawnShip(sb, [...ANDROID_CI, '--prod', '--output-json', sb.resultPath], { env: { SHIP_TEST_GRADLE_FAIL: '1' } });
    const r = await done;
    assert.equal(r.code, 1);
    const doc = sb.readResult();
    assert.equal(doc.error.code, 'BUILD_FAILED');
    assert.equal(doc.error.phase, 'build');
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('usage errors exit 2 and are still reported in the JSON', async () => {
  const sb = makeSandbox();
  try {
    /* --ci without an environment flag no longer falls back to APPConfig.js */
    let r = await spawnShip(sb, [...ANDROID_CI, '--output-json', sb.resultPath]).done;
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Missing environment flag/);
    assert.equal(sb.readResult().error.code, 'USAGE');
    assert.equal(sb.readResult().outcome, 'failure');

    /* bad option */
    r = await spawnShip(sb, ['--ci', '--bogus', '--output-json', sb.resultPath]).done;
    assert.equal(r.code, 2);
    assert.equal(sb.readResult().error.code, 'USAGE');

    /* --ci without --platform */
    r = await spawnShip(sb, ['--ci', '--uat', '--output-json', sb.resultPath]).done;
    assert.equal(r.code, 2);
    assert.equal(sb.readResult().error.code, 'USAGE');
    assert.deepEqual(sb.uploadCalls(), []);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('an unwritable --output-json path is rejected before building', async () => {
  const sb = makeSandbox();
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--output-json', path.join(sb.base, 'missing-dir', 'r.json')]).done;
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--output-json directory is missing or not writable/);
    assert.doesNotMatch(r.stdout, /Building/);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('a stale result file from an earlier run never survives a failed run', async () => {
  const sb = makeSandbox();
  try {
    fs.writeFileSync(sb.resultPath, JSON.stringify({ outcome: 'success', platforms: [{ artifactUrl: 'https://old' }] }));
    const r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--output-json', sb.resultPath], { upload: 'fail' }).done;
    assert.equal(r.code, 1);
    const doc = sb.readResult();
    assert.equal(doc.outcome, 'failure');
    assert.ok(!JSON.stringify(doc).includes('https://old'));
  } finally {
    sb.cleanup();
  }
});

test('concurrent runs: the second fails fast with LOCKED (exit 3) and touches nothing', async () => {
  const sb = makeSandbox({ isUAT: true });
  const gate = path.join(sb.base, 'gate');
  try {
    const first = spawnShip(sb, [...ANDROID_CI, '--prod', '--output-json', sb.resultPath], { env: { SHIP_TEST_GATE: gate } });
    await waitForFile(`${gate}.waiting`);
    /* the first run holds the lock and has APPConfig patched to prod */
    assert.match(sb.readAppConfig(), /const isUAT = false;/);
    assert.equal(sb.locks().length, 1);

    const secondResult = path.join(sb.base, 'second.json');
    const second = await spawnShip(sb, [...ANDROID_CI, '--uat', '--output-json', secondResult]).done;
    assert.equal(second.code, 3, second.stderr);
    assert.match(second.stderr, /Another ship run is already using this project/);
    assert.doesNotMatch(second.stdout, /Building/);
    const secondDoc = JSON.parse(fs.readFileSync(secondResult, 'utf8'));
    assert.equal(secondDoc.error.code, 'LOCKED');
    assert.equal(secondDoc.exitCode, 3);
    assert.match(sb.readAppConfig(), /const isUAT = false;/, 'the second run did not touch the first run\'s APPConfig');
    assert.equal(sb.locks().length, 1, 'the second run did not remove the first run\'s lock');

    fs.writeFileSync(gate, '');
    const r = await first.done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(sb.readResult().outcome, 'success');
    assertClean(sb);
  } finally {
    fs.writeFileSync(gate, '');
    sb.cleanup();
  }
});

test('SIGTERM during the build: exit 130, cancelled JSON, APPConfig restored, unlocked', async () => {
  const sb = makeSandbox();
  const gate = path.join(sb.base, 'gate');
  try {
    const run = spawnShip(sb, [...ANDROID_CI, '--prod', '--output-json', sb.resultPath], { env: { SHIP_TEST_GATE: gate } });
    await waitForFile(`${gate}.waiting`);
    run.child.kill('SIGTERM');
    const r = await run.done;
    assert.equal(r.code, 130, r.stderr);
    const doc = sb.readResult();
    assert.equal(doc.outcome, 'cancelled');
    assert.equal(doc.error.code, 'CANCELLED');
    assert.equal(doc.platforms[0].artifactUrl, null);
    assert.deepEqual(sb.uploadCalls(), []);
    assertClean(sb);
  } finally {
    fs.writeFileSync(gate, '');
    sb.cleanup();
  }
});

test('iOS: the staged IPA dir is removed after a failed upload (and the message says so)', async () => {
  const sb = makeSandbox({ android: false, ios: true });
  try {
    const r = await spawnShip(sb, ['--platform', 'ios', '--ci', '--prod', '--output-json', sb.resultPath], { upload: 'fail' }).done;
    assert.equal(r.code, 1, r.stderr);
    assert.deepEqual(sb.uploadCalls().map((c) => [c.file, c.existed]), [['Demo.ipa', true]], 'the IPA existed while uploading');
    assert.match(r.stderr, /the staged IPA was removed/);
    assert.equal(sb.readResult().error.code, 'UPLOAD_FAILED');
    assert.match(sb.readResult().platforms[0].artifact.sha256, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(path.join(sb.products, 'Demo.app')), 'the build output in DerivedData is not touched');
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('iOS: SIGTERM during the upload removes the staged IPA and exits 130', async () => {
  const sb = makeSandbox({ android: false, ios: true });
  try {
    const run = spawnShip(sb, ['--platform', 'ios', '--ci', '--prod', '--output-json', sb.resultPath], { upload: 'hang' });
    await run.waitFor(/Uploading to AppShare/);
    assert.equal(sb.leftoverTemp().length, 1, 'the staged IPA dir exists during the upload');
    run.child.kill('SIGTERM');
    const r = await run.done;
    assert.equal(r.code, 130, r.stderr);
    assert.equal(sb.readResult().outcome, 'cancelled');
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('iOS success removes the staged IPA too; both platforms report their own results', async () => {
  const sb = makeSandbox({ android: true, ios: true });
  try {
    const r = await spawnShip(sb, ['--platform', 'android,ios', '--ci', '--uat', '--output-json', sb.resultPath]).done;
    assert.equal(r.code, 0, r.stderr);
    const doc = sb.readResult();
    assert.equal(doc.outcome, 'success');
    assert.deepEqual(doc.platforms.map((p) => [p.platform, p.status]), [['android', 'success'], ['ios', 'success']]);
    assert.equal(doc.platforms[1].artifact.signature, null, 'IPA signatures are not checked by ship');
    const iosCall = sb.uploadCalls().find((c) => c.file === 'Demo.ipa');
    assert.match(iosCall.meta.iconPath, /ios\/Demo\/Images\.xcassets\/AppIcon\.appiconset\/1024\.png$/, 'largest AppIcon image');
    const lines = r.stdout.trim().split('\n');
    assert.deepEqual(lines.slice(-2), [
      'Demo-App (STAG): [Android Build Link](https://install.example.test/appshare/app-release.apk)',
      'Demo-App (STAG): [iOS Build Link](https://install.example.test/appshare/Demo.ipa)',
    ]);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('without --output-json nothing is written and CI output is unchanged otherwise', async () => {
  const sb = makeSandbox();
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--uat']).done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(fs.existsSync(sb.resultPath), false);
    assert.match(r.stdout, /Demo-App \(STAG\): \[Android Build Link\]/);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('regression: --provider betadrop is routed to the BetaDrop provider in CI', async () => {
  const sb = makeSandbox();
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--provider', 'betadrop', '--output-json', sb.resultPath]).done;
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Uploading to BetaDrop\.\.\./);
    assert.deepEqual(sb.uploadCalls().map((c) => c.provider), ['betadrop']);
    assert.equal(sb.readResult().request.provider, 'betadrop');
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

/* ---------------------------------------------------------------- */
/* Release-readiness review regressions                              */
/* ---------------------------------------------------------------- */

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

test('review #1: a cancel during the checksum never starts the upload', async () => {
  const sb = makeSandbox();
  const marker = path.join(sb.base, 'hashing');
  try {
    const run = spawnShip(sb, [...ANDROID_CI, '--uat', '--output-json', sb.resultPath], { env: { SHIP_TEST_SLOW_HASH: marker } });
    await waitForFile(marker);
    run.child.kill('SIGTERM');
    const r = await run.done;
    assert.equal(r.code, 130, r.stderr);
    assert.deepEqual(sb.uploadCalls(), [], 'no upload may start after the cancel');
    assert.doesNotMatch(r.stdout, /Uploading to/);
    assert.equal(sb.readResult().outcome, 'cancelled');
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('review #3: a build killed by a signal without a cancel is BUILD_FAILED (exit 1), not cancelled', async () => {
  const sb = makeSandbox();
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--prod', '--output-json', sb.resultPath], { env: { SHIP_TEST_GRADLE_KILL: '1' } }).done;
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /Gradle was killed by SIGKILL/);
    const doc = sb.readResult();
    assert.equal(doc.outcome, 'failure');
    assert.equal(doc.error.code, 'BUILD_FAILED');
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('review #4: descendants of a cancelled build (even ones ignoring INT/TERM) do not survive', async () => {
  const sb = makeSandbox();
  const gate = path.join(sb.base, 'gate');
  const pidFile = path.join(sb.base, 'grandchild.pid');
  let grandchild = null;
  try {
    const run = spawnShip(sb, [...ANDROID_CI, '--uat', '--output-json', sb.resultPath], { env: { SHIP_TEST_GATE: gate, SHIP_TEST_GRANDCHILD: pidFile } });
    await waitForFile(`${gate}.waiting`);
    grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(pidAlive(grandchild), 'grandchild running before the cancel');
    const killedAt = Date.now();
    run.child.kill('SIGTERM');
    const r = await run.done;
    assert.equal(r.code, 130, r.stderr);
    /* The grandchild holds ship's stdout pipe and ignores INT/TERM: ship must
     * neither wait for it (it sleeps 31.7s) nor for the 20s SIGKILL escalation. */
    assert.ok(Date.now() - killedAt < 8000, `cancel took ${Date.now() - killedAt}ms`);
    /* reaped by the exit hook (SIGTERM ignored -> SIGKILL within ~1s) */
    const deadline = Date.now() + 3000;
    while (pidAlive(grandchild) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    assert.equal(pidAlive(grandchild), false, 'the grandchild must not outlive the cancelled run');
    assertClean(sb);
  } finally {
    if (grandchild && pidAlive(grandchild)) process.kill(grandchild, 'SIGKILL');
    fs.writeFileSync(gate, '');
    sb.cleanup();
  }
});

test('review #5: --check and --help remove a stale result instead of leaving it', async () => {
  const sb = makeSandbox();
  try {
    for (const args of [['--check'], ['--help']]) {
      fs.writeFileSync(sb.resultPath, JSON.stringify({ outcome: 'success' }));
      const r = await spawnShip(sb, [...args, '--output-json', sb.resultPath]).done;
      assert.equal(r.code, 0, `${args}: ${r.stderr}`);
      assert.equal(fs.existsSync(sb.resultPath), false, `${args} must not leave a stale result`);
    }
  } finally {
    sb.cleanup();
  }
});

test('review: --ci argument errors are rejected before locking or reading project settings', async () => {
  const sb = makeSandbox({ android: false, ios: true });
  try {
    /* a fake xcodebuild that would leave a marker if -showBuildSettings ran */
    const marker = path.join(sb.base, 'xcodebuild-ran');
    fs.writeFileSync(path.join(sb.bin, 'xcodebuild'), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    const r = await spawnShip(sb, ['--platform', 'ios', '--ci', '--output-json', sb.resultPath]).done;
    assert.equal(r.code, 2);
    assert.equal(fs.existsSync(marker), false, 'xcodebuild must not run');
    assert.equal(fs.existsSync(sb.lockDir), false, 'no lock taken');
    assert.equal(sb.readResult().error.code, 'USAGE');
  } finally {
    sb.cleanup();
  }
});

test('review #6: the uploaded APK is a private snapshot; the build output stays in place', async () => {
  const sb = makeSandbox();
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--output-json', sb.resultPath]).done;
    assert.equal(r.code, 0, r.stderr);
    const [call] = sb.uploadCalls();
    assert.equal(call.file, 'app-release.apk');
    assert.equal(call.existed, true);
    assert.match(r.stdout, /APK: android\/app\/build\/outputs\/apk\/release\/app-release\.apk \(/, 'CI output names the build output, not the temp copy');
    assert.ok(fs.existsSync(path.join(sb.project, 'android/app/build/outputs/apk/release/app-release.apk')));
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

/* ---------------------------------------------------------------- */
/* AppShare (default provider)                                       */
/* ---------------------------------------------------------------- */

test('AppShare: default 90 days, build metadata passed, --expires-in-days overrides', async () => {
  const sb = makeSandbox();
  try {
    let r = await spawnShip(sb, [...ANDROID_CI, '--uat']).done;
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Signing in to AppShare\.\.\./);
    assert.match(r.stdout, /Uploading to AppShare\.\.\./);
    const [first] = sb.uploadCalls();
    assert.equal(first.provider, 'appshare');
    assert.equal(first.expiresInDays, 90);
    assert.deepEqual({ ...first.meta, iconPath: undefined }, { version: '1.2.3', buildNumber: '7', bundleId: 'com.example.demo', iconPath: undefined });
    assert.match(first.meta.iconPath, /android\/app\/src\/main\/res\/mipmap-xxhdpi\/ic_launcher\.png$/, 'densest launcher icon');
    assert.equal(first.name, 'DemoApp Android Staging');

    r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--expires-in-days', 'never', '--output-json', sb.resultPath]).done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(sb.uploadCalls()[1].expiresInDays, 'never');
    assert.equal(sb.readResult().request.expiresInDays, 'never');

    r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--expires-in-days=7']).done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(sb.uploadCalls()[2].expiresInDays, 7);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('AppShare: invalid expiry, or expiry with another provider, is a usage error before building', async () => {
  const sb = makeSandbox();
  try {
    for (const args of [['--expires-in-days', '45'], ['--expires-in-days'], ['--provider', 'shareipa', '--expires-in-days', '30']]) {
      const r = await spawnShip(sb, [...ANDROID_CI, '--uat', ...args, '--output-json', sb.resultPath]).done;
      assert.equal(r.code, 2, `${args}: ${r.stderr}`);
      assert.match(r.stderr, /expires-in-days/);
      assert.doesNotMatch(r.stdout, /Building/);
      assert.equal(sb.readResult().error.code, 'USAGE');
    }
    assert.deepEqual(sb.uploadCalls(), []);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('AppShare: a failed sign-in stops the run before the build (exit 1, UPLOAD_AUTH_FAILED)', async () => {
  const sb = makeSandbox();
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--prod', '--output-json', sb.resultPath], { env: { SHIP_TEST_PREFLIGHT: 'fail' } }).done;
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /AppShare sign-in failed/);
    assert.doesNotMatch(r.stdout, /Building/, 'no build after a failed sign-in');
    const doc = sb.readResult();
    assert.equal(doc.error.code, 'UPLOAD_AUTH_FAILED');
    assert.equal(doc.error.phase, 'preflight');
    assert.deepEqual(sb.uploadCalls(), []);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('Android ABI: Gradle gets arm64-v8a by default and all four ABIs with --abi universal', async () => {
  const sb = makeSandbox({ ios: true });
  try {
    /* --verbose streams the stand-in gradlew, which echoes its arguments */
    for (const [args, gradle, abi] of [
      [[], 'arm64-v8a', 'arm64-v8a'],
      [['--abi', 'universal'], 'armeabi-v7a,arm64-v8a,x86,x86_64', 'universal'],
    ]) {
      const r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--verbose', ...args, '--output-json', sb.resultPath]).done;
      assert.equal(r.code, 0, r.stderr);
      assert.ok(r.stdout.includes(`fake gradle: assembleRelease -PreactNativeArchitectures=${gradle}\n`), r.stdout);
      assert.equal(sb.readResult().request.abi, abi);
    }
    const ios = await spawnShip(sb, ['--platform', 'ios', '--ci', '--uat', '--output-json', sb.resultPath]).done;
    assert.equal(ios.code, 0, ios.stderr);
    assert.equal(sb.readResult().request.abi, null);
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

/* ---------------------------------------------------------------- */
/* Build on: the Jenkins build server (fake Jenkins on 127.0.0.1)    */
/* ---------------------------------------------------------------- */

async function fakeJenkinsFor(sb, { result = 'SUCCESS', files = ['android/app/build/outputs/apk/release/app-release.apk'], neverStarts = false } = {}) {
  const http = require('node:http');
  const apk = fs.readFileSync(path.join(sb.base, 'fixture.apk'));
  const seen = [];
  let polls = 0;
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url);
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ method: req.method, url, body });
      if (url === '/whoAmI/api/json') return res.end(JSON.stringify({ authenticated: true }));
      if (req.method === 'POST' && url.endsWith('/buildWithParameters')) return res.writeHead(201, { location: '/queue/item/5/' }).end();
      if (url === '/queue/item/5/api/json') return res.end(JSON.stringify(neverStarts || ++polls < 2 ? { why: 'Build #39 is already in progress (ETA: 6 min 21 sec)' } : { executable: { number: 9 } }));
      if (req.method === 'POST' && url.startsWith('/queue/cancelItem')) return res.writeHead(302, { location: '/' }).end();
      if (url.includes('/9/logText/progressiveText')) return res.writeHead(200, { 'x-text-size': '20' }).end('[Pipeline] stage\nFinished\n');
      if (url.includes('/9/stages/tree')) {
        const stage = (name, state, totalDurationMillis = 0) => ({ name, state, totalDurationMillis, startTimeMillis: Date.now() - 1000 });
        return res.end(JSON.stringify({ status: 'ok', data: { stages: [stage('Validate release', 'skipped'), stage('Checkout', 'success', 4000), stage('Android (APK)', 'success', 65000), stage('iOS (ad-hoc IPA)', 'skipped')] } }));
      }
      if (url.includes('/9/api/json')) {
        return res.end(JSON.stringify({ number: 9, building: false, result, duration: 1000, artifacts: result === 'SUCCESS' ? files.map((f) => ({ fileName: path.basename(f), relativePath: f })) : [] }));
      }
      if (files.some((f) => url.endsWith(`/9/artifact/${f}`))) return res.writeHead(200, { 'content-length': apk.length }).end(apk);
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { env: { JENKINS_URL: `http://127.0.0.1:${server.address().port}`, JENKINS_USER: 'dev', JENKINS_TOKEN: 'tok\n' }, seen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

test('build on server: Jenkins builds, ship downloads, verifies and uploads; APPConfig untouched', async () => {
  const sb = makeSandbox();
  const fake = await fakeJenkinsFor(sb);
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--prod', '--build-on', 'server', '--branch', 'dev-wl', '--verbose', '--output-json', sb.resultPath], { env: fake.env }).done;
    assert.equal(r.code, 0, r.stderr);
    const post = fake.seen.find((x) => x.method === 'POST');
    assert.equal(post.url, '/job/PTE Now WL App/buildWithParameters', '*-wl branch -> white label job');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(post.body)), {
      ENVIRONMENT: 'production', PLATFORM: 'android', BUILD_PURPOSE: 'testing', PACKAGE_TYPE: 'apk', BRANCH: 'dev-wl',
      ABI_ALL: 'false', ABI_ARMEABI_V7A: 'false', ABI_ARM64_V8A: 'true', ABI_X86: 'false', ABI_X86_64: 'false',
    });
    assert.equal((r.stdout.match(/Waiting: Build #39 is already in progress/g) || []).length, 1, 'a countdown is reported once');
    assert.doesNotMatch(r.stdout, /fake gradle/, 'nothing built locally');
    assert.deepEqual(sb.uploadCalls().map((c) => c.file), ['app-release.apk']);
    const doc = sb.readResult();
    assert.equal(doc.outcome, 'success');
    assert.equal(doc.request.buildOn, 'server');
    assert.equal(doc.request.branch, 'dev-wl');
    assert.deepEqual(doc.platforms[0].artifact.signature.schemes, ['v2']);
    assert.equal(sb.readAppConfig(), sb.originalAppConfig, 'local APPConfig.js never patched');
    assertClean(sb);
  } finally {
    await fake.close();
    sb.cleanup();
  }
});

test('build on server: a failed Jenkins build is BUILD_FAILED with the log link; nothing uploaded', async () => {
  const sb = makeSandbox();
  const fake = await fakeJenkinsFor(sb, { result: 'FAILURE' });
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--build-on', 'server', '--branch', 'dev', '--output-json', sb.resultPath], { env: fake.env }).done;
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /Android build failed on the server/);
    assert.match(r.stderr, /Alfa%20PTE%20App\/9\/console/);
    assert.equal(sb.readResult().error.code, 'BUILD_FAILED');
    assert.deepEqual(sb.uploadCalls(), []);
    assertClean(sb);
  } finally {
    await fake.close();
    sb.cleanup();
  }
});

test('build on server: usage errors before anything runs', async () => {
  const sb = makeSandbox();
  try {
    for (const [args, re] of [
      [['--build-on', 'cloud'], /--build-on/],
      [['--branch', 'dev'], /only used with --build-on server/],
      [['--build-on', 'server', '--branch', 'dev'], /login is not set/],
    ]) {
      const r = await spawnShip(sb, [...ANDROID_CI, '--uat', ...args], { env: { JENKINS_USER: '', JENKINS_TOKEN: '' } }).done;
      assert.equal(r.code, 2, `${args}: ${r.stderr}`);
      assert.match(r.stderr, re);
      assert.doesNotMatch(r.stdout, /Building/);
    }
    assertClean(sb);
  } finally {
    sb.cleanup();
  }
});

test('build on server: Android + iOS is ONE PLATFORM=both build, both files uploaded', async () => {
  const sb = makeSandbox({ ios: true });
  const fake = await fakeJenkinsFor(sb, { files: ['android/app/build/outputs/apk/release/app-release.apk', 'build/ios/export/PTENow.ipa'] });
  try {
    const r = await spawnShip(sb, ['--platform', 'android,ios', '--ci', '--uat', '--build-on', 'server', '--branch', 'dev', '--output-json', sb.resultPath], { env: fake.env }).done;
    assert.equal(r.code, 0, r.stderr);
    const posts = fake.seen.filter((x) => x.method === 'POST');
    assert.equal(posts.length, 1, 'one server build for both platforms');
    assert.equal(new URLSearchParams(posts[0].body).get('PLATFORM'), 'both');
    assert.equal(new URLSearchParams(posts[0].body).get('ABI_ARM64_V8A'), 'true');
    assert.deepEqual(sb.uploadCalls().map((c) => c.file), ['app-release.apk', 'PTENow.ipa']);
    assert.equal(sb.readResult().outcome, 'success');
    assertClean(sb);
  } finally {
    await fake.close();
    sb.cleanup();
  }
});

test('build on server: cancelling while queued removes the build from the Jenkins queue', async () => {
  const sb = makeSandbox();
  const fake = await fakeJenkinsFor(sb, { neverStarts: true });
  try {
    const run = spawnShip(sb, [...ANDROID_CI, '--uat', '--build-on', 'server', '--branch', 'dev', '--verbose'], { env: fake.env });
    await run.waitFor(/Waiting: /);
    run.child.kill('SIGTERM');
    const r = await run.done;
    assert.equal(r.code, 130, r.stderr);
    assert.ok(fake.seen.some((x) => x.method === 'POST' && x.url === '/queue/cancelItem?id=5'), 'queued build cancelled');
    assert.deepEqual(sb.uploadCalls(), []);
    assertClean(sb);
  } finally {
    await fake.close();
    sb.cleanup();
  }
});

test('build on server, CI: stage lines instead of the log; no terminal redraw codes', async () => {
  const sb = makeSandbox();
  const fake = await fakeJenkinsFor(sb);
  try {
    const r = await spawnShip(sb, [...ANDROID_CI, '--uat', '--build-on', 'server', '--branch', 'dev', '--output-json', sb.resultPath], { env: fake.env }).done;
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^ {2}✓ Checkout {2}4s$/m);
    assert.match(r.stdout, /^ {2}✓ Android \(APK\) {2}1m 05s$/m);
    assert.doesNotMatch(r.stdout, /Validate release|iOS \(ad-hoc IPA\)/, 'skipped stages are not listed');
    assert.doesNotMatch(r.stdout, /\[Pipeline\]/, 'the raw log is not shown without --verbose');
    assert.doesNotMatch(r.stdout, /\x1b\[/, 'CI output has no cursor codes');
    assertClean(sb);
  } finally {
    await fake.close();
    sb.cleanup();
  }
});
