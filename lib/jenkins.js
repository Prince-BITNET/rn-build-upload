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

function createJenkins({ url = DEFAULT_URL, user, token, fetchImpl = globalThis.fetch } = {}) {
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
      let lastWhy = null;
      for (;;) {
        const item = await json(`/queue/item/${queueId}/api/json`, { signal });
        if (item.cancelled) throw new StepError('The build was cancelled in the Jenkins queue.', { code: 'BUILD_SERVER_CANCELLED' });
        if (item.executable && item.executable.number) return item.executable.number;
        /* "In the quiet period. Expires in 4.9 sec" changes every poll: report the reason once */
        const why = item.why && item.why.replace(/\s*Expires in .*$/, '');
        if (why && why !== lastWhy) onWaiting((lastWhy = why));
        await sleep(pollMs, signal);
      }
    },

    build: (job, n) => json(`${jobPath(job)}/${n}/api/json?tree=number,result,building,duration,estimatedDuration,timestamp,url,artifacts[fileName,relativePath]`),

    /**
     * Follow the console log until the build ends; onText(chunk) gets new
     * text as it arrives. Resolves the final build record.
     */
    async follow(job, n, { onText = () => {}, signal, pollMs = 2000 } = {}) {
      let start = 0;
      for (;;) {
        const res = await request(`${jobPath(job)}/${n}/logText/progressiveText?start=${start}`, { signal });
        const text = await res.text();
        if (text) onText(text);
        start = Number(res.headers.get('x-text-size')) || start;
        if (!res.headers.get('x-more-data')) break;
        await sleep(pollMs, signal);
      }
      /* the log can end a moment before the result is recorded */
      for (;;) {
        const b = await this.build(job, n);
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
