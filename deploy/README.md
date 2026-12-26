# Running the M1 container

M1 serves one viewer on a **trusted private network** over plain
HTTP. Plain HTTP has no transport encryption: don't forward the port to the
internet. Remote access with HTTPS is later work (spec §6.6).

## 1. Folders and permissions

The container runs as `PUID:PGID` (default `1000:1000`), never as root, and
never changes ownership of your files.

| Folder | Mounted at | Needs |
|---|---|---|
| `CONFIG_DIR` (default `./config`) | `/config` | **owned by** `PUID:PGID`, mode 0700. Holds `m1.json`, `lisimflix.db` and `backups/` |
| `MEDIA_DIR` | `/media` (read-only) | **readable** by `PUID:PGID`; it is never written |

```sh
mkdir -p config && sudo chown 1000:1000 config && chmod 700 config
```

`m1.json`, the database and every snapshot are created 0600. They hold the
password hash and the CSRF key: keep `CONFIG_DIR` private, and treat copies of
`backups/` as sensitive.

## 2. Build the image

```sh
make image          # tags lisimflix:m1
```

## 3. Provision the viewer and movie (`init`)

Generate the probe record for the movie (see `testdata/media/README.md` for
the M1 test movie), then run `init` once. The password is read from a private
file through stdin, never typed on the command line, so it stays out of shell
history. Put the password on two lines (the same password twice) in a file only you
can read, for example `umask 077 && nano pwfile`, then:

```sh
MEDIA_DIR=/path/to/media docker compose -f deploy/compose.m1.yml run --rm -T lisimflix \
  init --config /config/m1.json --origin http://192.168.1.20:8420 \
       --media-root /media --movie "Movies/tears_of_steel_1080p.mp4" \
       --probe-json /media/tears_of_steel_1080p.probe.json --username viewer < pwfile
rm pwfile
```

`--origin` is the address browsers use, with the **host** port: compose
publishes `LISIMFLIX_PORT` (default 8420) to the app's fixed 8420 inside the
container, so keep `init`'s `--listen` at its default. `init` refuses to
overwrite an existing config. Passwords are 12–1024 bytes.

**IPv4 only.** The compose file publishes the port on IPv4 only. With Docker's
default publishing, IPv6 clients reach the app through Docker's userland proxy,
so the app sees the Docker bridge gateway instead of the client. Every IPv6
client would then share one sign-in rate limit and one password-check slot. If
you need IPv6, run with `network_mode: host` instead (then remove `ports:`; the
app listens on `--listen`, port 8420 by default). Clients that connect by name
still work: they fall back to IPv4.

## 4. Run

```sh
MEDIA_DIR=/path/to/media TZ=Australia/Brisbane docker compose -f deploy/compose.m1.yml up -d
```

- **Health:** the image's `HEALTHCHECK` runs `lisimflix healthcheck`.
  `/health/ready` is 503 until the database is migrated and the movie is present
  and unchanged since `init`. If the movie is deleted or moved later, the server keeps
  running and reports not-ready (and playback says the movie is unavailable)
  until it's back; it no longer refuses to start.
- **Backups:** a snapshot is taken before any migration of an existing
  database, and nightly at 03:00 in `TZ` (UTC if unset); 7 nightly ones are
  kept. For one now: `docker compose -f deploy/compose.m1.yml exec lisimflix lisimflix backup-now`.
  Copy `backups/` to a second location yourself (spec §11.3).
- **Stop:** `docker compose down` gives the 15-second grace period; open
  streams are cut and the database is closed cleanly.
- **Logs:** the server writes JSON lines to stderr (`docker compose -f deploy/compose.m1.yml logs`):
  sign-in results, session ends, playback starts and ends, source errors, and requests that
  ended in an error, each with a `request_id` that matches the response's `X-Request-Id`.
  Health checks aren't logged per request; a `health.ready` line, with the reason,
  appears when readiness changes.
  Passwords, cookies, CSRF tokens, content grants and query strings are never logged.
  The compose file keeps at most 3 log files of 10 MB each, so a password-guessing run or a
  network scanner can't fill the disk. Running the image another way? Set your own rotation:
  Docker keeps container logs forever by default.
- **Newer database:** if the log says the database is newer than this version,
  start the matching image. M1 has no restore command yet (admin restore is later
  work, spec §11.3), so keep the newer image rather than copying snapshot files by hand.

## 5. Libraries

Add a library with a folder inside the media root (repeat `--folder` for more):

```sh
docker compose -f deploy/compose.m1.yml exec lisimflix \
  lisimflix library add --name Movies --type movies --folder Movies
docker compose -f deploy/compose.m1.yml exec lisimflix lisimflix library list
```

`--type` is `movies`, `tv` or `anime`. `library list` shows each folder's state and its last
good scan. A running server starts scanning a new library within a minute. Browse and play
libraries in the web app: it opens on a home page with your libraries, then each title's
detail page and player.

- **Upgrading from M1:** the old single-movie player now appears only when storage is
  unavailable. To keep watching the M1 movie, add a library whose folder contains it
  (`lisimflix library add …`).

- **What it does:** the server watches library folders for changes, rescans every folder every
  6 hours, and probes new files with ffprobe once they've been unchanged for 30 seconds. It
  never writes to the media.
- **Watch limit:** each library folder and subfolder needs one inotify watch. If the log shows
  `library.watch` with `"state":"limited"`, raise `fs.inotify.max_user_watches` on the host
  (e.g. `sysctl fs.inotify.max_user_watches=524288`, made permanent in `/etc/sysctl.d/`). The
  6-hourly scan still finds changes meanwhile.
- **Network and pooled mounts:** changes made on another machine to an SMB or NFS share, or
  below Unraid's `/mnt/user`, may not raise events. The 6-hourly scan picks them up.
- **Offline disks:** an unmounted or empty library folder is shown as `offline`, and nothing in
  it is marked missing. It's rescanned within a minute of coming back.
- **Logs:** `library.scan` (each scan, with its counts), `library.probe` (each probe turn) and
  `library.watch` (a lost or limited watch, or dropped events) lines.

## 6. Sonarr and Radarr (optional)

Connect Sonarr or Radarr so an import is scanned at once, without waiting for the file watcher:

```sh
docker compose -f deploy/compose.m1.yml exec lisimflix \
  lisimflix hook add --name sonarr --kind sonarr --folder TV --map /tv=TV
```

`--folder` is a library folder, as given to `library add`. `--map REMOTE=LOCAL` says where the
same folder is: Sonarr's root folder as Sonarr sees it, then that folder as given to
`library add` (inside the media root). Repeat `--map` or `--folder` for more. Use `--kind radarr`
for Radarr.

1. Run the command above. It prints the exact settings and the password, once.
2. In Sonarr (Settings → Connect → +) choose Webhook, paste the printed URL, username and
   password, set the method to POST, tick the triggers listed (including the "File Delete For Upgrade" one, which
   sends the replaced file's delete), and press Test.
3. `lisimflix hook receipts --name sonarr` shows each notification and why one was rejected.

- **Reachability:** Sonarr and Radarr must be able to reach the printed URL: the same Docker
  network, or the host's address. The URL comes from `publicOrigin` in the config.
- **Headers:** don't override `User-Agent` in the webhook's custom headers; the version check
  reads it. Sonarr 4 or 5 and Radarr 5 or 6 are supported.
- **Revoking:** `lisimflix hook revoke --name sonarr` stops its token at once; `hook list` shows
  the state. To replace a leaked token, revoke the source, then run the same `hook add --name sonarr`
  again and paste the new password into Sonarr. The revoked source stays in `hook list`, and
  `hook receipts --name sonarr` still shows its receipts, the record of what the old token did.
- **Deleting the last item:** if the last item of a library folder is deleted, the folder shows
  as offline until it has content again.
- **Details:** events, responses and limits are in `docs/contracts/arr-webhook.md`.
