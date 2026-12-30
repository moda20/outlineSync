# outlineSync

Syncs documents from [Outline](https://www.getoutline.com) to local markdown files, and keeps them in step while it runs.

## What it does

outlineSync keeps a folder of `.md` files that mirrors the documents you choose. It has two ways of noticing a change, because either alone leaves gaps:

- **Webhooks, for speed.** Outline POSTs an event whenever a document changes. outlineSync verifies the signature, fetches the document and writes the file within seconds.
- **Reconciliation, for completeness.** Every `sync.reconcileIntervalSeconds` the local files are compared with Outline and repaired. Outline does not retry a delivery that failed (a timeout, a restart of this app, a network blip), and some changes emit no event at all: anything in a personal collection, and drafts since Outline v1.14.0. Only the periodic pass catches those.

outlineSync is the only writer of the synced files: it never merges, it makes the files match Outline.

## Requirements

- [Node.js](https://nodejs.org) 24.15 or later (the 25.x line needs 25.7), or [Bun](https://bun.sh) 1.4 or later. On anything else the app prints what it needs and exits.
- An Outline API key (Settings > API & Apps). A read-only key is enough to sync.
- For `webhook register`: an API key of an **admin** of the workspace, because Outline lets only admins manage webhooks.
- For the webhook to arrive: the Outline server must be able to reach this machine on `server.port`.
- For the macOS menu bar item: the Xcode Command Line Tools (`swiftc`).

## Quick start

Install the app from npm or Homebrew (or check the [docker section](#docker)):

```sh
npm install -g outline-sync-cli
# or 
brew tap moda20/tap https://github.com/moda20/homebrew-tap
brew install outline-sync-cli
```

The Homebrew install brings a Node with it; with npm, install Node first.

Make one folder that holds `config.yaml` and `.env`, for example `~/outline-sync`, and copy the example files into it. 
With Homebrew, `brew info outline-sync-cli` prints where its copies are:

```sh
mkdir -p ~/outline-sync
cd ~/outline-sync
cp "$(npm root -g)/outline-sync-cli/config.example.yaml" config.yaml
cp "$(npm root -g)/outline-sync-cli/.env.example" .env
```

[config.example.yaml](config.example.yaml) documents every setting in place, and [.env.example](.env.example) lists the variables to fill in. Always run `outline-sync` from this folder. The app reads `config.yaml`, `.env` and every relative path from the folder it starts in. 
Exporting the variables in the shell instead of `.env` works too.

1. Edit `config.yaml`: list the documents or collections to sync under `sync.targets`, and set `server.host` to the address Outline can reach when Outline runs on another machine.
2. Fill `.env`:
   - `OUTLINE_API_KEY`: the API key.
   - `OUTLINE_WEBHOOK_SECRET`: a signing secret you make up, at least 20 characters, e.g. `openssl rand -hex 24`. `webhook register` gives it to Outline in the next steps.
3. Check the config and fetch everything once:

   ```sh
   outline-sync validate
   outline-sync sync
   ```

4. Create the webhook in Outline, then start. `webhook register` builds the webhook address from `server.host` and `server.port`, and takes the signing secret the config resolves from `OUTLINE_WEBHOOK_SECRET`. The config must therefore be complete and validated first:

   ```sh
   outline-sync webhook register
   outline-sync start
   ```

5. Optional, macOS: a menu bar item, plus the app as a background service that starts at login:

   ```sh
   outline-sync menubar install
   ```

Prefer a container? Skip the last two steps and read [DOCKER.md](DOCKER.md). To run it at login as a background service, see [Running in the background](#running-in-the-background).

## Configuration

The config is one YAML file. The app looks for it at `--config <path>` if set, then at `$OUTLINESYNC_CONFIG`, then at `./config.yaml`.

```yaml
server:
  host: 127.0.0.1
  port: 48127
  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}
  signatureMaxAgeMs: 300000
outline:
  apiKey: ${OUTLINE_API_KEY}
sync:
  rootDir: ./docs
  targets:
    - kind: collection
      collection: Personal
storage:
  sqlitePath: auto
log:
  destination: file
```

That is every section with its defaults; only the two secrets and `sync.targets` are required. [config.example.yaml](config.example.yaml) explains each setting in place. 
A key the app does not know is an error, so a typo is reported rather than ignored.

**Values from the environment.** A value that is nothing but `${NAME}` is replaced by the variable `NAME`. It works for any setting, and a missing or empty variable is a config error. **Keep both secrets out of the file** and give them as `${OUTLINE_API_KEY}` and `${OUTLINE_WEBHOOK_SECRET}`: the file then holds nothing worth protecting, and `config show` prints the variable names in their place.

| Setting | Default | Meaning |
|---|---|---|
| `server.host` | `127.0.0.1` | Address the webhook receiver listens on. Outline's server must be able to POST here, so a self-hosted Outline on another machine needs this machine's LAN address. Set `0.0.0.0` when the app runs in a container, so the port is reachable from outside it; the address Outline must POST to is then the machine's reachable address, given to `webhook register --url` instead (see [DOCKER.md](DOCKER.md)). |
| `server.port` | `48127` | Port of the receiver, 1 to 65535. |
| `server.webhookSecret` | required | The signing secret of the webhook, at least 20 characters, no spaces. Every delivery without a valid signature is refused. |
| `server.signatureMaxAgeMs` | `300000` | How old a signed delivery may be, in milliseconds. Protects against a captured delivery being replayed. At least 1000. |
| `outline.baseUrl` | `https://app.getoutline.com` | The Outline instance: its address only, without `/api`, `?` or `#`. Leave it out for Outline Cloud. |
| `outline.apiKey` | required | The API key, at least 20 characters. It sees the collections its user can open. |
| `sync.rootDir` | `./docs` | Folder that receives the files. A relative path counts from the folder the app is started in. |
| `sync.targets` | required | What to sync, at least one entry. See below. |
| `sync.reconcileIntervalSeconds` | `300` | How often to compare and repair, 0 to 86400. `0` turns reconciliation off. |
| `sync.includeTitleHeading` | `true` | Write `# <document title>` as the first line of each file. Outline's markdown never contains the title. |
| `sync.debounceMs` | `1500` | How long to wait after the last change to a document before writing it. Collaborative editing sends many updates in a row. 0 to 60000. |
| `sync.deletion.propagate` | `false` | `true` also deletes the local file when the document is deleted or archived in Outline. |
| `sync.conflict.mode` | `overwrite` | What happens to a local file that changed since the last sync: `overwrite` replaces it with Outline's version, `skip` leaves it alone and reports it in the log. |
| `storage.sqlitePath` | `auto` | Where the database is kept. `auto` is the platform's application-data folder. |
| `log.level` | `info` | `trace`, `debug`, `info`, `warn`, `error` or `fatal`. |
| `log.dir` | `auto` | Folder for the log files. `auto` is the platform's log folder. |
| `log.maxSize` | `10m` | Size of one log file before it rotates: a whole number followed by `k`, `m` or `g`. |
| `log.keepFiles` | `5` | How many rotated files are kept besides the active one, 1 to 100. |
| `log.destination` | `file` | `file` writes to `<log.dir>/app.log`, `stdout` prints to standard output. In a container the default is `stdout` when this line is absent. |

**Targets.** Each entry of `sync.targets` is one document or one whole collection. The same one may appear only once.

```yaml
sync:
  targets:
    - kind: document
      collection: Personal        # name, urlId or id of its collection
      document: Agents.md         # title, urlId or id of the document
      path: Notes/Agents.md       # optional, relative to rootDir
    - kind: collection
      collection: Personal
      path: Personal              # optional subfolder; the collection's name otherwise
```

A document named by its title keeps being followed after it is renamed. A collection that Outline does not have, or will not let the key read, stops the app; a document that is not there yet is only reported.

### Minimal API key scopes

A key without scopes has full access. outlineSync itself calls five routes, all read-only, so a key scoped to exactly these is enough:

```text
/api/documents.info
/api/documents.list
/api/collections.info
/api/collections.list
/api/collections.documents
```

The single `read` scope covers them and is simpler to type. If you use `webhook register`, add:

```text
/api/webhookSubscriptions.list
/api/webhookSubscriptions.create
/api/webhookSubscriptions.update
```

That key must belong to an admin. Give the key an expiry date and make a new one when it ends: an expired key answers 401, and `doctor --online` says so.

## Changing the configuration

A one-shot `sync` always reads `config.yaml` fresh: every run is a new process, so the next one picks an edit up on its own.

`start` is different: it reads `config.yaml` once, when it starts, and keeps running that copy — the app's own messages call this process the daemon. After an edit, tell it to look again:

```sh
outline-sync reload
```

`reload` validates the file first: a config that fails is reported and nothing is signalled, so the daemon is not even asked (exit `2`). It then sends the daemon one SIGHUP and waits up to 15 seconds for the confirmation. The answer is one of:

- `already current` — the daemon runs this file already.
- `reloaded` — the daemon now runs the new config.
- `reloaded; some fields need a restart — the daemon's log lists them`.
- No confirmation within 15 seconds: the reason is in the daemon's log, whose path `status` shows.

When no daemon runs, `reload` exits with `1` and says so. Nothing needs reloading then: the next `sync`, or a new `start`, reads the file anyway.

**What a reload applies.** Everything under `sync` except the root folder: the targets, `sync.reconcileIntervalSeconds`, `sync.includeTitleHeading`, `sync.debounceMs`, `sync.deletion.propagate` and `sync.conflict.mode`. The running sync engine is drained and rebuilt with the new targets, and one reconcile pass runs at once.

**What needs a restart.** `server.*`, `storage.*`, `log.*`, `outline.*` (the address and the key) and `sync.rootDir`. The daemon logs which of them changed and keeps the old values; stop it and start it again to apply them.

**A broken config never stops the daemon.** A file that will not load is logged and refused, and the running config stays. The same holds for a SIGHUP sent by hand.

**`.env` is read at start only.** A new `OUTLINE_API_KEY` or `OUTLINE_WEBHOOK_SECRET` reaches the daemon only after a restart.

**What the daemon runs.** `status` prints a `config` line: `current (<path>)` when the running config and the file match, with no restart-only change still pending; `changed since the daemon fully applied it — run "outline-sync reload"; fields that cannot apply live need a restart` when they do not. When the daemon was started from a different config file over the same database, the line says which file it runs instead.

Signals do the same without the command, for whoever prefers them: `SIGHUP` to the daemon's process id reloads the config, and `SIGUSR1` runs a reconcile pass at once, recorded in the last-sync line with the trigger `manual`.

## Webhook & SYNC inner workings

Webhook syncing uses two addresses, one in each direction:

| Address | Who sends to it                                                                                                                                                                                        |
|---|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| outlineSync's webhook address, `http://<server.host>:<server.port>/webhook` | Outline POSTs every subscribed event to it. This is the address you give to Outline.                                                                                                                   |
| Outline's address, `outline.baseUrl`, such as `https://app.getoutline.com` | outlineSync (this app) sends every API request to it, including the calls that fetch the changed document and create the webhook. The [Configuration](#configuration) table defines `outline.baseUrl`. |

### How a delivery works

```mermaid
sequenceDiagram
    autonumber
    participant O as Outline
    participant S as outlineSync
    participant F as the sync folder
    O->>S: POST /webhook, signed
    S->>S: Verify the signature
    alt A 2xx answer within 5 seconds
        S-->>O: 200 OK, at once
        Note over O,S: Outline allows 5 seconds<br/>for the whole exchange
        S->>O: Fetch the changed document
        O-->>S: The document
        S->>F: Write the file
    else No 2xx answer within 5 seconds
        S--xO: No answer in time
        Note over O: Recorded in the delivery log, not sent again
        Note over S,F: The next reconciliation<br/>repairs the file
    end
```

A delivery is one POST with a 5-second limit for the whole exchange. Any `2xx` is a success and a redirect is a failure. outlineSync answers at once and fetches the document afterwards.

A delivery that fails is recorded in Outline's delivery log and **not sent again**. The next reconciliation repairs the file.

> [!IMPORTANT]
> When, inside 24 hours, a webhook has at least 10 deliveries of which 80% failed, Outline disables it and emails its creator. Fix the cause (the app was down, the webhook address changed), then run `webhook register` or switch it back on in **Settings > Webhooks**.

### Create the webhook

The webhook can be created in outline's webApp or automatically if your configuration is already correctly set.

#### Automatic (recommended)

```sh
outline-sync webhook register
```

The command subscribes to the 17 document and collection events the app handles, names the webhook `outlineSync` and stores the secret from `OUTLINE_WEBHOOK_SECRET`. Run it again at any time:

| What it finds | What it does |
|---|---|
| No webhook at the webhook address or name | Creates it. |
| A match: the webhook address, the name, all 17 events, the same secret | Leaves it alone. |
| A drift: another webhook address, name, event list or secret, or one Outline disabled | Updates it in one call. The update also switches it back on. |

#### The webhook address

The webhook address of this app is made from `server.host` and `server.port`: `http://<server.host>:<server.port>/webhook`. With the example config the webhook address is `http://127.0.0.1:48127/webhook`,
which is localhost only. `server.host` must be one address Outline can POST to:

| `server.host` | What `webhook register` does |
|---|---|
| `0.0.0.0` or `::` | Refuses it. Such a value names every interface, not one address. |
| `127.0.0.1` or `localhost` | Warns about it. Only this machine can reach that address, and Outline's server is another machine unless Outline runs on the same host. |
| Any other single address | Builds the webhook address from it. |

To register another webhook address than the config implies, for example behind a reverse proxy or from a container, pass it:

```sh
outline-sync webhook register --url https://sync.example.com/outlineSync/webhook
```

`--url` takes one full `http` or `https` address, written with `//`, and Outline is given it as typed.

- Refused: a user name or password, `?`, `#`, whitespace or control characters, a port of `0` or an empty one (`host:`), a trailing `/`, and an address that names every interface (`0.0.0.0`, `::`).
- A loopback address gets the same warning as a loopback `server.host`.
- A wildcard `server.host` is allowed with `--url`: it is the normal case in a container. See [DOCKER.md](DOCKER.md).

> [!NOTE]
> The app answers only at the path `/webhook`. Another path, as behind a reverse proxy, works only if the proxy forwards to `http://127.0.0.1:48127/webhook` on this machine.

> [!WARNING]
> `doctor --online` does not know `--url`. Its `webhook` check compares with the webhook address made from the config. After registering with `--url`, `doctor --online` reports `FAIL` and exits with `1` even while deliveries arrive. Outline's delivery log (**Settings > Webhooks**) proves that the webhook works.

#### By hand, in Outline

1. As an admin, open **Settings > Webhooks** in Outline and create a webhook with the URL above.
2. Tick the events:

   | Document events (11) | Collection events (6) |
   |---|---|
   | `documents.create`, `documents.publish`, `documents.unpublish`, `documents.archive`, `documents.unarchive`, `documents.restore`, `documents.move`, `documents.update`, `documents.title_change`, `documents.delete`, `documents.permanent_delete` | `collections.create`, `collections.update`, `collections.delete`, `collections.archive`, `collections.restore`, `collections.move` |

3. Outline shows the secret once. Copy it to `OUTLINE_WEBHOOK_SECRET`.
4. Name the webhook `outlineSync`, and a later `webhook register` maintains it instead of adding a second one.

### Outline's rules

Outline applies these three rules to every webhook:

| Outline's rule                                                                                   | What it means here |
|--------------------------------------------------------------------------------------------------|---|
| **On Outline Cloud** the webhook URL must be `https://`.                                         | The receiver speaks plain HTTP, so put a reverse proxy in front of it. |
| A self-hosted Outline refuses to deliver to a private address: the LAN, `127.0.0.1`, containers. | It delivers only after its operator lists that address in the Outline server's `ALLOWED_PRIVATE_IP_ADDRESSES`. |
| A workspace has at most 10 webhooks.                                                             | This app's webhook counts toward the limit. |

> [!IMPORTANT]
> **One webhook named `outlineSync` per workspace.** `webhook register` finds a webhook by its address first and by that name second, so a second outlineSync on the same workspace re-points the first one's webhook. Run one outlineSync per workspace, or register the others by hand with other names.

## What gets synced

For a collection, its published documents. Drafts are left out: Outline's listing does not return them. A document target is one document, fetched on its own.

**Files and folders.**

- A collection target writes into a folder named after the collection, or into its `path`: `<rootDir>/<collection>/<document title>.md`.
- A document target writes one file. Without `path` it is `<collection folder>/<document title>.md`.
- A document that both a collection target and a document target cover is written once, where the document target puts it; the collection target does not write a second copy.
- A title becomes a file name that every system accepts: `/ \ < > : " | ? *`, control characters and invisible direction marks become `_`, a trailing dot or space is dropped, and a reserved name such as `CON` gets a leading `_`. A long title is cut at 200 bytes without splitting a character; an empty title becomes `_untitled.md`. A title that already ends in `.md` is not doubled.
- Two documents in one folder with the same file name, counting case-insensitively, get a short hash of the document id: `Title.1a2b3c4d.md`.
- When a document is renamed, its file is renamed.

**Writing.** A file is written to a temporary file next to it and renamed over the old one, so a reader never sees half a document. After the title heading comes Outline's markdown. Symbolic links inside the sync folder are refused, and `doctor` reports them.

**A file changed locally.** With `conflict.mode: overwrite` (default) Outline's version replaces it at the next change. With `skip` the file is left alone and a warning names it; such a file is not deleted either.

**Deletions.** With `deletion.propagate: false` a local file outlives its document: use this to keep material that was removed from Outline. With `true`, the file is removed when the document is deleted, archived, or (for a document target) has left its collection. Before removing, the app asks Outline about the document, and it keeps the file if Outline still has it.

One safeguard: a file written less than 60 seconds ago is not removed on an answer of "gone" alone. Outline may answer from a read replica that lags behind, and a brand-new document can look deleted there. The file is reported as *unconfirmed* and removed by a later pass if it is still gone. A lag longer than a minute can still cost a recently written file; set `deletion.propagate: false` if that matters.

## Personal collections

Personal collections (Outline v1.12.0 and later) send **no webhooks**. A target in a personal collection is synced by `sync`, by the periodic reconciliation and at startup, never within seconds of a change. Lower `sync.reconcileIntervalSeconds` if that is too slow. For webhook-driven sync, use a normal collection.

## Commands

All commands take `--config <path>` and exit with `0` on success. Run them as `outline-sync <command>`:

| Command | What it does |
|---|---|
| `start` | Receives webhooks and keeps the files in sync until stopped. One instance per sync folder and database: a second one refuses to start. |
| `sync` | Syncs every target once, prints a summary and exits. |
| `reload` | Tells the running daemon to re-read the config file. See [Changing the configuration](#changing-the-configuration). |
| `validate` | Loads the config and reports every problem. `--online` also looks every target up in Outline. |
| `webhook register` | Creates the webhook in Outline, or repairs it. `--url <address>` as described above. |
| `status` | Shows whether the app runs and how the last sync went. |
| `doctor` | Checks the setup and prints `PASS`, `WARN` or `FAIL`. `--online` also asks Outline, checks the webhook and compares the clocks. |
| `config show` | Prints the config with the secrets masked. `--json` for JSON. |
| `menubar install` / `menubar uninstall` | Adds or removes the macOS menu bar item. `install` also sets the app up as a background service that starts at login; `--no-daemon` installs the menu bar item alone. |
| `systemd install` / `systemd uninstall` | Linux: sets up or removes the app as a systemd user service and starts it. |
| `version` | Prints the version. |

`status`, `doctor`, `validate`, `config show` and `reload` are safe to run while `start` runs. `sync` is not: it takes the same lock. Changes are repaired on the reconcile interval instead.

### status and doctor

`status` reads what the running app left behind and asks Outline nothing. An abridged example:

```text
outline-sync running
  process 4242, up 2 hours
  heartbeat  3 s ago
  last sync  2026-12-25T10:00:00.000Z (4 minutes ago), by reconcile: 2 written, 0 deleted, 0 unconfirmed, 0 errors
  documents  12 tracked in 1 collection
    Personal  12 active
  webhooks   last 10 deliveries
    2026-12-25T09:58:12.000Z  documents.update  pending
  sync root  /Users/you/outline-sync/docs
  config     current (/Users/you/outline-sync/config.yaml)
```

The `config` line says whether the running app still runs the file's config; [Changing the configuration](#changing-the-configuration) explains it.

`doctor` checks offline: the config file's permissions, that the two secrets differ, that the log, data and sync folders can be written to, that the sync folder holds no symbolic links, the database and its schema version, and that the port is free or held by this app. With `--online` it adds: Outline answers and accepts the key, a webhook points at this app's address with the right events and secret, and the clock.

The clock matters: deliveries are signed with Outline's time and refused when older than `server.signatureMaxAgeMs`. A clock more than that far off makes `doctor --online` fail; more than 60 seconds off is a warning.

### status.json

While it runs, the app writes `status.json` next to the database, every 15 seconds: state, process id, when it started, the last sync with its counts, documents tracked, the sync folder, the server address and the log file; the config file the daemon runs (`configFile`), the sha and load time of the version it applied (`configSha` and `configLoadedAt`), and whether a reload left restart-only fields unapplied (`restartPending`). It holds no secret and no document title. Its location is in the `status` output (`database`).

### Menu bar (macOS)

`menubar install` compiles a small helper, puts `OutlineSync Menu.app` into `~/Library/Application Support/outlineSync/menu` and makes it start at login. It also installs the app itself as a background service that starts now and at login and is restarted after a crash; a clean stop stays stopped. `--no-daemon` installs the menu bar item alone. `menubar uninstall` removes both.

The item shows whether the app runs, how many documents are tracked and when the last sync was, and offers the controls:

- **Sync Now** runs a reconcile pass at once.
- **Start outlineSync** starts the background service; **Stop outlineSync** stops the app cleanly, and the service leaves it stopped.
- **Start at Login** switches the background service on and off for future logins.
- **Show Configuration…** opens the masked config in a window.

The helper reads `status.json` and `config.safe.json`, a copy of the config with the secrets masked that the app writes next to it and rewrites whenever a reload is accepted. It never reads `.env` or the config file, and it shows no secret.

## Logging

`log.level` and above are written to `<log.dir>/app.log`. The file rotates at `log.maxSize`; `log.keepFiles` rotated files are kept.

Where `auto` puts things:

| | Database, `status.json` | Log |
|---|---|---|
| macOS | `~/Library/Application Support/outlineSync/` | `~/Library/Logs/outlineSync/app.log` |
| Linux | `$XDG_DATA_HOME/outlineSync/` or `~/.local/share/outlineSync/` | `$XDG_STATE_HOME/outlineSync/log/` or `~/.local/state/outlineSync/log/` |
| Container | `/data/` | `/logs/`, or standard output unless `log.destination` is set |

**What the log never holds.** Both secrets are removed from every line before it is written, raw or JSON-escaped, including inside request bodies, headers and error stacks. Where a secret stood, the line keeps its first 5% (at least one character) followed by `...[redacted]`, so two secrets still look different in the log. Fields named like a secret (`apiKey`, `token`, `password`, `authorization`) are replaced entirely. Document titles and paths are logged; the log folder is created readable by its owner only.

## Notes

- **Bun and no Node.** Bun 1.4 or later runs the bundle directly, as `bun <folder>/dist/index.js <command>`; the `outline-sync` command starts with a `node` shebang and does not start without Node. To install on a machine without Node, unpack a release tarball from GitHub and run the bundle from it.
- **Secrets** come from the environment and are never written to disk by the app. `config show` masks them, `status.json` and the menu bar helper never see them, the log redacts them.
- **The receiver** accepts one route, `POST /webhook`, and answers `401` to anything without a valid signature over the raw body, checked before the body is parsed. Old deliveries beyond `server.signatureMaxAgeMs` are refused, so a captured one cannot be replayed later. `GET /health` answers `{"ok":true}` and the app's uptime in seconds, nothing else.
- **The API key** is sent to `outline.baseUrl` only. `read` scope is enough; `webhook register` is the only command that needs more.
- **Files** are written atomically, only inside `sync.rootDir`; a `path` that would leave it (`..`, absolute, `~`) is a config error. Symbolic links inside the folder are refused.
- **One instance.** `start` and `sync` take a lock next to the database; a stale lock of a process that is gone is taken over.
- **Default surface**: the receiver binds to `127.0.0.1`. Change `server.host` only when another machine must reach it.

## Running in the background

One command per platform installs the app as a background service that starts now and at login. Each is undone by its uninstall counterpart, and each reports a daemon already running in a terminal: the service takes over when it stops.

- **macOS**: `outline-sync menubar install` installs the menu bar item (see [Menu bar (macOS)](#menu-bar-macos)) and a launchd agent, label `dev.moda20.outlineSync`, that runs the app in the background. It starts the app now and at login, and restarts it after a crash; a clean stop stays stopped. `--no-daemon` installs the menu bar item alone, and `menubar uninstall` removes both. Whatever launchd itself prints goes to `~/Library/Logs/outlineSync.launchd.*.log`; the app's own log is in `~/Library/Logs/outlineSync`.

- **Linux**: `outline-sync systemd install` writes `~/.config/systemd/user/outlineSync.service` from the shipped template with this machine's real paths, reloads systemd, and starts the service now and at login (a service that was already active is restarted instead). It then enables linger, so the service keeps running after logout; without the privileges for that it prints the `sudo` command to run — without linger the service stops at logout. `systemd uninstall` stops the service and removes the unit file. Service output is in `journalctl --user -u outlineSync.service`.

  The command refuses, with the reason and the way out, when the machine has no systemctl at all (Alpine, Devuan, Void and similar run other init systems), when systemd is installed but not the init system (a plain container, WSL without `[boot] systemd=true` in `/etc/wsl.conf`), or when the user manager cannot be reached from the shell (log in again over ssh, or run `sudo systemctl --user -M <user>@.host status outlineSync.service`). In those cases run `outline-sync start` in the foreground, or use the machine's own service tools.

Prefer to place the files by hand? Two ready-to-adapt examples are in [`deploy/`](deploy/). Both start the app in its own folder, so `.env` and a relative `sync.rootDir` are found.

- **macOS, launchd**: copy [`deploy/launchd/dev.moda20.outlineSync.plist.example`](deploy/launchd/dev.moda20.outlineSync.plist.example) to `~/Library/LaunchAgents/dev.moda20.outlineSync.plist`, replace `USER` with your account name, then:

  ```sh
  launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/dev.moda20.outlineSync.plist
  launchctl bootout "gui/$(id -u)/dev.moda20.outlineSync"   # stop and unload
  ```

  It starts at login and is restarted after a crash; a clean stop stays stopped. Whatever launchd itself prints goes to `~/Library/Logs/outlineSync.launchd.*.log`; the app's own log is in `~/Library/Logs/outlineSync`. This is the same file `menubar install` writes, under the same label: use one or the other, not both.

- **Linux, systemd (user service)**: copy [`deploy/systemd/outlineSync.service.example`](deploy/systemd/outlineSync.service.example) to `~/.config/systemd/user/outlineSync.service`, adjust the paths, and put the secrets one per line in `~/outlineSync/.env` beside `config.yaml` (`chmod 600`) — the same `.env` the app reads in the foreground. This is the file `systemd install` writes with the real paths filled in:

  ```sh
  systemctl --user daemon-reload
  systemctl --user enable --now outlineSync.service
  loginctl enable-linger "$USER"     # keep it running after logout
  ```

  The unit makes the file system read-only except for the folders the app writes to. Run `doctor` once first: it creates them. If `sync.rootDir` points somewhere else than `./docs`, change `ReadWritePaths` in the unit to match, or the service does not start. Service output is in `journalctl --user -u outlineSync.service`.

## Docker

A prebuilt image is published on the GitHub Container Registry: `ghcr.io/moda20/outlinesync`, for `linux/amd64` and `linux/arm64`, tagged with the release's version (for example `ghcr.io/moda20/outlinesync:0.1.0`) and with `latest` — a pull needs no build. The repository holds the image's source and a hardened Compose example. Read [DOCKER.md](DOCKER.md) for the pull and the build, the walk-through, the volume layout and the one rule that trips everyone: paths inside `config.yaml` are paths inside the container.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. For `sync`: finished, with or without files to change. |
| `1` | A runtime failure: Outline could not be reached or refused, a target could not be synced, `doctor` found a `FAIL`, `status` has nothing to show yet, `reload` found no running daemon or got no confirmation, a usage error such as an unknown option or a bad `--url`. |
| `2` | The config file: missing, unreadable, invalid YAML, an unknown key, a missing variable, a value out of range. |

On `1` and `2` the reason is one line on stderr. `start` stops with `0` on `SIGTERM` and `SIGINT`.

## Troubleshooting

Start with `doctor`; add `--online` once the app can reach Outline.

| Symptom | Cause and fix |
|---|---|
| `webhook register` says `server.host is "0.0.0.0", which names every interface, not one address Outline can POST to` | Inside a container keep 0.0.0.0 and pass the machine's reachable address with `--url`. Otherwise set `server.host` to this machine's reachable address, such as its LAN IP. |
| `warning: server.host is 127.0.0.1, which only this machine can reach` | Outline's server cannot POST to your loopback address. Use the LAN address, or list it in `ALLOWED_PRIVATE_IP_ADDRESSES` on a self-hosted Outline. |
| `webhook register` fails with an authentication error | Managing webhooks needs an API key of an admin, with the `webhookSubscriptions` scopes. |
| `Outline refused to create the webhook (HTTP ...)` | On Outline Cloud the URL must be `https://`, and a workspace has at most 10 webhooks. |
| Files change only every few minutes | The target is a personal collection, which sends no webhooks, or the webhook is disabled. Check Settings > Webhooks and its delivery log. |
| `doctor --online`: `FAIL webhook` | No webhook points at this app's address. Run `webhook register`. When the webhook was registered with `--url` (a container, a reverse proxy), the check still compares with the address made from the config, such as the container's own `0.0.0.0`, and fails by design; trust Outline's delivery log instead. |
| `doctor --online`: `FAIL clock` | This machine's clock differs from Outline's by more than `server.signatureMaxAgeMs`. Correct the clock. |
| `FAIL port another service is listening` | The port is taken. Change `server.port` (and the webhook address). |
| `another copy of this app is already running` | `sync` was run while `start` runs, or two instances share a database. Stop one. |
| `FAIL sync folder cannot write` | The folder is read-only or owned by another user. Under systemd, add it to `ReadWritePaths`. |
| `FAIL data folder cannot write /data (EROFS)` | A one-off container command was run without the service's volumes. Use `docker compose run`. |
| `exit 2`, `... is ${OUTLINE_API_KEY}, but that environment variable is not set or is empty` | The variable is missing where the app starts. For a service, check its working folder or environment file. |
| `config file not found` | There is no `config.yaml` in the folder the app starts in. Copy `config.example.yaml` or point `--config` at it. |
| `reload` says `no running daemon for this config` | Nothing runs for this config. Start the daemon (`start`, `menubar install` or `systemd install`); a one-shot `sync` picks the file up on its own. |
| `reload` says the daemon did not confirm the reload within 15 s | The daemon got the signal but did not answer. Look at its log, whose path `status` shows: a config that does not validate is logged there and the old one keeps running. |
| `status` prints `changed since the daemon fully applied it` | The daemon still runs the old config. Run `outline-sync reload`; fields that cannot apply live need a restart. |
| `systemd install` says `this machine has no systemctl` | The machine runs another init system (Alpine, Devuan, Void and similar). Run `outline-sync start` in the foreground, or use that init system's own service tools. |
| `systemd install` says systemd `is not the init system of this machine` | A plain container, or WSL without `[boot] systemd=true` in `/etc/wsl.conf`. Enable systemd there, or run `outline-sync start` in the foreground. |
| `systemd install` says the user manager `could not be reached from this shell` | The shell has no user manager; it needs a real login session. Log in again over ssh, or run `sudo systemctl --user -M <user>@.host status outlineSync.service`. |
| In the menu bar, `Start outlineSync` is greyed out | Greyed out while the daemon runs, by design. A Start that fails, or menu items missing the daemon controls, mean the background service is not installed: run `outline-sync menubar install` again (without `--no-daemon`). |

## Development

Running from a repository clone needs [Bun](https://bun.sh) 1.4 or later to install and build: `bun install`, then `bun run build`. In the repository root, copy `config.example.yaml` to `config.yaml` and `.env.example` to `.env`. After the build, run every command as `./dist/index.js <command>` from the repository root, or as `bun ./dist/index.js <command>`.
