# Status & continuation

## Implemented (code written)
Backend API (auth, bots, token replace, config, env, imports ×3, start/stop/restart/delete, logs history, dashboard, server status, settings, WebSocket logs),
worker runtime (hardened containers, installer, stats, log follow, network), monitor (crash tracking, reboot recovery, log re-attach, friendly error diagnosis),
Postgres migrations, Docker/Compose/Caddy, Expo app (Connect/login, Dashboard, My Bots, Add Bot, Import Bot, Bot Details, Live Console, Statistics, Server Management, Settings, Account & Security), EAS config, icons, docs, tests.

## Not verified (do these first)
1. `npm install && npm run build`: fix any type errors (most likely spots: dockerode/fastify typings, `@fastify/websocket` v10 handler signature, Expo package versions).
2. Run backend integration tests with Postgres.
3. Deploy on the VPS; confirm docker-socket-proxy permissions; run a real bot.
4. `eas build`; test on the Galaxy A22.
Send me the exact error output of any failing step and I will fix it.

## Known gaps / ideas
* GitHub login is by personal access token per import (no OAuth app, no stored GitHub account).
* Android cannot pick folders: use ZIP for multi-folder projects.
* Single owner account model (extra users via ALLOW_REGISTRATION=true share nothing but the host).
* Start-command allow-list excludes shell features by design.
* No push notifications for crashes (could add via Expo push).
* Poetry-only Python projects are installed with `pip install .` (needs poetry-core as build backend; not tested with real packages). `Pipfile` dependencies are not installed (only its Python version is read).
* Python packages that need compiling (no wheel) fail with a hint unless "Allow install scripts" is enabled; the slim image has no C compiler.

## Repository notes (export)
* **No `package-lock.json` is included**: it cannot be generated without network access. Run `npm install` once in the repo root and once in `mobile/`, then commit both lock files for reproducible builds. The Dockerfile and CI work with or without them.
* **No `android/` folder**: the app is an Expo *managed* project. EAS generates the native Android project in the cloud, so there is nothing to remove or keep. (If you previously built from a different project that contained an `android/` folder, that folder is not part of this code base.)
* **GitHub Actions** workflows (`ci.yml`, `android-apk.yml`) were added in this export and have **not been run yet**.
* Test files assemble their fake Discord token at runtime so GitHub secret scanning does not flag the repository.

## Python extension (this version)
Implemented: runtime detection, requirements.txt / pyproject.toml, start-file detection (Procfile, .replit, well-known names, `-m` packages), per-bot version, private `.venv` per bot, install + verification gate, start/stop/restart, live logs, Python error diagnosis, migration 003, app UI. See CHANGELOG.md and docs/TESTING.md for what was verified.
Not verified: anything involving a real Docker daemon, real PyPI/npm downloads, a real Discord login, real Postgres, EAS builds.
