# Testing report (honest)

**Environment used for verification:** no Docker daemon, no PostgreSQL, no network (no npm/PyPI/GitHub/Discord/EAS access).
The official `vitest` could not be installed, so all suites below were run with a tiny stand-in runner (`describe/it/expect` only) using `tsx`.
Everything that needs those services is listed under "Not executed". Test files are standard vitest files and also run under real vitest (`npm test`) and in GitHub Actions CI.

## Executed: 158 tests, 158 passed, 0 failed
| Suite | Tests | What it covers | Real vs. mocked |
|---|---|---|---|
| `backend/test/crypto` | 4 | AES-256-GCM round-trip, tamper detection, scrypt | real |
| `backend/test/redact` | 4 | secret/token redaction | real |
| `backend/test/validation` | 11 | start-command / env allow-list (Node) | real |
| `backend/test/zip` | 11 | ZIP path traversal, absolute/backslash paths, symlinks, zip-bomb limits, corrupt ZIP, Node analysis, GitHub URL parsing | real yauzl + real filesystem |
| `backend/test/nodeDeps` | 14 | engines.node → Node major (incl. `>=22.9.0` → 22), lockfile/devDependency/partial-install detection, project sub-folder | real |
| `backend/test/install` | 17 | install → verify → marker gate for **Node and Python**: clean retry, npm "Exit handler never called", missing packages, version change reinstall, venv incompleteness, pip wheel hint, no manifest, unsupported version, console diagnosis | real filesystem, **Docker mocked** |
| `backend/test/python` | 32 | Python detection (requirements, pyproject, bare .py, Procfile, .replit, `-m` package, sub-folder, both-ecosystem rule), Node regression, requirement/pyproject parsing, version selection (PEP 440), start-command validation per runtime, ZIP skipping `.venv`/`__pycache__` | real |
| `backend/test/lifecycle` | 17 | import via real ZIPs, start / stop / restart / duplicate start / concurrent start / recovery after restart / delete, failed Python install aborts start, early-exit diagnosis, **Node and Python running at the same time** (separate images and folders, installs serialized, one bot failing does not affect the other), runtime switching rules | real BotService logic + filesystem + ZIP; **database and Docker mocked** |
| `backend/test/repo` | 18 | Dockerfile: every COPY source exists and is not in `.dockerignore`, **no wildcard COPY source anywhere**, `docker/lock/.gitkeep` present, build stage must end with `package-lock.json`, runtime stage copies it from the build stage and runs `npm ci --omit=dev`, stage order (`build`, `lockfile`, `runtime` last), non-root user, migrations shipped. Compose: Postgres/Docker proxy never published, backend only on `127.0.0.1`, bundled Caddy only as opt-in profile with overridable host ports, Docker socket only (read-only) in the proxy, override file for an external proxy network, `COMPOSE_PROFILES=caddy` default in `.env.example`. Migrations 001..003 numbering/columns, CI without `cache: npm`, EAS profiles/package name/icons | real file + YAML checks (**no Docker build, no `docker compose config`**) |
| `backend/test/dockerfile-run` | 7 | the `RUN` blocks of `docker/Dockerfile.backend` executed in a real shell with a **fake `npm`** that writes `package-lock.json` like the real one: no pinned lock → `npm install` generates the lock; pinned lock → `npm ci`, pinned file kept; out-of-sync pinned lock → warning, discarded, fresh lock; stage **fails** if no lockfile exists at its end; runtime stage = `npm ci --omit=dev` + cache clean and fails (no silent re-resolve) when ci fails | real shell, fake npm (**no Docker build**) |
| `worker/test/spec` | 17 | container hardening (no privileges, caps dropped, read-only FS, limits, own mounts only, `init`, `exec`), Node env/health-check regression, Python env/PATH/health-check, install/verify containers | real (pure functions) |
| `worker/test/python.integration` | 6 | the **real** Python install and verify scripts run with local python3: venv creation, pip install from requirements.txt and pyproject, pyproject extractor (PEP 621 and exit 3 for Poetry), verification pass/fail, failing pip install fails the command | **real python3 + venv + pip** (Docker not involved) |

Also executed: syntax check of all 7,000+ lines of TS/TSX (0 errors); partial TypeScript type-check of the changed backend/worker modules (no errors other than those caused by npm packages that are not installed offline); YAML validation of `docker-compose*.yml` and both workflows (this caught and fixed an invalid workflow line); JSON validation of `package.json`/`eas.json`; `app.config.js` loads (package `com.itzbot.manager`, cleartext only with `ALLOW_CLEARTEXT=1`, `EAS_PROJECT_ID` picked up); secret scan (no tokens/keys; no `.env` in the repository).

## Do the tests really detect bugs? (mutation check, run on a copy, not part of the suites)
Six deliberate bugs were injected one at a time; the matching suite must fail:
| Injected bug | Detected? |
|---|---|
| Python `.dist-info` name parsing broken | yes (`install`) |
| Dockerfile lockfile fallback removed | yes (`dockerfile-run`) |
| A failed install no longer aborts the start | yes (`lifecycle`, 3 tests) |
| Node image ignores `engines.node` | yes (`nodeDeps`, 3 tests) |
| `python -c` allowed in start commands | **no at first**: the old test cases contained parentheses that the regex rejects anyway. A real test gap; 3 targeted cases were added, the mutation is now detected |
| `..` check in `safeJoin` removed | not by itself, by design: traversal is blocked by three independent layers (yauzl, the `..` check, the resolved-path check). With both of our layers removed the unit test fails (yauzl's own check remains) |

## Mutation check of the Docker/compose logic (run on a copy; all 8 injected bugs were detected)
Wildcard `package-lock.json*` reintroduced; runtime stage no longer receives the lockfile; runtime uses `npm install` instead of `npm ci`; out-of-sync fallback removed; `test -f package-lock.json` guard removed; bundled Caddy always on (profile removed); backend published on all interfaces; Docker proxy published. Each made at least one test fail.
Test-runner note: three matchers (`toBeLessThan`, `toBeUndefined`, `toBeDefined`) were missing in my stand-in runner and were added to the runner (they exist in real vitest); the test files were not changed for that. One test expectation was corrected because compose ports now use `${CADDY_HTTP_PORT:-80}` variables.

## Additional checks run in the Docker/migration review (not part of the test suites)
* **Migrations 001–003**: translated to SQLite with a heuristic dialect mapping and applied in order (ordering, foreign keys, `CHECK` constraint on `runtime`, cascade delete, defaults `runtime='node'`, `project_dir=''` verified). Then **all 55 SQL statements found in `backend/src`**: 43 compile against the migrated schema (every table/column name resolves, 0 errors); the other 12 use PostgreSQL-only syntax (`UNNEST`, `ON CONFLICT`, advisory lock, transactions) and were reviewed by hand against the schema. **This is not a PostgreSQL run**: dialect differences (e.g. parameter type inference) can only be ruled out by running the integration test against real PostgreSQL.
* **COPY static check** of the Dockerfile against the build context + `.dockerignore`: 0 problems.

## Bugs found in this review round (all fixed)
1. `docker/Dockerfile.backend`: the lockfile handling was implicit (wildcard COPY only) and the install always ignored an existing lockfile. Now explicit: `npm ci` with a matching lockfile, otherwise (or if out of sync, with a warning) `npm install`. The wildcard COPY itself already worked without a lockfile because `package.json` is listed in the same instruction.
2. `.github/workflows/ci.yml`: `setup-node` with `cache: npm` fails when no `package-lock.json` is committed. Removed.
3. `docker-compose.yml` / `docs/DEPLOYMENT.md` claimed `HOST_DATA_DIR` must be the same path inside the container; it must be the **host** path (mounted at `/data`).
4. (Test-side) a comment in `ci.yml` matched an over-eager check; my first SQL check mis-read JavaScript variables as columns (false positives, tooling only).

## Earlier bugs found by tests (all fixed)
1. Python distribution check parsed `*.dist-info` names at the wrong hyphen, which would have reinstalled dependencies on every start.
2. Invalid GitHub Actions workflow syntax (`${{ }}` inside a flow mapping) in the new APK workflow.
3. Obsolete test expecting "Python unsupported" (behaviour intentionally changed).
(Earlier rounds: zip-bomb extraction hang, `.git/` URL parsing.)

## NOT executed (be aware)
* `backend/test/api.integration.test.ts` (REST API, auth, rate limiting, WebSocket log streaming, ownership, 10-bot cap, Python/Node flows): requires PostgreSQL. It runs in the CI workflow (Postgres service) or locally with `docker-compose.test.yml`. GitHub import there uses a mocked `fetch`.
* `worker/test/docker.integration.test.ts`: requires a Docker daemon (`DOCKER_INTEGRATION=1`).
* **Docker is not installed in this environment: no image was built, `docker compose up` / `docker compose config` / `docker build --target lockfile` were never run, and the bundled-Caddy / own-proxy / external-network modes were never started.** The new CI job `docker-build` runs the build, the lockfile export and `docker compose config` for all three modes on GitHub (not yet run). The Dockerfile was only checked statically (COPY sources) and by executing its install `RUN` blocks with a fake npm. Unverified: that `COPY docker/lock/ ./.pinned-lock/` behaves as expected in BuildKit and the legacy builder, the `lockfile` export target, that a lockfile generated by `npm install` with workspaces is accepted by `npm ci --omit=dev` in the runtime stage (expected, same manifests), base-image pulls, `npm ci/install` against the real registry, `tsc -b` inside the image, the pinned `tecnativa/docker-socket-proxy:0.2.0` tag (if the pull fails, use `latest` or another published tag).
* **Migrations were not run on PostgreSQL** (only the SQLite translation above).
* Real container behaviour: docker-socket-proxy permissions, `init` support, image pulls, health checks, real `npm install` / `pip install` downloads, real discord.js / discord.py login, resource-limit enforcement.
* Full type-check of backend/worker/mobile, `npm run build`, Expo/React Native app compile and UI behaviour (nothing in `mobile/` was run).
* GitHub Actions workflows (`ci.yml`, `android-apk.yml`) have never run.
* **No APK was built**: it needs Expo's cloud (network + your Expo account/token + signing keystore).

## How to run everything yourself
```bash
npm install && npm run build
docker compose -f docker-compose.test.yml up -d
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/itzbot_test npm test -w backend   # WIPES that DB
npm test -w worker && DOCKER_INTEGRATION=1 npm test -w worker
cd mobile && npm install && npx expo install --fix && npx tsc --noEmit
```
Acceptance on the VPS: import a Node ZIP and a Python ZIP, start both, check consoles ("Logged in"), stop/restart each, reboot the VPS, confirm both return online, `docker kill` one container and watch it restart.
