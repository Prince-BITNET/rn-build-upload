/**
 * Jenkins client (lib/jenkins.js) against a fake Jenkins on 127.0.0.1:
 * trigger -> queue -> build -> live log -> artifact. No real server is used.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { createJenkins, settingsFromEnv } = require('../lib/jenkins');

const APK = Buffer.from('PK\x03\x04fake-apk-bytes');

async function fakeJenkins() {
  const seen = [];
  let polls = 0;
  let logReads = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = decodeURIComponent(req.url);
      seen.push({ method: req.method, url, auth: req.headers.authorization, body, crumb: req.headers['jenkins-crumb'] });
      if (req.headers.authorization !== `Basic ${Buffer.from('dev:tok').toString('base64')}`) return res.writeHead(401).end();
      if (req.method === 'POST' && url === '/job/Alfa PTE App/buildWithParameters') {
        return res.writeHead(201, { location: 'http://fake/queue/item/77/' }).end();
      }
      if (url === '/queue/item/77/api/json') {
        polls++;
        const item = polls < 2 ? { why: 'Waiting for next available executor' } : { executable: { number: 62 } };
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(item));
      }
      if (url.startsWith('/job/Alfa PTE App/62/logText/progressiveText')) {
        logReads++;
        const more = logReads < 2;
        const headers = { 'x-text-size': String(logReads * 10) };
        if (more) headers['x-more-data'] = 'true';
        return res.writeHead(200, headers).end(more ? 'building…\n' : 'Finished: SUCCESS\n');
      }
      if (url.startsWith('/job/Alfa PTE App/62/api/json')) {
        return res.writeHead(200).end(JSON.stringify({ number: 62, building: false, result: 'SUCCESS', duration: 150000, artifacts: [{ fileName: 'app-release.apk', relativePath: 'android/app/build/outputs/apk/release/app-release.apk' }] }));
      }
      if (url === '/job/Alfa PTE App/62/artifact/android/app/build/outputs/apk/release/app-release.apk') {
        return res.writeHead(200, { 'content-length': APK.length }).end(APK);
      }
      if (req.method === 'POST' && url === '/job/Alfa PTE App/62/stop') return res.writeHead(302, { location: '/' }).end();
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

test('trigger -> queue -> start -> follow log -> download, with API-token auth and no crumb', async () => {
  const fake = await fakeJenkins();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-jenkins-test-'));
  try {
    const jenkins = createJenkins({ url: fake.url, user: 'dev', token: 'tok' });
    const queueId = await jenkins.trigger('Alfa PTE App', { ENVIRONMENT: 'staging', ABI_ALL: false, ABI_ARM64_V8A: true });
    assert.equal(queueId, 77);
    const post = fake.seen.find((r) => r.method === 'POST');
    assert.equal(post.body, 'ENVIRONMENT=staging&ABI_ALL=false&ABI_ARM64_V8A=true');
    assert.equal(post.crumb, undefined, 'API-token requests need no CSRF crumb');

    const waits = [];
    assert.equal(await jenkins.waitForStart(queueId, { pollMs: 5, onWaiting: (w) => waits.push(w) }), 62);
    assert.deepEqual(waits, ['Waiting for next available executor']);

    let log = '';
    const b = await jenkins.follow('Alfa PTE App', 62, { pollMs: 5, onText: (t) => (log += t) });
    assert.equal(log, 'building…\nFinished: SUCCESS\n');
    assert.equal(b.result, 'SUCCESS');
    assert.ok(fake.seen.some((r) => r.url.endsWith('progressiveText?start=10')), 'continues from X-Text-Size');

    const dest = path.join(dir, 'app-release.apk');
    const progress = [];
    await jenkins.download('Alfa PTE App', 62, b.artifacts[0].relativePath, dest, { onProgress: (p) => progress.push(p) });
    assert.deepEqual(fs.readFileSync(dest), APK);
    assert.equal(progress.at(-1).bytes, APK.length);
    await jenkins.stop('Alfa PTE App', 62);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await fake.close();
  }
});

test('auth, missing job and unreachable server give clear errors without the token', async () => {
  const fake = await fakeJenkins();
  try {
    await assert.rejects(createJenkins({ url: fake.url, user: 'dev', token: 'WRONG' }).whoAmI(), (err) => {
      assert.equal(err.code, 'BUILD_SERVER_AUTH');
      assert.ok(!JSON.stringify({ m: err.message, d: err.details, h: err.hint }).includes('WRONG'));
      return true;
    });
    await assert.rejects(createJenkins({ url: fake.url, user: 'dev', token: 'tok' }).job('Nope'), (err) => err.code === 'BUILD_SERVER_NOT_FOUND');
  } finally {
    await fake.close();
  }
  await assert.rejects(createJenkins({ url: 'http://127.0.0.1:9', user: 'u', token: 't' }).whoAmI(), (err) => err.code === 'BUILD_SERVER_UNREACHABLE');
});

test('settingsFromEnv trims a token pasted with a trailing newline', () => {
  assert.deepEqual(settingsFromEnv({ JENKINS_USER: 'dev ', JENKINS_TOKEN: '11abc\n', JENKINS_URL: 'http://h:8080/ ' }), { url: 'http://h:8080', user: 'dev', token: '11abc' });
  assert.equal(settingsFromEnv({}).url, 'http://192.168.10.19:8080');
});
