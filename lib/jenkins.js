/**
 * Minimal Jenkins REST client for the office build server
 * (Jenkins 2.580.2 at http://192.168.10.19:8080; see docs/jenkins-build-server.md).
 *
 * Auth: username + API token over HTTP Basic. Requests signed with an API
 * token are exempt from Jenkins' CSRF crumb, so no crumb or session cookie
 * is needed. The token is never printed.
 *
 *   trigger      POST /job/<job>/buildWithParameters      -> 201, Location: /queue/item/<id>/
 *   queue        GET  /queue/item/<id>/api/json           -> executable.number once started
 *   build        GET  /job/<job>/<n>/api/json             -> building, result, artifacts
 *   live log     GET  /job/<job>/<n>/logText/progressiveText?start=<offset>
 *                     (X-Text-Size = next offset, X-More-Data = still running)
 *   artifact     GET  /job/<job>/<n>/artifact/<relativePath>
 *   stop         POST /job/<job>/<n>/stop
 */

const fs = require('node:fs');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { StepError } = require('./errors');
const { signalWithTimeout } = require('./providers/shareipa');

const DEFAULT_URL = 'http://192.168.10.19:8080';

const jobPath = (job) => `/job/${encodeURIComponent(job)}`;
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(cancelled());
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => (clearTimeout(t), reject(cancelled())), { once: true });
  });

function cancelled() {
  const err = new StepError('Operation cancelled.');
  err.cancelled = true;
  return err;
}

/** Settings from JENKINS_URL / JENKINS_USER / JENKINS_TOKEN. */
function settingsFromEnv(env = process.env) {
  /* Trimmed: a token pasted with its closing quote on the next line in
   * ~/.zshrc ends in a newline, which Jenkins rejects (HTTP 401). */
  return {
    url: (env.JENKINS_URL || DEFAULT_URL).trim().replace(/\/+$/, ''),
    user: (env.JENKINS_USER || '').trim(),
    token: (env.JENKINS_TOKEN || '').trim(),
  };
}

function createJenkins({ url = DEFAULT_URL, user, token, fetchImpl = globalThis.fetch, pollTimeoutMs = 60_000, outageMs = 5 * 60_000 } = {}) {
  const base = url.replace(/\/+$/, '');
  const auth = user && token ? `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` : null;

  async function request(path, { method = 'GET', body, signal, timeoutMs = 30_000, redirect = 'follow' } = {}) {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        body,
        redirect,
        headers: { ...(auth ? { authorization: auth } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
        signal: signalWithTimeout(signal, timeoutMs),
      });
    } catch (err) {
      if (signal && signal.aborted) throw cancelled();
      throw new StepError('Could not reach the Jenkins build server.', {
        code: 'BUILD_SERVER_UNREACHABLE',
        details: `${method} ${base}${path}: ${err && err.name === 'TimeoutError' ? `no answer within ${timeoutMs / 1000}s` : err.message}`,
        hint: `Is ${base} reachable from this network (office LAN / VPN)?`,
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw new StepError('Jenkins refused the request.', {
        code: 'BUILD_SERVER_AUTH',
        details: `${method} ${path} returned HTTP ${res.status}.`,
        hint: 'Check JENKINS_USER and JENKINS_TOKEN (Jenkins → your name → Security → API Token).',
      });
    }
    if (res.status === 404) {
      throw new StepError('Not found on the Jenkins server.', { code: 'BUILD_SERVER_NOT_FOUND', details: `${method} ${path} returned HTTP 404.` });
    }
    return res;
  }

  async function json(path, opts) {
    const res = await request(path, opts);
    if (!res.ok) throw new StepError('Jenkins request failed.', { code: 'BUILD_SERVER_ERROR', details: `GET ${path} returned HTTP ${res.status}.` });
    return res.json();
  }

  /**
   * Run one poll of a build that is in progress, retrying while the server
   * does not answer: a single slow reply (seen: >30 s for progressiveText
   * while Jenkins archived a 68 MB APK) must not end the run. Gives up after
   * outageMs without a single answer; auth and 404 errors are not retried.
   */
  async function survive(poll, { signal, pollMs }) {
    let failingSince = null;
    for (;;) {
      try {
        return await poll();
      } catch (err) {
        if (signal && signal.aborted) throw cancelled();
        const unreachable = err.code === 'BUILD_SERVER_UNREACHABLE' || !(err instanceof StepError);
        if (!unreachable) throw err;
        failingSince = failingSince || Date.now();
        if (Date.now() - failingSince >= outageMs) {
          throw err instanceof StepError ? err : new StepError('Could not reach the Jenkins build server.', { code: 'BUILD_SERVER_UNREACHABLE', details: err.message });
        }
        await sleep(pollMs, signal);
      }
    }
  }

  return {
    base,
    request,
    json,

    whoAmI: (opts) => json('/whoAmI/api/json', opts),

    jobs: async () => (await json('/api/json?tree=jobs[name,url,color,description]')).jobs || [],

    /** Parameter definitions and recent builds of a job. */
    async job(job, { builds = 8 } = {}) {
      const tree =
        'description,nextBuildNumber,inQueue,property[parameterDefinitions[name,type,description,defaultParameterValue[value],choices]],' +
        `builds[number,result,building,duration,estimatedDuration,timestamp,artifacts[relativePath],actions[parameters[name,value],causes[shortDescription]]]{0,${builds}}`;
      const j = await json(`${jobPath(job)}/api/json?tree=${tree}`);
      const params = (j.property || []).flatMap((p) => p.parameterDefinitions || []);
      return { ...j, params };
    },

    /** Start a build; resolves the queue item id. Values: strings or booleans. */
    async trigger(job, params = {}, { signal } = {}) {
      const body = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
      const res = await request(`${jobPath(job)}/buildWithParameters`, { method: 'POST', body, signal, redirect: 'manual' });
      const location = res.headers.get('location') || '';
      const m = /\/queue\/item\/(\d+)/.exec(location);
      if (res.status !== 201 || !m) {
        throw new StepError('Jenkins did not queue the build.', {
          code: 'BUILD_SERVER_ERROR',
          details: `POST buildWithParameters returned HTTP ${res.status}${location ? ` (Location: ${location})` : ''}.`,
        });
      }
      return Number(m[1]);
    },

    /**
     * Wait until a queue item starts; resolves the build number.
     * onWaiting(why) reports Jenkins' reason while it waits (e.g. another build running).
     */
    async waitForStart(queueId, { onWaiting = () => {}, signal, pollMs = 2000 } = {}) {
      let lastKey = null;
      for (;;) {
        const item = await survive(() => json(`/queue/item/${queueId}/api/json`, { signal, timeoutMs: pollTimeoutMs }), { signal, pollMs });
        if (item.cancelled) throw new StepError('The build was cancelled in the Jenkins queue.', { code: 'BUILD_SERVER_CANCELLED' });
        if (item.executable && item.executable.number) return item.executable.number;
        /* Reasons count down ("Expires in 4.9 sec", "ETA: 6 min 21 sec") on
         * every poll: report each reason once, ignoring its numbers. */
        const why = item.why && item.why.replace(/\s*Expires in .*$/, '');
        const key = why && why.replace(/\d+(\.\d+)?/g, '#');
        if (why && key !== lastKey) {
          lastKey = key;
          onWaiting(why);
        }
        await sleep(pollMs, signal);
      }
    },

    /** Remove a build that has not started yet from the queue (best effort). */
    async cancelQueued(queueId) {
      await request(`/queue/cancelItem?id=${queueId}`, { method: 'POST', redirect: 'manual' });
    },

    build: (job, n) => json(`${jobPath(job)}/${n}/api/json?tree=number,result,building,duration,estimatedDuration,timestamp,url,artifacts[fileName,relativePath]`),

    /** Stages of a build from the Pipeline Graph (state, startTimeMillis, totalDurationMillis). */
    async stages(job, n, opts) {
      const j = await json(`${jobPath(job)}/${n}/stages/tree`, opts);
      return (j.data && j.data.stages) || [];
    },

    /**
     * Stage durations of the last successful builds of `platform` (the server
     * build's PLATFORM parameter), for ETAs. Best effort: [] when unavailable.
     */
    async stageHistory(job, platform, { count = 3, scan = 15 } = {}) {
      try {
        const j = await this.job(job, { builds: scan });
        const matching = j.builds
          .filter((b) => b.result === 'SUCCESS' && !b.building)
          .filter((b) => (b.actions || []).some((a) => (a.parameters || []).some((p) => p.name === 'PLATFORM' && p.value === platform)))
          .slice(0, count);
        return await Promise.all(matching.map((b) => this.stages(job, b.number).catch(() => [])));
      } catch (err) {
        return [];
      }
    },

    /**
     * Follow the console log until the build ends; onText(chunk) gets new
     * text as it arrives. Resolves the final build record.
     */
    async follow(job, n, { onText = () => {}, signal, pollMs = 2000 } = {}) {
      let start = 0;
      for (;;) {
        const { text, next, more } = await survive(async () => {
          const res = await request(`${jobPath(job)}/${n}/logText/progressiveText?start=${start}`, { signal, timeoutMs: pollTimeoutMs });
          return { text: await res.text(), next: Number(res.headers.get('x-text-size')), more: Boolean(res.headers.get('x-more-data')) };
        }, { signal, pollMs });
        if (text) onText(text);
        start = next || start;
        if (!more) break;
        await sleep(pollMs, signal);
      }
      /* the log can end a moment before the result is recorded */
      for (;;) {
        const b = await survive(() => this.build(job, n), { signal, pollMs });
        if (!b.building && b.result) return b;
        await sleep(1000, signal);
      }
    },

    /** Download one artifact to `dest`; onProgress({ bytes, total }). */
    async download(job, n, relativePath, dest, { onProgress = () => {}, signal } = {}) {
      const res = await request(`${jobPath(job)}/${n}/artifact/${relativePath.split('/').map(encodeURIComponent).join('/')}`, { signal, timeoutMs: 30 * 60_000 });
      if (!res.ok || !res.body) throw new StepError('Could not download the build from Jenkins.', { code: 'BUILD_SERVER_ERROR', details: `${relativePath}: HTTP ${res.status}` });
      const total = Number(res.headers.get('content-length')) || null;
      let bytes = 0;
      const source = Readable.fromWeb(res.body);
      source.on('data', (chunk) => onProgress({ bytes: (bytes += chunk.length), total }));
      await pipeline(source, fs.createWriteStream(dest));
      return { bytes, total };
    },

    async stop(job, n) {
      await request(`${jobPath(job)}/${n}/stop`, { method: 'POST', redirect: 'manual' });
    },
  };
}

module.exports = { DEFAULT_URL, createJenkins, settingsFromEnv };
