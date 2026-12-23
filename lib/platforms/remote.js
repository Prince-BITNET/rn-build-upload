/**
 * "Build on: Build server" — runs a platform's build on the office Jenkins
 * server (lib/jenkins.js, docs/jenkins-build-server.md) and downloads the
 * artifact instead of reading it from this checkout. Version info, upload and
 * the share message stay with the local platform adapter it wraps.
 *
 * The server checks out the branch from GitLab and sets isUAT itself, so
 * APPConfig.js on this Mac is not patched for a server build.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ABIS, StepError, p, runCommand, throwIfCancelled, isCancelRequested, cancellationSignal, assertZipMagic, EXIT_CANCELLED } = require('../build-upload');
const { verifyApkSignature } = require('../apk-signature');
const { createJenkins, settingsFromEnv } = require('../jenkins');
const { stageEstimates, stageRows, totalEstimate, overallProgress, createPipelineView } = require('../pipeline-view');
const { makeTempDir, removeTempPath } = require('../lifecycle');

/* shortcut: job names are AlfaPTE/PTE Now conventions (white label builds
 * from *-wl branches); set JENKINS_JOB for any other project. */
const jobForBranch = (branch, env = process.env) => env.JENKINS_JOB || (/-wl$/i.test(branch) ? 'PTE Now WL App' : 'Alfa PTE App');

/** Jenkins parameters for a testing build; platform is android, ios or both. */
function jobParams({ platform, isUAT, branch, abi }) {
  const universal = abi === 'universal';
  const android = platform !== 'ios';
  return {
    ENVIRONMENT: isUAT ? 'staging' : 'production',
    PLATFORM: platform,
    BUILD_PURPOSE: 'testing',
    PACKAGE_TYPE: 'apk',
    BRANCH: branch,
    ABI_ALL: universal || !android,
    ABI_ARMEABI_V7A: false,
    ABI_ARM64_V8A: android && !universal && ABIS[abi] === 'arm64-v8a',
    ABI_X86: false,
    ABI_X86_64: false,
  };
}

function currentBranch(root) {
  const res = spawnSync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
  const branch = (res.stdout || '').trim();
  return res.status === 0 && branch && branch !== 'HEAD' ? branch : '';
}

/** Refuse a branch GitLab does not have (git exit 2 = no such ref); other git errors are not fatal. */
function assertBranchPushed(root, branch) {
  const res = spawnSync('git', ['-C', root, 'ls-remote', '--exit-code', '--heads', 'origin', branch], { encoding: 'utf8', timeout: 20_000 });
  if (res.status === 2) {
    throw new StepError(`Branch "${branch}" is not on GitLab.`, {
      usage: true,
      details: 'The build server builds what is pushed to origin, not the code on this Mac.',
      hint: `Push it first (git push -u origin ${branch}) or pick another branch.`,
    });
  }
}

/**
 * Where to build: { buildOn: 'local' } or { buildOn: 'server', jenkins, branch, job }.
 * --build-on wins. Asked (This Mac preselected) only when the platform list
 * was asked and the server answers with the JENKINS_* login; the branch is
 * asked for every server build unless --branch is given (prefilled with the
 * current branch; CI uses the current branch).
 */
async function resolveBuildOn({ profile, parsed, asked, env = process.env }) {
  const settings = settingsFromEnv(env);
  const hasLogin = Boolean(settings.user && settings.token);
  let buildOn = parsed.buildOn;
  const jenkins = hasLogin ? createJenkins(settings) : null;

  if (!buildOn) {
    if (!asked || !hasLogin) return { buildOn: 'local' };
    const live = await jenkins.whoAmI({ timeoutMs: 3000 }).then((me) => me.authenticated, () => false);
    if (!live) return { buildOn: 'local' };
    buildOn = await p.select({
      message: 'Build on',
      options: [
        { value: 'local', label: 'This Mac', hint: 'build in this checkout' },
        { value: 'server', label: 'Build server', hint: `${settings.url.replace(/^https?:\/\//, '')} · builds a GitLab branch` },
      ],
      initialValue: 'local',
    });
    if (p.isCancel(buildOn)) {
      p.cancel('Operation cancelled.');
      process.exit(EXIT_CANCELLED);
    }
  }
  if (buildOn === 'local') return { buildOn };
  if (!hasLogin) {
    throw new StepError('Build server login is not set.', {
      usage: true,
      details: 'Set JENKINS_USER and JENKINS_TOKEN (Jenkins → your name → Security → API Token).',
    });
  }

  let branch = parsed.branch || '';
  if (!branch && !parsed.ci && process.stdin.isTTY) {
    branch = await p.text({
      message: 'Branch to build on the server',
      initialValue: currentBranch(profile.root),
      validate: (v) => (v && v.trim() ? undefined : 'Enter a branch name.'),
    });
    if (p.isCancel(branch)) {
      p.cancel('Operation cancelled.');
      process.exit(EXIT_CANCELLED);
    }
  }
  branch = (branch || currentBranch(profile.root)).trim();
  if (!branch) throw new StepError('No branch to build.', { usage: true, details: 'Pass --branch <name>.' });
  assertBranchPushed(profile.root, branch);
  return { buildOn, jenkins, branch, job: jobForBranch(branch, env) };
}

/** Wrap a local platform adapter so build() and produceArtifact() run on Jenkins. */
/**
 * Wrap a local platform adapter so build() and produceArtifact() run on
 * Jenkins. Adapters created with the same `shared` object ({ platforms })
 * share ONE server build: Android + iOS becomes a single PLATFORM=both build
 * (one checkout and install; the server has one build slot anyway), which
 * the first adapter starts and follows and the second simply awaits.
 */
function createRemoteAdapter(local, { jenkins, job, branch, abi = 'arm64-v8a', shared = { platforms: [local.key] }, ci = false, verifySignature = verifyApkSignature }) {
  const ext = local.key === 'android' ? '.apk' : '.ipa';
  const platform = shared.platforms.length > 1 ? 'both' : local.key;
  const label = shared.platforms.length > 1 ? 'Android + iOS' : local.label;
  let env = null;
  let built = null;

  /**
   * Run the server build. Without --verbose the stage list is shown instead
   * of the console log: the log is still followed (it is what says the build
   * ended), and the stages are refreshed every 2 s while it runs.
   */
  async function runServerBuild(ui) {
    const signal = cancellationSignal();
    const params = jobParams({ platform, isUAT: env.isUAT, branch, abi });
    const buildUrl = (n) => `${jenkins.base}/job/${encodeURIComponent(job)}/${n}/`;
    const say = (line) => (ui.verbose ? console.log(line) : ui.write(`${ui.prefix}${line}\n`));
    let queueId = null;
    let n = null;
    try {
      queueId = await jenkins.trigger(job, params, { signal });
      say(`Queued on the build server: ${job} · ${branch} · ${platform}`);
      n = await jenkins.waitForStart(queueId, { signal, onWaiting: (why) => say(`Waiting: ${why}`) });
      say(`Building on the server: ${buildUrl(n)}`);
      const b = ui.verbose
        ? await jenkins.follow(job, n, { signal, onText: (t) => process.stdout.write(t) })
        : await followWithStages(n, signal, ui);
      if (b.result !== 'SUCCESS') {
        throw new StepError(`${label} build failed on the server.`, {
          code: 'BUILD_FAILED',
          details: `Jenkins ${job} #${n} ended ${b.result}.\nLog: ${buildUrl(n)}console`,
        });
      }
      return { n, build: b };
    } catch (err) {
      if (n === null && queueId !== null) {
        /* never started: take it out of the queue so it doesn't run unattended */
        await jenkins.cancelQueued(queueId).catch(() => {});
      } else if (err.cancelled && n !== null) {
        /* Ctrl+C / SIGTERM: stop the server build too (best effort) */
        await jenkins.stop(job, n).catch(() => {});
      } else if (n !== null && err.code === 'BUILD_SERVER_UNREACHABLE') {
        err.hint = `The build keeps running on the server: ${buildUrl(n)} (download it there, or run ship again).`;
      }
      throw err;
    }
  }

  /** Follow the build to its end, drawing the stage view meanwhile; resolves the build record. */
  async function followWithStages(n, signal, ui) {
    const estimates = stageEstimates(await jenkins.stageHistory(job, platform));
    const view = createPipelineView({ write: ui.write, tty: !ui.ci && Boolean(process.stdout.isTTY), prefix: ui.prefix });
    let finished = false;
    const following = jenkins.follow(job, n, { signal, onText: () => {} }).finally(() => (finished = true));
    following.catch(() => {}); /* awaited below; this only stops an early rejection being unhandled */
    const title = `${jenkins.base.replace(/^https?:\/\//, '')} · ${job} #${n} · ${platform}`;
    while (!finished) {
      try {
        const [stages, build] = await Promise.all([jenkins.stages(job, n, { signal }), jenkins.build(job, n)]);
        const now = Date.now();
        view.update({
          title,
          rows: stageRows(stages, { now, estimates }),
          overall: overallProgress({ elapsedMs: now - (build.timestamp || now), estimatedMs: totalEstimate(stages, estimates) || build.estimatedDuration }),
        });
      } catch (err) {
        if (err.cancelled) throw err;
        /* a slow answer here is not fatal: the log follower decides when the build ends */
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    const b = await following;
    if (b.result) {
      const stages = await jenkins.stages(job, n).catch(() => []);
      view.update({ title, rows: stageRows(stages, { now: Date.now(), estimates }), overall: overallProgress({ elapsedMs: b.duration, estimatedMs: b.estimatedDuration, done: true, ok: b.result === 'SUCCESS' }) });
    }
    return b;
  }

  async function build({ verbose, onOutput = () => {} }) {
    /* Server builds print their own view (stages or, with --verbose, the log)
     * straight to stdout, so no caller-side log box is needed. */
    const ui = { verbose, ci, prefix: ci ? '' : '│  ', write: (t) => process.stdout.write(t) };
    if (shared.run) {
      /* the interactive view already said so; CI has no other record of the reuse */
      if (ci) ui.write(`Using the ${label} build already done on the server\n`);
    } else {
      shared.run = runServerBuild(ui);
    }
    built = await shared.run;
  }

  async function produceArtifact() {
    const artifact = (built.build.artifacts || []).find((a) => a.fileName.toLowerCase().endsWith(ext));
    if (!artifact) {
      throw new StepError(`The server build produced no ${local.artifactWord}.`, {
        code: 'ARTIFACT_NOT_FOUND',
        details: `Jenkins ${job} #${built.n} archived: ${(built.build.artifacts || []).map((a) => a.fileName).join(', ') || 'nothing'}.`,
      });
    }
    const dir = makeTempDir('remote');
    try {
      const dest = path.join(dir, artifact.fileName);
      await jenkins.download(job, built.n, artifact.relativePath, dest, { signal: cancellationSignal() });
      throwIfCancelled();
      assertZipMagic(dest, local.artifactWord);
      const signature =
        local.key === 'android'
          ? await verifySignature(dest, { run: runCommand, androidDir: local.profile.android.dir, isCancelled: isCancelRequested })
          : undefined;
      return {
        file: { name: artifact.fileName, fullPath: dest, size: fs.statSync(dest).size },
        fallback: false,
        signature,
        /* the build stays on Jenkins; failures point there */
        source: `${jenkins.base}/job/${encodeURIComponent(job)}/${built.n}/`,
        sourceKept: true,
        cleanup: () => removeTempPath(dir),
      };
    } catch (err) {
      removeTempPath(dir);
      throw err;
    }
  }

  return {
    ...local,
    remote: { job, branch },
    buildLogTitle: `Building ${label} on the build server`,
    verboseBuildStart: `Building ${label} on the build server (full Jenkins log below)`,
    setEnvironment: (e) => (env = e),
    build,
    produceArtifact,
  };
}

module.exports = { createRemoteAdapter, resolveBuildOn, jobParams, jobForBranch };
