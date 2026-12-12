#!/usr/bin/env node
/**
 * Drive the office Jenkins build server from the terminal — the same steps
 * as clicking through its web UI (see docs/jenkins-build-server.md).
 *
 * Setup (once): Jenkins → your name (top right) → Security → API Token →
 * Add new token, then in ~/.zshrc:
 *   export JENKINS_USER='your-jenkins-username'
 *   export JENKINS_TOKEN='the-token'
 *   export JENKINS_URL='http://192.168.10.19:8080'   # optional, this is the default
 *
 * Read-only:
 *   node scripts/jenkins.js whoami
 *   node scripts/jenkins.js jobs
 *   node scripts/jenkins.js params  "Alfa PTE App"
 *   node scripts/jenkins.js builds  "Alfa PTE App"
 *   node scripts/jenkins.js log     "Alfa PTE App" 59 [--follow]
 *   node scripts/jenkins.js download "Alfa PTE App" 59 [out-dir]
 *
 * Starts a real build on the server (queued behind any running build):
 *   node scripts/jenkins.js build "Alfa PTE App" ENVIRONMENT=staging PLATFORM=android \
 *        BRANCH=dev ABI_ALL=false ABI_ARM64_V8A=true [--follow] [--download out-dir]
 *   Ctrl+C while following asks Jenkins to stop that build.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createJenkins, settingsFromEnv } = require('../lib/jenkins');

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const value = args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true;
  args.splice(i, value === true ? 1 : 2);
  return value;
};
const follow = flag('--follow');
const downloadTo = flag('--download');
const [command, job, ...rest] = args;

const settings = settingsFromEnv();
const jenkins = createJenkins(settings);
const time = (ms) => `${Math.floor(ms / 60000)}m ${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}s`;

async function downloadAll(n, dir) {
  const b = await jenkins.build(job, n);
  fs.mkdirSync(dir, { recursive: true });
  for (const a of b.artifacts || []) {
    const dest = path.join(dir, a.fileName);
    let shown = -10;
    await jenkins.download(job, n, a.relativePath, dest, {
      onProgress: ({ bytes, total }) => {
        const pct = total ? Math.floor((bytes / total) * 100) : null;
        if (pct !== null && pct >= shown + 10) process.stdout.write(`\r  ${a.fileName} ${(shown = pct)}%`);
      },
    });
    console.log(`\r  ${a.fileName} -> ${dest} (${(fs.statSync(dest).size / 1048576).toFixed(1)} MB)`);
  }
}

async function main() {
  if (!settings.user || !settings.token) {
    console.error('Set JENKINS_USER and JENKINS_TOKEN first (see the top of this file).');
    process.exit(2);
  }
  switch (command) {
    case 'whoami': {
      const me = await jenkins.whoAmI();
      console.log(`${me.name} @ ${jenkins.base} (authenticated: ${me.authenticated})`);
      break;
    }
    case 'jobs':
      for (const j of await jenkins.jobs()) console.log(`${j.name}  [${j.color}]  ${(j.description || '').split('\n')[0]}`);
      break;
    case 'params': {
      const j = await jenkins.job(job);
      for (const p of j.params) {
        const def = p.defaultParameterValue ? p.defaultParameterValue.value : '';
        console.log(`${p.name}=${def}${p.choices ? `  (${p.choices.join(' | ')})` : ''}\n    ${(p.description || '').trim()}`);
      }
      break;
    }
    case 'builds': {
      const j = await jenkins.job(job);
      for (const b of j.builds) {
        const params = Object.fromEntries((b.actions || []).flatMap((a) => (a.parameters || []).map((p) => [p.name, p.value])));
        const who = (b.actions || []).flatMap((a) => (a.causes || []).map((c) => c.shortDescription))[0] || '';
        console.log(`#${b.number} ${b.building ? 'RUNNING' : b.result} ${time(b.duration)}  ${params.PLATFORM || ''} ${params.ENVIRONMENT || ''} ${params.BRANCH || ''}  ${who}`);
      }
      break;
    }
    case 'log':
      if (follow) await jenkins.follow(job, Number(rest[0]), { onText: (t) => process.stdout.write(t) });
      else process.stdout.write(await (await jenkins.request(`/job/${encodeURIComponent(job)}/${Number(rest[0])}/consoleText`)).text());
      break;
    case 'download':
      await downloadAll(Number(rest[0]), rest[1] || '.');
      break;
    case 'build': {
      const params = Object.fromEntries(rest.map((kv) => kv.split(/=(.*)/s).slice(0, 2)));
      console.log(`Queueing "${job}" with ${JSON.stringify(params)}`);
      const queueId = await jenkins.trigger(job, params);
      const n = await jenkins.waitForStart(queueId, { onWaiting: (why) => console.log(`  waiting: ${why}`) });
      console.log(`Started #${n}: ${jenkins.base}/job/${encodeURIComponent(job)}/${n}/`);
      if (!follow && !downloadTo) break;
      process.once('SIGINT', () => {
        console.log(`\nStopping #${n} on Jenkins…`);
        jenkins.stop(job, n).finally(() => process.exit(130));
      });
      const b = await jenkins.follow(job, n, { onText: (t) => follow && process.stdout.write(t) });
      console.log(`\n#${n} ${b.result} in ${time(b.duration)}`);
      if (b.result !== 'SUCCESS') process.exit(1);
      if (downloadTo) await downloadAll(n, downloadTo === true ? '.' : downloadTo);
      break;
    }
    default:
      console.error('Commands: whoami | jobs | params <job> | builds <job> | log <job> <n> [--follow] | download <job> <n> [dir] | build <job> KEY=VALUE… [--follow] [--download dir]');
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(err.message);
  if (err.details) console.error(err.details);
  if (err.hint) console.error(err.hint);
  process.exit(err.cancelled ? 130 : 1);
});
