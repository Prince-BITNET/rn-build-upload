# Office build server (Jenkins) — map

Learned on 2026-12-12 from the live server, read-only: its JSON API, the web
UI walked in a browser with the network log on, and the console logs of past
builds. No build was started while mapping. Facts are a snapshot; the
server's own `/api/json` is the source of truth.

## The server

| | |
| --- | --- |
| URL | `http://192.168.10.19:8080` (office LAN) |
| Software | Jenkins 2.580.2 (Jetty) |
| Machine | a Mac mini ("Jenkins Mac mini"), user `mac7`, one executor |
| Login | required for everything (anonymous gets HTTP 403) |
| Code source | GitLab `git@gitlab.com:bitnettech/alfa-pte-react-native-app.git`, read-only deploy key |
| Plugins | Pipeline, Git, Rebuild, Restart from Stage. No stage-view API (`wfapi` is 404) |
| Permissions of a developer account | build, read builds, logs and artifacts; **not** the job configuration (`config.xml` is 403) |

One executor: only one build runs at a time across **both** jobs; the rest
wait in the queue ("Waiting for next available executor").

## Jobs

| Job | Builds | Default branch | Artifacts |
| --- | --- | --- | --- |
| `Alfa PTE App` | Alfa PTE (`com.bitnet.alfapte`) | `dev` | `android/app/build/outputs/apk/release/app-release.apk`, `…/bundle/release/app-release.aab`, `build/ios/export/alfapte.ipa` |
| `PTE Now WL App` | PTE Now white label (`com.bn.ptenow` / `com.ptenow.bn`) | `dev-wl` (`main-wl`, any `*-wl`) | `…/app-release.apk`, `…/app-release.aab`, `build/ios/export/PTENow.ipa` |

Both jobs take the same parameters:

| Parameter | Type | Default | Values / meaning |
| --- | --- | --- | --- |
| `ENVIRONMENT` | choice | `staging` | `staging` = UAT (`isUAT=true`), `production` = `isUAT=false` |
| `PLATFORM` | choice | `android` | `android`, `ios`, `both` |
| `BUILD_PURPOSE` | choice | `testing` | `testing`; `release` = store build (production, `main`/`main-wl`, Android AAB) |
| `PACKAGE_TYPE` | choice | `apk` | `apk` (installable); `aab` (Play Store, production only) |
| `BRANCH` | text | `dev` / `dev-wl` | any branch pushed to GitLab |
| `ABI_ALL` | checkbox | `true` | Android: all four ABIs (overrides the boxes below) |
| `ABI_ARMEABI_V7A`, `ABI_ARM64_V8A`, `ABI_X86`, `ABI_X86_64` | checkbox | `false` | Android: individual ABIs |

### How `ship`'s choices map to the job

| `ship` | Jenkins parameters |
| --- | --- |
| AlfaPTE checkout | job `Alfa PTE App` |
| PTE Now checkout (`*-wl` branch) | job `PTE Now WL App` |
| `--uat` / `--prod` | `ENVIRONMENT=staging` / `production` |
| `--platform android` / `ios` / `android,ios` | `PLATFORM=android` / `ios` / `both` |
| `--abi arm64-v8a` (default) | `ABI_ALL=false`, `ABI_ARM64_V8A=true` |
| `--abi universal` | `ABI_ALL=true` |
| (testing builds) | `BUILD_PURPOSE=testing`, `PACKAGE_TYPE=apk` |
| branch | `BRANCH=<branch>` — the server builds what is **pushed to GitLab**, not local changes |

## What a build does (pipeline stages, from the console logs)

1. **Validate release** — only for `BUILD_PURPOSE=release`.
2. **Validate selection** — checks the parameter combination.
3. **Checkout** — `git fetch` from GitLab, `git checkout -f <commit of origin/BRANCH>`.
4. **Set environment (isUAT)** — `sed` sets `const isUAT = true|false` in `src/Helper/APPConfig.js`, then verifies it with `grep`.
5. **Install deps** — `corepack pnpm install --frozen-lockfile` (when `pnpm-lock.yaml` exists).
6. **Android (APK)** — `ccache -z`, then `./gradlew assembleRelease --no-daemon --init-script …/no-sentry-upload.init.gradle -PreactNativeArchitectures=<abis>` (`bundleRelease` for AAB).
7. **iOS (ad-hoc IPA)** — `pod install`, `xcodebuild archive` (scheme `alfapte`, Release, generic iOS), `xcodebuild -exportArchive` with an ad-hoc `ExportOptions` plist.
8. **Archive artifacts** — the APK/AAB/IPA paths in the table above.

Observed durations: Android arm64 1.8–3.4 min, Android all ABIs 3–7 min,
Android + iOS 7–18 min, AAB release 2.5–15 min (cache-dependent). Jenkins'
own estimate for the next Alfa PTE build: about 8 min.

Failures seen: dependency patches failing to apply on `main` (#60), Yarn used
on a pnpm project (#57, since fixed), a failing Android build (#56). A failed
stage skips the later ones; the build ends `FAILURE` with no artifacts.

## Every UI click → API call

| In the web UI | API call (what a script does) |
| --- | --- |
| Sign in | not needed: send `Authorization: Basic <user:API-token>` on every request |
| Dashboard / job list | `GET /api/json?tree=jobs[name,color,description]` |
| Job page → build history | `GET /job/<job>/api/json?tree=builds[number,result,building,duration,…]` |
| **Build with Parameters** (form) | form posts to `/job/<job>/build?delay=0sec` as `name`/`value` pairs + `Jenkins-Crumb`; a script uses `POST /job/<job>/buildWithParameters` with `KEY=value` form data instead → `201`, `Location: /queue/item/<id>/` |
| Build queue box ("pending") | `GET /queue/item/<id>/api/json` → `why` while waiting, `executable.number` once started, `cancelled` if removed |
| Build page (#n) | `GET /job/<job>/<n>/api/json` → `building`, `result`, `duration`, `artifacts[relativePath]` |
| Console Output (live) | `GET /job/<job>/<n>/logText/progressiveText?start=<offset>`; `X-Text-Size` = next offset, `X-More-Data: true` while running |
| Console Output (full) | `GET /job/<job>/<n>/consoleText` |
| Parameters page | `actions[parameters]` in the build JSON |
| Build Artifacts → file | `GET /job/<job>/<n>/artifact/<relativePath>` (APK ≈ 68 MiB, `application/vnd.android.package-archive`) |
| Stop (✕) | `POST /job/<job>/<n>/stop` |
| Cancel a queued build | `POST /queue/cancelItem?id=<id>` |
| Rebuild / Restart from Stage | not used by scripts |

Checked live on 2026-12-12: everything read-only above, plus one real test
build with `scripts/jenkins.js` (Alfa PTE App #62: staging, Android,
arm64-v8a, `dev`): `buildWithParameters` → queue (a 5 s "quiet period"
first) → start → live log → `SUCCESS` in 2 min 9 s → APK downloaded (68.3 MB,
arm64-v8a only, `apksigner` verifies). **Not yet exercised on the real
server:** `stop` and `cancelItem` (Jenkins' documented API, tested against a
fake server only).

The page itself also polls `/widget/BuildQueueWidget/ajax`,
`/widget/ExecutorsWidget/ajax` and `/job/<job>/buildHistory/ajax`; a script
does not need them.

**CSRF:** browser form posts need the `Jenkins-Crumb`. Requests signed with an
**API token** are exempt (Jenkins docs, "CSRF Protection → Working with
Scripted Clients"), so scripts send no crumb and keep no session cookie.

## Setting up a script login (API token)

1. Open the server, click your name (top right) → **Security** → **API Token** → **Add new token**, name it e.g. `ship on <your Mac>`, copy it (shown once).
2. In `~/.zshrc` (single quotes):
   ```bash
   export JENKINS_USER='your-jenkins-username'
   export JENKINS_TOKEN='the-token'
   ```
3. Check it: `node scripts/jenkins.js whoami`

The token can be revoked on the same page at any time. It is never printed by
the script or by `ship`.

## The script (`scripts/jenkins.js`)

Read-only:

```bash
node scripts/jenkins.js whoami
node scripts/jenkins.js jobs
node scripts/jenkins.js params   "Alfa PTE App"
node scripts/jenkins.js builds   "Alfa PTE App"
node scripts/jenkins.js log      "Alfa PTE App" 59 --follow
node scripts/jenkins.js download "Alfa PTE App" 59 ./out
```

Starts a real build (it waits in the queue behind any running build):

```bash
node scripts/jenkins.js build "Alfa PTE App" ENVIRONMENT=staging PLATFORM=android \
  BUILD_PURPOSE=testing PACKAGE_TYPE=apk BRANCH=dev ABI_ALL=false ABI_ARM64_V8A=true \
  --follow --download ./out
```

`--follow` streams the console log; Ctrl+C asks Jenkins to stop that build.
`lib/jenkins.js` holds the client the script uses; `ship` will reuse it.

## Plan for `ship`

A "Build on" choice next to the platform list — **This Mac** (today) or
**Build server** — shown only when `JENKINS_USER`/`JENKINS_TOKEN` are set and
the server answers. With Build server, `ship` maps its choices to the job
parameters (table above), triggers the build, shows the queue reason and the
live stages, downloads the APK/IPA when it succeeds, verifies the APK
signature, and uploads to AppShare exactly as a local build. Android + iOS is one `PLATFORM=both` build. Polls of a running build are
retried for up to 5 minutes (one progressiveText answer took over 30 s while
Jenkins archived a 68 MB APK, on 2026-12-14). `APPConfig.js`
on this Mac is not touched (the server sets `isUAT` itself).
