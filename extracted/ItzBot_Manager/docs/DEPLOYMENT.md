# VPS deployment

**You must provide:** a Linux VPS (Ubuntu 22.04/24.04, ≥1 GB RAM; 2 GB recommended for 10 bots), a domain name with an A record to the VPS,
and root/sudo access. Nothing here can be done for you from the code.

## 1. Prepare the server
```bash
curl -fsSL https://get.docker.com | sh          # installs Docker + compose plugin
sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable
sudo mkdir -p /opt/itzbot/data && sudo chown -R 1000:1000 /opt/itzbot/data
sudo systemctl enable docker                    # Docker (and the bots) restart after a reboot
```
Never open port 2375/2376 and never publish the Docker socket; this stack does not.

## 2. Configure
```bash
git clone <your-repo-url> itzbot && cd itzbot
cp .env.example .env
openssl rand -hex 32   # → JWT_SECRET
openssl rand -hex 32   # → MASTER_KEY   (encrypts bot tokens. BACK IT UP: losing it makes stored tokens unrecoverable)
nano .env              # set POSTGRES_PASSWORD, JWT_SECRET, MASTER_KEY, HOST_DATA_DIR=/opt/itzbot/data, SITE_ADDRESS=your.domain
```
## 3. Start
```bash
docker compose up -d --build
docker compose logs -f backend      # wait for "Docker ready" and "Server listening"
curl http://127.0.0.1:8080/api/health   # {"ok":true}  (directly, on the server)
curl https://your.domain/api/health     # through your reverse proxy
```
Open the app → enter `https://your.domain` → **Create owner account** (first account only; registration then closes).

## Reverse proxy modes (no conflict with an existing Caddy / nginx)
The compose file never takes ports you did not ask for. The backend listens inside Docker on 8080 and is published **only on the loopback interface** (`127.0.0.1:8080`, change with `BACKEND_PORT`), so it is not reachable from the internet. Pick one mode in `.env`:

| Mode | `.env` | How traffic reaches the backend |
|---|---|---|
| **A. Bundled Caddy** (default for new installs) | `COMPOSE_PROFILES=caddy`, `SITE_ADDRESS=bots.example.com` | bundled Caddy on host ports 80/443 (override with `CADDY_HTTP_PORT` / `CADDY_HTTPS_PORT`), automatic HTTPS |
| **B. Your Caddy/nginx on this host** | `COMPOSE_PROFILES=` (empty) | your proxy → `127.0.0.1:8080` |
| **C. Your Caddy in Docker** (another compose project) | `COMPOSE_PROFILES=` (empty), `PROXY_NETWORK=<network of your proxy>` | start with `docker compose -f docker-compose.yml -f docker-compose.proxy-network.yml up -d --build`; your proxy → `itzbot-backend:8080` |

Caddyfile snippet for B (your existing Caddy):
```
bots.example.com {
    reverse_proxy 127.0.0.1:8080
}
```
for C use `reverse_proxy itzbot-backend:8080`. WebSockets (live console) work through `reverse_proxy` without extra settings. Keep the default `TRUST_PROXY=true` so rate limiting sees the real client address.
Conflicts avoided: no second Caddy competing for ports 80/443 or for Let's Encrypt challenges, no fixed container names, project-scoped volumes (`itzbot_caddy_data`, ...), Postgres and the Docker proxy are never published.
**Updating an older install:** earlier versions always started Caddy. Add `COMPOSE_PROFILES=caddy` to your existing `.env` to keep that behaviour; otherwise `docker compose up` will no longer (re)create the bundled Caddy.

## 4. Operate
* Update: `git pull && docker compose up -d --build` (running bots are **not** interrupted; they are separate containers).
* Backup: `pg_dump` via `docker compose exec postgres pg_dump -U itzbot itzbot > backup.sql`, plus `/opt/itzbot/data` and `.env`.
* Reboot recovery: containers use `restart: unless-stopped`; the backend also re-creates missing containers for bots that should be running (3 attempts, then marks error).
* Logs: `docker compose logs backend`; bot output is in the app console (last 5000 lines/bot kept).

## Things to verify on first run (not verifiable offline)
* `docker compose up -d --build` has **never been executed by the author** (no Docker available while writing). If the build fails, send the log. Without a pinned lockfile the image builds with `npm install` and hands the generated `package-lock.json` to the runtime stage (README "Lockfiles").
* If pulling `tecnativa/docker-socket-proxy:0.2.0` fails, change the tag in `docker-compose.yml` (e.g. `latest`).
* The `docker-socket-proxy` permissions: if bot start fails with a 403 from the proxy, check its env flags in `docker-compose.yml`
  (needs CONTAINERS, IMAGES, NETWORKS, INFO, VERSION and POST enabled).
* `HOST_DATA_DIR` must be the real folder **on the VPS** (e.g. `/opt/itzbot/data`). Compose mounts it at `/data` inside the backend; the backend uses the host path when it asks Docker to bind-mount bot folders into bot containers.
* The healthcheck uses `pgrep -x node`; non-`node` process names (rare) would show "unhealthy".

## Node.js versions & installs (per bot)
* The Node version is chosen **per bot** from `package.json` → `engines.node` (e.g. `>=22.9.0` → Node 22), or set manually in Bot Details. Default: `DEFAULT_NODE_MAJOR`.
  The same image is used for `npm install`, for verification and for running, so native/ABI problems cannot occur between install and start.
* Before every start the manager guarantees that dependencies are installed: clean `node_modules` → `npm ci` (if `package-lock.json` matches) or `npm install` →
  verification in a network-less container (every dependency present; discord.js resolves **and loads**). Failures abort the start; one clean retry is made.
  npm's "Exit handler never called!" is treated as a failure even when npm exits 0.
* `package.json` in a sub-folder is detected; install and run happen there. Discord libraries in `devDependencies` are installed too.
* Installs run one at a time. If they get OOM-killed on a small VPS, raise `INSTALL_MEMORY_MB`. New Node majors need a matching entry in `SUPPORTED_NODE_MAJORS`.
* Run `npm run build` again and redeploy (`docker compose up -d --build`); migration `002` runs automatically.

## Python bots (runtime added in this version)
* Detection: `requirements.txt` or `pyproject.toml` (PEP 621 `dependencies`; Poetry-only projects fall back to `pip install .`), else a `.py` start file. If a project has both `package.json` and a Python requirements file, the one that declares a Discord library wins (tie → Node.js).
* Start file: Procfile (`worker:`/`web:`) or `.replit` `run =` command first, then `main.py`, `bot.py`, `app.py`, `run.py`, `start.py`, `index.py`, `src/main.py`, … or a package with `__main__.py` (`python -m pkg`).
* Version: `runtime.txt` (`python-3.11.4`), `.python-version`, `requires-python`, Pipfile, or the manual setting. Images `python:<version>-slim` are pulled on demand (supported list: `SUPPORTED_PYTHON_VERSIONS`).
* Isolation: a private virtualenv `.venv` **inside each bot's own project folder**, created by a one-off installer container; the bot itself runs in a separate hardened container (same limits as Node bots: non-root, no capabilities, read-only filesystem, RAM/CPU/PID limits, own network rules). Output is unbuffered (`PYTHONUNBUFFERED=1`) so the live console is real-time.
* Install gate: clean `.venv` → pip install → verification in a network-less container (every requirement installed; discord library imports). Failure aborts the start. Missing modules at runtime are explained in the console (`ModuleNotFoundError` → which package to add to requirements.txt).
* Node.js and Python never share files: a Python bot never gets `node_modules`, a Node bot never gets `.venv`. Installs run one at a time server-wide.
* Nothing to install on the VPS: Python only exists inside the `python:*-slim` containers. The backend image is unchanged.

## Updating an existing installation
```bash
cd ~/itzbot && git pull
# optional: add the new variables from .env.example (SUPPORTED_PYTHON_VERSIONS, DEFAULT_PYTHON_VERSION); defaults work without them
docker compose up -d --build        # migration 003 runs automatically; running bots are not interrupted
```
Existing Node.js bots keep working unchanged (their `runtime` defaults to `node`). New health-check/`init` settings apply the next time a bot container is (re)created, i.e. on its next start or restart.

## Limits & behaviour to know
* Bots are **Node.js or Python** (detected automatically at import, switchable per bot). `npm install` runs in a sandbox with `--ignore-scripts` by default; `pip install` uses **wheels only** (`--only-binary=:all:`) by default. Enable "Allow install scripts" per bot to run lifecycle scripts / build sdists (the slim images have no compiler, so native builds may still fail).
* Bot source is mounted **read-only**; bots may write only to `/data` (env `DATA_DIR`) and `/tmp`. TypeScript projects must be pre-built.
* Bots reach the internet (needed for Discord) but cannot reach each other (bridge with ICC disabled) or Postgres.
