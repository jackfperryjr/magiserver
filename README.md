# Magiloom Server

The headless backend for L4NT3RN — the desktop app's `src/main` process, minus
Electron, exposed over WebSocket. It lets a **PWA** (or the desktop app in a future
"remote" mode) drive DragonRealms without installing anything locally, and it's
where **Lich runs remotely**.

> Extracted from the main repo as a copy. The desktop app is untouched and still
> works standalone. Move this folder to its own repo when ready.

## How it maps to the desktop app

| Desktop (`src/main`) | Here | Notes |
|---|---|---|
| `index.ts` IPC wiring | `src/session.ts` + `src/gateway.ts` | `ipcMain.handle` → `invoke`; `webContents.send` → `event` |
| `game-connection.ts`, `lich-manager.ts`, `sge-auth.ts`, `settings-store.ts`, `cmd-*.ts`, `broadcast-bus.ts`, `map-store.ts`, `log-store.ts`, `avatar-service.ts`, `portrait-service.ts` | `src/lib/*` | **Copied verbatim** — all were already Electron-free |
| `safeStorage` password crypto | `src/crypto.ts` | AES-256-GCM keyed by `MAGILOOM_SECRET` |
| Windows / dialogs / updater | dropped | client-side concerns on the web build |
| desktop toast/desktop notifications | `src/push.ts` + `src/trigger-engine.ts` | server evaluates alert rules → Web Push |
| (new) per-user data isolation | `src/user-context.ts` | one dir per user; scales to many users |
| (new) multi-Lich (headless) | `src/lich-manager.ts` `spawnHeadless` + `src/port-allocator.ts` | each session runs Lich `--login --headless=PORT` on its own detachable port |

Each connected client gets its own `Session` (its own game socket + Lich + script
engine + trigger engine), exactly like one Electron window.

### Data model (multi-user)

- **Per user** (`data/users/<id>/`): `settings.json` (accounts, passwords,
  characters), the multi-box `broadcast` bus, and logs. A user's phone + desktop
  share one in-memory store (no write race). Plain JSON, one small file per user —
  fine for hundreds of users; **no Postgres needed**.
- **Server-global**: the world **map** is one shared DB (community map, like the
  desktop's shared map DB), and Lich frontend **ports** come from a shared pool
  (`port-allocator.ts`). Each Lich runs **headless** (`--login <Char>
  --headless=<port>`): Lich self-authenticates from a per-user `entry.yaml`, owns
  the game connection, and exposes a private detachable port the session attaches
  to — so many characters run Lich concurrently, each on its own port (no more
  fighting over Lich's fixed 127.0.0.1:11024 frostbite listener). Set
  `MAGILOOM_LICH_FROSTBITE=1` to fall back to the old one-per-container path.
- **User identity**: by default the WS `?user=<device>` param picks the bucket and
  `?conn=<client>` keys the live session (a client-supplied hint). A session is kept
  alive while its DR connection is up (`MAGILOOM_SESSION_KEEPALIVE_MS`, default 2h)
  so a backgrounded/closed PWA keeps its character online, push keeps firing, and a
  reopen resumes the same session.
- **Accounts (`accounts.ts`)**: real per-user accounts (email + password), enabled
  with `MAGILOOM_ACCOUNTS_ENABLED=1` (the `/auth/*` routes + the gateway's account
  path). Two tiers:
  - **Signed in, any tier** → the DATA bucket is the account (`acct-<id>`), so
    settings + Lich profiles/custom scripts + avatars **sync across the user's
    devices** (upload a setup.yaml on a computer, use it on a phone). This is free.
  - The live SESSION is **always keyed per-connection** (`acct-<id>|conn`), signed in
    or not, so a second device/tab never steals the first's game stream.
  - **Paid tier** → `keepAlive`: the per-device session survives the app being
    backgrounded/closed (character stays online, push keeps firing). Free + anonymous
    get only the short grace, so their connection drops when they leave.
  - **Cross-device *watch*** (several clients viewing ONE running session) is NOT the
    account-only session key — that caused a stream-steal hijack. It needs multi-emit
    (broadcast events to every attached socket) + a session picker, and is a separate
    build. Deferred.

  Passwords are scrypt-hashed; tokens opaque + revocable; storage is `accounts.json`
  (no Postgres). No billing yet — `MAGILOOM_PRO_EMAILS="a@b.com,…"` grants the paid
  tier to listed emails for testing; `setTier(id,'paid')` is the hook a real billing
  webhook flips. The DESKTOP client never touches any of this (local + free).

### Server-side triggers → push

`trigger-engine.ts` evaluates each user's **notification rules** (`notifRules`)
against the game stream and calls `push.notify(payload, userId)` — so alerts fire
even when the PWA is closed (a closed page runs no JS, so the client can't).
Push subscriptions are keyed by `userId`, so only that user's devices are pinged.

It also pushes **conversation & mentions** (opt-in, `settings.push`): the raw
chunk still carries DR's `<preset id='speech|whisper|thought'>` tags, so the engine
classifies each line the same way the renderer does (quote heuristic filters exp
readouts, which reuse the `whisper` preset) and pushes whispers / room says /
thoughts / your-name mentions per the user's `push.{whisper,speech,thought,mention}`
toggles. Off by default. The service worker suppresses a push when a window is
focused so it never doubles the in-app toast; a small recent-text cache swallows
DR's duplicate chunks.
**Command** triggers (rules that send a game command) are OFF server-side by
default to avoid double-firing while the renderer still evaluates them; flip
`autoRunCommandTriggers` in `session.ts` once the thin client stops doing so.

### Daily rewards (login rewards + account inventory)

`rewards-cron.ts` runs at **03:00 America/Chicago** and does what the lootify repo's
GitHub Action (`elanthia-online/simu-rewards`) used to, plus a stock-take:

1. **Store reward.** Signs in to store.play.net and claims the subscription bonus
   (`lib/store-rewards.ts`, the same pages and checks simu-rewards used).
2. **Login reward, per character.** Lists the account's characters over eAccess
   (`lib/sge-auth.ts`, the same login players use) and logs each one in
   (`lib/reward-login.ts`), reading the reward off the welcome text.
3. **Inventory.** In that same login: `LOOK IN MY PORTAL` (an eddy's contents only
   show in INVENTORY LIST once the portal has been looked into), `INVENTORY LIST`,
   `VAULT STANDARD`. Each roundtime is waited out. The reports are read off the raw
   stream (`lib/holdings-capture.ts`, same items and depths as Lantern's own reader)
   and filed in the user's **account inventory**, exactly as if they had been typed.
4. `QUIT`, so the character leaves the game instead of standing link-dead.

A character **connected through this server right now is skipped**, because a second
login would take it over and boot the player (or an overnight Lich run). Characters
played from a desktop client aren't visible to the server, so they are not skipped.

**Each user sets it up in Lantern** (Settings → Daily rewards, web only): on/off, the
time (Central), the game, which DR accounts to include, and whether to take stock of
inventory. Only accounts with a **saved password** (Lantern saves it on each
successful sign-in, encrypted under `MAGILOOM_SECRET`) can be ticked, so nothing new
is stored. The tab
also shows the last run per character and has **Run now**. Settings live in
`users/<id>/rewards.json`, the last run in `rewards-status.json`.

Runs go through one queue, one user at a time. A day counts as done only when a run
*finishes*, so a restart mid-run is caught up on boot. Re-running is harmless, since a
claimed reward is a no-op the second time. `/admin` shows every user who has it on,
with their last run per character, and **Run now** runs them all. Failures go to
Discord.

| var | |
|---|---|
| `MAGILOOM_REWARDS_ENABLED` | `1` to offer it at all. Off: no tab in Lantern, nothing runs. |
| `MAGILOOM_REWARDS_TZ` | The zone users' times are in, default `America/Chicago`. |
| `MAGILOOM_REWARDS_CATCHUP_HOURS` | How late a missed run is still worth making, default `6`. |

`test-rewards.ts` covers the report reader, the reward lines, the store-page
extractors, when a run is due, and a whole login against a fake game server.
`test-daily-clock.ts` asserts the DST clock arithmetic the daily jobs share.

### Scheduled merges (Lich bumps and feature sets)

A merge to this repo redeploys the server and drops every game session, so merges
happen at an announced time: **02:00 Central**, an hour clear of the 03:00 rewards
run. `lich-update-cron.ts` polls for open PRs labelled `lich-update` (opened by
`lich-update-check.yml` after a smoke test) or `scheduled-merge` (feature sets, here
or in `MAGILOOM_SCHEDULED_MERGE_REPOS`, default `jackfperryjr/l4nt3rn`). Each gets
the first 02:00 at least 6 hours away; the web app shows a countdown banner for any
that touch this repo, and admins can **Hold** it there or on `/admin`.

**Paired PRs** merge in the same slot or not at all. A PR whose body has a line
`Merges with: owner/repo#N` (or `#N` for the same repo) is grouped with that PR (a
renamed repo's old name counts as its new one: `MAGILOOM_REPO_ALIASES`, `old=new,…`,
default `jackfperryjr/magiloom=jackfperryjr/l4nt3rn`). The
group takes the latest member's slot, and nothing in it merges if any member is held,
red, unmergeable, or open without the label. A referenced PR that is already merged
or closed doesn't block.

The server merges through the API with the GitHub App's token (squash, subject
`<title> (#N)`), not through a workflow: a merge made with a workflow's `GITHUB_TOKEN`
starts no other workflows, and Lantern's release runs on push to `main`.
`merge-window.yml` remains for merging one PR by hand. A missed slot moves to the
next night; a new commit or a released hold restarts the 6-hour notice.

#### GitHub App

`MAGILOOM_GITHUB_APP_ID` + `MAGILOOM_GITHUB_APP_KEY` (PEM, or base64 of it); the
server mints a fresh 1-hour installation token per call, so nothing needs rotating.
Install the App on **every watched repo** with Actions, Contents, Pull requests and
Issues: read and write, and Checks + Commit statuses: read. `MAGILOOM_GITHUB_TOKEN` (a
fine-grained PAT) is the fallback, and it cannot renew itself.

### Per-user Lich homes & file editing

Lich keeps per-character setup (`scripts/profiles/<Char>-setup.yaml`), personal
scripts (`scripts/custom/`), and a char-keyed SQLite DB (`data/lich.db3`). Sharing
one home across users would cross-contaminate settings and lock the DB, so each
user gets an isolated home at `data/users/<id>/lich/` (`lich-home.ts`). The
immutable Lich engine (`lib/`) and the ~234-script community library
(`scripts/*.lic`) come from the shared read-only base (`MAGILOOM_LICH_SHARED`,
baked at `/opt/lich`) and are **symlinked** into each home — no per-user copies.
Launch flags: `--login <Char> --headless=<port> --home=<user home> --lib=<shared>/lib
--scripts=<user home>/scripts`. The `--home` also holds `data/entry.yaml` — the
per-user saved login (0600, plaintext, jailed to that home) Lich reads to
self-authenticate headlessly.

Users manage their setup through the PWA (upload + in-app edit) via four channels,
**path-jailed** to their `profiles/` and `custom/` dirs only (the shared library
and everything else are read-only and unreachable):

| channel | args | does |
|---|---|---|
| `lich:list-files` | — | list files in profiles/ + custom/ |
| `lich:read-file`  | `rel` | read one file's text |
| `lich:write-file` | `rel`, `content` | create/overwrite (upload or edit) |
| `lich:delete-file`| `rel` | delete |

`rel` is e.g. `profiles/Caerla-setup.yaml`; anything resolving outside the two
editable dirs is rejected.

### Lich sandbox

Lich runs whatever Ruby a player gives it, so when the server runs as root on Linux
(Railway does) each account's Lich is fenced in (`lib/lich-sandbox.ts`):

- **Its own uid.** Allocated once per account (from 100000, kept in
  `data/lich-uids.json`). Its home is chowned to that uid and set to 0700. There is
  still ONE shared engine in `/opt/lich`, which these uids can read but not write.
- **A scrubbed environment.** Lich gets `PATH`, locale and the Ruby/Gem/Bundler
  variables, and nothing else: no `MAGILOOM_*`, no Railway secrets. Because it is a
  different uid, it also can't read `/proc/<server>/environ`.
- **Root-only server files.** The server sets umask 077 at boot and sweeps `/data` so
  its own files are 0600. `/data`, `/data/users` and `/data/users/<id>` are 0711,
  just enough for each uid to reach its own home.
- **No symlink tricks.** Every server read, write or delete inside a home checks that
  the real path stays inside it (`realInside`), and writes use `O_NOFOLLOW`. That way a
  script can't swap `logs/` for a link to `/data` and read server files through the
  server.

**Kill switch:** set `MAGILOOM_LICH_ISOLATION=off` on Railway and redeploy (or
restart). Lich then runs exactly as before: as root, with the server's env. No
cleanup is needed in either direction. `/admin` → Security shows which mode is live.
CI proves the root-only parts in the real image (`sandbox-smoke.yml` →
`scripts/sandbox-smoke.js`).

**Known gap:** the uids share a network namespace, so a script can still connect to
another session's detachable-client port on 127.0.0.1. Closing that needs network
namespaces, which Railway doesn't grant.

`security-watch.ts` reports to the Discord webhook and to `/admin` → Security:
- bursts of failed admin, account, sync-token or server-token attempts
- a Lich that fails 3 times in 10 minutes for one account
- **orphaned Lich processes**: a sandbox-uid process whose account has no live Lich.
  It is reported on the first 5-minute sweep and killed on the next.

## Wire protocol

WebSocket at `/ws`, JSON envelopes mirroring Electron IPC:

```
client → server   { "t":"invoke", "id":1, "channel":"game:send", "args":["look"] }
server → client   { "t":"result", "id":1, "ok":true, "result":null }
server → client   { "t":"event",  "channel":"game:data", "args":["<stream ...>"] }
```

The renderer's WebSocket `dr.*` transport (the next step) maps each
`dr.game.send(x)` to an `invoke` and each `dr.game.onData(cb)` to the `game:data`
event — so the existing React app runs unchanged against this server.
