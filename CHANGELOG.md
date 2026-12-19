# Changelog

## Docker lockfile + reverse-proxy correction (this version)
**Changed**
- `docker/Dockerfile.backend`: the wildcard `COPY … package-lock.json*` is gone. A directory `docker/lock/` (always present via `.gitkeep`) is the only, optional lockfile input. Build stage: pinned lock → `npm ci` (out of sync → warning, discarded, resolved fresh); no pinned lock → `npm install`; the stage must end with a `package-lock.json` (`test -f`). **That file is copied to the runtime stage, which runs `npm ci --omit=dev`** (identical versions in both stages, no silent re-resolve). New export target `lockfile` (`--target lockfile --output type=local,dest=docker/lock`); the runtime stage stays the last (default) stage.
- `npm run lockfiles` now also writes `docker/lock/package-lock.json`.
- `docker-compose.yml`: the bundled Caddy is an opt-in profile (`COMPOSE_PROFILES=caddy`, default in `.env.example`), host ports configurable; backend published on `127.0.0.1:${BACKEND_PORT:-8080}` only so an existing proxy on the host can reach it; `networks` use map form. New `docker-compose.proxy-network.yml` for an existing Caddy running in Docker (`itzbot-backend` alias on `PROXY_NETWORK`).
- CI: new `docker-build` job (image build, lockfile export, `docker compose config` for all three proxy modes), **not yet run**.
**Behaviour note:** installs that relied on the always-on bundled Caddy must add `COMPOSE_PROFILES=caddy` to their `.env`.
**Tests:** `repo.test.ts` (18) and `dockerfile-run.test.ts` (7) rewritten for the new design (no wildcard allowed, lock hand-over, loopback-only backend, Caddy profile, override network). Node.js/Python code untouched.

## Build/CI/Docker review (this version)
- `docker/Dockerfile.backend`: explicit lockfile handling. Optional `package-lock.json*` (COPY works with and without it); `npm ci` when a lockfile exists, with a warning and automatic fallback to `npm install` when it is out of sync; plain `npm install` otherwise. Both stages.
- Root script `npm run lockfiles` generates `package-lock.json` for the workspaces and for `mobile/` (needs network; commit the results for reproducible builds). **No lockfiles are shipped**, because they cannot be generated offline.
- `.github/workflows/ci.yml`: removed `cache: npm` (requires a committed lockfile).
- `docker-compose.yml` / `docs/DEPLOYMENT.md`: corrected the `HOST_DATA_DIR` explanation.
- New tests: `backend/test/repo.test.ts` (12), `backend/test/dockerfile-run.test.ts` (9).
- Migrations 001–003 and all backend SQL statements checked against the schema (see `docs/TESTING.md` for method and limits). No functional code changes to Node.js or Python support.

## Python runtime (this version)
**Added**
- Python bots next to Node.js bots; language detected automatically at import (`runtime` stored per bot; switchable in Bot Details).
- Python detection/analysis: requirements.txt, pyproject.toml (PEP 621 + Poetry names), start file from Procfile / .replit / well-known names / `python -m package`, project sub-folders, `.env` stripping, Discord library detection (discord.py, py-cord, nextcord, disnake, hikari, interactions.py).
- Python version selection: runtime.txt, .python-version, pyproject `requires-python` (PEP 440), Pipfile, manual override; `python:<version>-slim` images pulled on demand.
- Private virtualenv `.venv` per bot (installer container), wheels-only pip by default, verification container (all requirements present, discord library imports), clean retry, same one-install-at-a-time queue as Node.
- Python start-command validation (`python file.py`, `python -m pkg`, `&&` chains; no `-c`, no shell syntax).
- Python-specific console diagnosis (`ModuleNotFoundError`, `LoginFailure`, privileged intents).
- Migration `003_python_runtime.sql` (`runtime`, `python_version`, `detected_version`); API/shared types: `runtime`, `pythonVersion`, `detectedVersion`, `depsInstalled`, analysis `language/depsFile/runtimeVersion/versionRange/versionSource`.
- App: language/version badges, start file, version source, install state (installed / not installed / installing), runtime selector, Python version field.
- Config: `SUPPORTED_PYTHON_VERSIONS`, `DEFAULT_PYTHON_VERSION`, `PYTHON_IMAGE_TEMPLATE`.
- Tests: Python detection, versions, parsing, real venv/pip script execution, lifecycle for both runtimes at once, container spec; CI installs Python.

**Changed (all runtimes)**
- Bot containers use `docker-init` (tini) and `exec` the final command so stop/restart signals reach the bot and no child process survives.
- ZIP extraction additionally skips `.venv`, `venv`, `__pycache__`.
- `DockerRuntime.remove` also removes leftover installer/verifier containers.
- Install marker now stores `{runtime, version}` (old Node markers remain valid).
- EAS: `extra.eas.projectId` can come from `EAS_PROJECT_ID`; workflow documents the keystore prerequisite and passes the variable.

**Fixed**
- Python distribution check parsed `*.dist-info` names at the wrong hyphen (would have reinstalled on every start) – found by the new tests.
- (earlier) zip-bomb extraction hang, `.git/` URL parsing, npm "Exit handler never called" false success, partial `node_modules`, sub-folder projects, lockfile/devDependencies handling.

**Unchanged**: all Node.js functionality (regression tests included).
