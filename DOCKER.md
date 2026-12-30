# outlineSync in Docker

Every release publishes a container image to the GitHub Container Registry: `ghcr.io/moda20/outlinesync`, for `linux/amd64` and `linux/arm64`, tagged with the release's version (for example `ghcr.io/moda20/outlinesync:0.1.0`) and with `latest`, which always points at the newest release. The image is built for both platforms and its start-up check runs in CI on both platforms before the release completes.

The fastest path is [Pull the image](#pull-the-image) and [Run with Compose](#run-with-compose); [building the image yourself](#building-the-image-yourself) needs only a clone. The later sections cover the volumes, the container rules, the upgrade and backup steps, and the fixes for what goes wrong.

## When to use Docker

- The machine that should hold the files is a server or a NAS where installing a JavaScript runtime is not wanted.
- You want the app in a sandbox: read-only root file system, no capabilities, no way to gain privileges.
- You already run Outline in Compose and want the receiver next to it.

Keep to the plain npm or Homebrew installation when you want the macOS menu bar item or the files in your home folder without thinking about volume ownership.

## Pull the image

The image is published as `ghcr.io/moda20/outlinesync:<version>` (for example `ghcr.io/moda20/outlinesync:0.1.0`) and `ghcr.io/moda20/outlinesync:latest`, for `linux/amd64` and `linux/arm64`:

```sh
docker pull ghcr.io/moda20/outlinesync:0.1.0
```

## Run with Compose

1. Put three files in one folder: `docker-compose.yml` (a copy of this repository's `docker-compose.example.yml`), `config.yaml` and `.env` (copies of `config.example.yaml` and `.env.example`).

   - **Pull path** — the folder can be anywhere:

     ```sh
     mkdir -p ~/outlineSync && cd ~/outlineSync
     cp /path/to/outlineSync/docker-compose.example.yml docker-compose.yml
     cp /path/to/outlineSync/config.example.yaml config.yaml
     cp /path/to/outlineSync/.env.example .env
     ```

     Then delete the `build: .` line and change the `image:` line to `ghcr.io/moda20/outlinesync:0.1.0` (or `ghcr.io/moda20/outlinesync:latest`); Compose pulls the image on the first start, so `docker compose up -d` needs no `--build`.

   - **Build path** — the folder is the clone itself, because `build: .` needs the `Dockerfile` and the source next to the compose file:

     ```sh
     cd /path/to/outlineSync
     cp docker-compose.example.yml docker-compose.yml
     cp config.example.yaml config.yaml
     cp .env.example .env
     ```

     Keep the `build: .` line as it is. The build context is an allowlist, so the files just copied never reach the image or a build layer.

2. Edit `config.yaml`:

   ```yaml
   server:
     host: 0.0.0.0          # required: the port must be reachable from outside the container
     port: 48127            # keep it: the image's health check probes 48127
   sync:
     rootDir: /data/docs    # under /data, the folder that survives a new image
   log:
     destination: stdout    # the log goes to the container's log driver
   ```

   **Paths inside `config.yaml` are paths inside the container.** `./docs` would be `/app/docs` on a read-only file system, and gone with the container. Everything the app must keep goes under `/data`.

3. Fill `.env` with `OUTLINE_API_KEY` and `OUTLINE_WEBHOOK_SECRET`, as in the [README](README.md#quick-start).

4. Check the config and fetch everything once:

   ```sh
   docker compose build        # with the published image: docker compose pull
   docker compose run --rm outlinesync validate
   docker compose run --rm outlinesync sync
   ```

5. Register the webhook with the address Outline must call. The container listens on `0.0.0.0`, which is no address Outline can POST to, so give it the real one with `--url`. This is the host's address on the network Outline can reach, plus the published port:

   ```sh
   docker compose run --rm outlinesync webhook register \
     --url http://192.168.1.10:48127/webhook
   ```

   It prints `Webhook created`. Outline Cloud requires `https://`: put a reverse proxy in front and pass its address instead.

   `--url` is refused, with exit code `1`, unless it is one plain address: no user name or password, no query string, no `#`, no whitespace, no port of `0`, no trailing `/`, and not `0.0.0.0` or `::`. Keep the path `/webhook`: the app answers no other path, unless a reverse proxy in front rewrites it.

6. Start, and watch it come up:

   ```sh
   docker compose up -d
   docker compose ps          # STATUS: healthy after a few seconds
   docker compose logs -f
   ```

Edit a document in Outline; the file appears under the volume after about two seconds. A change Outline made without a webhook arrives on the next reconcile.

### Reaching the container from another machine

The example publishes the port on the host's loopback address only (`127.0.0.1:48127:48127`). Outline on another machine cannot reach that. Publish on the host's LAN address instead, keeping the container side at `48127`:

```yaml
    ports:
      - "192.168.1.10:48127:48127"
```

Then use that same address in `--url`. A self-hosted Outline refuses to deliver to a private address unless the operator lists it in `ALLOWED_PRIVATE_IP_ADDRESSES` on the Outline server.

### If `--url` is not used

`webhook register` without `--url` takes the address from `server.host` and refuses `0.0.0.0`. That is by design: Outline needs one address. Always pass `--url` in a container.

`doctor --online` compares Outline's webhooks with the address made from `server.host`. In a container that is `http://0.0.0.0:48127/webhook`, so its `webhook` check reports `FAIL` even when deliveries arrive. The other online checks (Outline, clock) are still right. To verify deliveries, edit a synced document and look at Settings > Webhooks in Outline: its delivery log lists every attempt with the status code.

## Run without Compose

```sh
docker run -d --name outlinesync \
  --init --restart unless-stopped \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  -p 127.0.0.1:48127:48127 \
  --env-file .env \
  -v "$PWD/config.yaml:/config/config.yaml:ro" \
  -v outlinesync-data:/data \
  outlinesync:local
```

`outlinesync:local` is the tag the compose example builds; the published tag (`ghcr.io/moda20/outlinesync:0.1.0`) works the same here.

For a one-off command, replace the image name with `outlinesync:local <command>` and add `--rm`. Give every command the same mounts as the service: without `/data`, `doctor` reports `FAIL data folder cannot write to /data (EROFS)`.

The image sets `OUTLINESYNC_CONFIG=/config/config.yaml`, so no `--config` is needed with this layout.

## Volumes

| Mount | Purpose | Notes |
|---|---|---|
| `/config/config.yaml` | The config, read-only | Bind-mount a single file: `./config.yaml:/config/config.yaml:ro`. It holds no secret when the secrets come from variables, so mode `644` is enough. The container runs as uid `1000` (the base image's `node` user): on Linux a file with mode `600` owned by another user cannot be read. |
| `/data` | Everything that must survive: the database, `status.json`, the lock, and the synced files when `sync.rootDir` is under `/data` | Use a named volume (the example does). Docker creates it owned by `node` (uid `1000`), so no `chown` is needed. A bind-mounted host folder follows ordinary ownership instead and must be writable by uid `1000`. |
| `/logs` | Only with `log.destination: file` | Optional. Without a mount, the log file lives inside the container and is lost with it. Prefer `destination: stdout` and read `docker compose logs`. |
| `/tmp` | Scratch | A `tmpfs` in the example; the root file system is read-only. |

Default log destination: with no `log.destination` line in the config, the app logs to standard output inside a container and to a file elsewhere. `config.example.yaml` sets `destination: file`, so Docker users must change that line to `stdout` or mount `/logs`.

## The rules that matter in a container

**One container per `/data` volume.** `sync` and `start` take the same lock, and a lock file's process number means nothing in another container. Never run two containers on one volume: stop the service before a one-off `sync`.

**No manual sync while it runs.** `docker compose exec outlinesync node dist/index.js sync` is refused (`another copy of this app is already running`). The app repairs what it missed on its own, every `sync.reconcileIntervalSeconds`.

**A config edit does not need a restart.** After editing the mounted `config.yaml`, tell the running app to re-read it: `docker kill --signal=HUP <container>` (or `docker exec <container> node dist/index.js reload`). The same split as on any machine holds — the `sync` settings are applied live, while `server.*`, `storage.*`, `log.*`, `outline.*` and `sync.rootDir` need the container restarted. A file that does not validate is logged and the old config keeps running.

**Safe while it runs:** `status`, `doctor`, `validate`, `config show`. `docker compose run --rm outlinesync status` works during a sync.

**Keep the container port at 48127, and `server.host` on a wildcard or loopback address** (`0.0.0.0` or `127.0.0.1`). The image's health check probes `127.0.0.1:48127` inside the container. Change only the host side of the port mapping.

**`docker compose config` prints your secrets.** It resolves the variables from `.env`. Do not paste its output anywhere.

## Upgrade and backup

**Upgrade.** Stop the service before replacing the image, so the database is closed:

```sh
docker compose down
docker compose build        # or: docker compose pull
docker compose up -d
```

With the published image, the `image:` line names the version you get: put the new tag there first, or keep `latest` and let the pull refresh it.

The named volume is untouched by both. Check the schema with `docker compose run --rm outlinesync doctor` if the image skipped versions: `doctor` reports a schema newer than the app knows.

**Back up `/data`.** Stop the service first. SQLite keeps recent writes in a `outline-sync.sqlite-wal` file next to the database; a copy taken while the app runs may be missing them, or catch the database between two writes. After `docker compose down` the app has closed the database and a copy of the whole volume is consistent (the archive takes the `-wal` and `-shm` files along if SQLite left them):

```sh
docker compose down
docker compose run --rm --no-TTY --entrypoint tar outlinesync -czf - -C /data . > outlinesync-data.tgz
docker compose up -d
```

This runs `tar` inside the service's own container, so it reads the service's volume. Compose prefixes that volume's name with its project name (the folder's name by default), so `-v outlinesync-data:/data` in a plain `docker run` mounts a **new, empty** volume instead and the archive comes out empty. Check the archive before relying on it: `tar tzf outlinesync-data.tgz` lists the database and the synced files.

Restore into a fresh, stopped service with the same container and `tar xzf`, then start it:

```sh
docker compose down
docker compose run --rm --no-TTY --entrypoint tar outlinesync -xzf - -C /data < outlinesync-data.tgz
docker compose up -d
```

## The health check

The image's `HEALTHCHECK` asks `http://127.0.0.1:48127/health` every 30 seconds, with a 15-second start period. `healthy` means the receiver answers. It does **not** mean Outline can reach the container or that the webhook is registered. Docker marks the container `unhealthy` after three failed probes; `restart: unless-stopped` restarts it only when the process exits, not when it is unhealthy.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `docker compose up` stops with `required variable OUTLINE_API_KEY is missing a value` | A secret is missing from `.env`. Compose checks both before it starts anything. |
| The container stays in `Created`, or the log says `error while creating mount source path` | `config.yaml` was not in the folder when Compose first ran, so Docker made a **folder** of that name. Run `docker compose down`, delete the folder, create the file. |
| `config file cannot be read (permission denied)` | The bind-mounted config is readable by its owner only, and the container is another user. `chmod 644 config.yaml`. |
| The service keeps restarting (`Restarting (1)`) | The app exits with an error at start. `docker compose logs` has the reason on the last lines. |
| `FAIL data folder cannot write to /data (EROFS)` | A one-off command ran without the `/data` volume. Use `docker compose run`. |
| `doctor --online` prints `FAIL webhook none of the 0 webhooks points at http://0.0.0.0:48127/webhook` | Expected in a container: the check compares with the container's own wildcard address. Register with `--url` and verify in Outline's delivery log. |
| `Webhook created` but nothing arrives | Outline cannot reach the address. Check the port is published on an address Outline can route to, `ALLOWED_PRIVATE_IP_ADDRESSES` on a self-hosted Outline, and any reverse proxy in front. |
| `another copy of this app is already running` | A second `sync` was started while the service runs. It is refused by design. |
| `docker compose exec` refuses: the container is restarting | See `docker compose logs` for why the app exits. |
| No logs from `docker compose logs` | The config sets `log.destination: file`. Set it to `stdout`, or mount `/logs`. |

## Building the image yourself

The repository's `Dockerfile` builds the image from source. The build context is an allowlist (`.dockerignore`): a `.env` or `config.yaml` beside it never reaches the image or a build layer.

Single platform, the one your machine runs:

```sh
docker build -t outlinesync:local .
```

Both platforms, pushed to a registry of your own. A multi-platform image belongs in a registry: a local daemon with the classic image store cannot hold one.

```sh
docker buildx create --name outlinesync --use   # once
docker buildx build --platform linux/amd64,linux/arm64 \
  -t <registry>/<namespace>/outlinesync:0.1.0 \
  -t <registry>/<namespace>/outlinesync:latest \
  --push .
```

Both base images are pinned by digest, so both platforms get the same base. How to move them to a newer tag is written in the `Dockerfile` header.
