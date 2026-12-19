# ItzBot Manager

Self-hosted Discord bot hosting platform with an Android app. Your bots (**Node.js / Discord.js and Python / discord.py**, up to 10, mixed freely) run in
**one hardened Docker container each** on your own Linux VPS, 24/7, independent of the phone and of Replit.

```
Android app (Expo)  ──HTTPS/WSS──►  Caddy ─► Backend (Fastify) ─► PostgreSQL
                                               │
                                               └─► docker-socket-proxy ─► Docker ─► [bot 1] [bot 2] … [bot 10]
```

| Folder | What it is |
|---|---|
| `backend/` | Fastify + TypeScript REST/WebSocket API, auth, encrypted secrets, imports, bot lifecycle, monitor/recovery, metrics |
| `worker/` | Docker runtime layer: hardened container specs, install step, stats, log streaming |
| `shared/` | Shared TypeScript types |
| `mobile/` | Expo / React Native app (11 screens) + EAS config |
| `docker/`, `docker-compose.yml` | Production stack (Postgres, socket proxy, backend, Caddy HTTPS) |
| `docs/` | Deployment, security model, APK build, testing, status |
| `.github/workflows/` | CI (build + tests with real Postgres) and a manual Android-APK build via EAS |

## Quick start (VPS)
See **docs/DEPLOYMENT.md**. In short: install Docker, clone, copy `.env.example` → `.env`, fill secrets, `docker compose up -d --build`, point a domain at the VPS.

## Quick start (APK)
See **docs/MOBILE_BUILD.md** (`npm install`, `npx expo install --fix`, `eas build --platform android --profile preview`).

## Honest status
This code was written in an environment without Docker, a network or a Postgres server, so **it has not been run end-to-end**.
What was actually executed is listed in **docs/TESTING.md**; everything else is untested until you run it. Expect to fix small
issues on first build (dependency versions, type errors). `docs/STATUS.md` lists exactly what is verified and what is not.

## Moving the two Replit bots
1. Add the bot in the app (name, Application ID, token). 2. Import its code (GitHub, ZIP of the Repl, or files).
3. Re-enter Replit Secrets as environment variables on the bot page (`.env` files are stripped on import).
4. Start it, check the console, then **stop the Repl** so the token is not used twice.

## Lockfiles
No lockfiles are shipped (they cannot be generated without network access) and **none are required**: the Docker build uses no wildcard and works with `docker/lock/` empty.
* Build **without** a pinned lockfile: the build stage runs `npm install`, which generates `package-lock.json`; that exact file is copied into the runtime stage, which installs it with `npm ci --omit=dev`, so both stages contain identical versions.
* Build **with** a pinned lockfile (reproducible): run `npm run lockfiles` once (internet needed) and commit `docker/lock/package-lock.json` (plus the root and `mobile/` lockfiles). The build then uses `npm ci`; if the file is out of sync it prints a warning, ignores it and resolves fresh.
* Alternatively export the lockfile generated inside a Docker build: `docker build -f docker/Dockerfile.backend --target lockfile --output type=local,dest=docker/lock .`
Details: `docker/lock/README.md`.

## Reverse proxy (Caddy) and port conflicts
By default (`COMPOSE_PROFILES=caddy` in `.env`) the stack starts its own Caddy on host ports 80/443. **If you already run a reverse proxy** (Caddy, nginx, ...), empty that line so the bundled Caddy is not started (no port conflict) and use one of the other modes: see `docs/DEPLOYMENT.md` → "Reverse proxy modes".

## Update an existing installation
* **GitHub:** extract the new ZIP over your local clone (keep your `.git` folder), then `git add . && git commit -m "Python support" && git push`.
* **VPS:** `git pull && docker compose up -d --build` (migrations run automatically, running bots keep running). **New:** the bundled Caddy is now a compose profile. If you used it, add `COMPOSE_PROFILES=caddy` to your existing `.env` (new installs get this from `.env.example`); if you use your own proxy, leave it out. Details: `docs/DEPLOYMENT.md`.
* **APK:** the app changed, so build a new one (`docs/MOBILE_BUILD.md` or the *Android APK* workflow). Old apps keep working with the new backend but will not show the language/version details.

## Upload to GitHub
```bash
cd ItzBot_Manager            # the unzipped folder
git init -b main && git add . && git commit -m "ItzBot Manager"
git remote add origin https://github.com/<you>/<repo>.git && git push -u origin main
```
Check that `git status` never lists a `.env` file (it is git-ignored). Use a **private** repository.
