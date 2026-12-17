<p>
  <img src="assets/moisa-addon-icon-180.png" alt="Moisa addon logo" width="180" />
</p>

## Moisa – Stremio addon for TorrServer

Moisa is a small self-hosted Stremio addon that takes torrent stream
candidates from Torrentio and points playback at a TorrServer instance you
control. Playback uses your own TorrServer for buffering, metadata, and 4K
streaming.

This is the `Quad-Plex/moisa-addon` fork of
[peronecode/moisa-addon](https://github.com/peronecode/moisa-addon).

### Changes from upstream

- **Environment-only configuration.** Legacy `?config=` manifest payloads and
  per-request overrides are ignored. Configure the addon through environment
  variables or your service unit.
- **Zero runtime dependencies.** Built-in Node HTTP(S) replaces `axios` and
  `stremio-addon-sdk`; the addon requires Node 20+ and has a tiny Docker image.
  The default client is a keep-alive `http`/`https` transport, and the
  language/quality selector runs on precompiled regexes with per-result
  memoization.
- **Self-hosted only.** Cloud/serverless deployment files are not included.
- **TorrServer authentication is not implemented.** Use an unauthenticated
  TorrServer on an isolated/private network, or place an authenticated reverse
  proxy or tunnel in front of it. Do not expose TorrServer directly to the
  Internet.
- **Filename-based file resolution** for Torrentio's 0-based `fileIdx` vs
  TorrServer's 1-based, path-sorted file IDs, plus a bounded Torrentio cache
  with request coalescing.
- **Configurable stream selection:** language filtering/preference (default
  German before English), strict preferred-language fallback
  (`STREAM_LANGUAGE_FALLBACK_ONLY`), quality and seeder parsing, deterministic
  sorting, minimum-seeder filtering, optional per-resolution seeder floors
  (`STREAM_QUALITY_SEED_FLOORS`) and a heavy 4K-remux seeder threshold
  (`STREAM_HEAVY_REMUX_MIN_SEEDERS`) that demote low-seed heavy streams below
  healthy alternatives, and a capped result list (default 10).
- **Faster first playback and live swarm health:** after `/stream`, Moisa
  warms TorrServer metadata for the top selected candidate(s)
  (`STREAM_PREFETCH_COUNT`) and polls new metadata every 100 ms by default, so
  `/play` can resolve from a warm torrent instead of waiting for DHT/tracker
  metadata after the click. With `STREAM_PREFETCH_BYTES` set, it also fetches
  the first bytes of the top prefetched stream into TorrServer's cache after
  metadata arrives (a small bounded Range request), so the player's first
  Range request is served from cache instead of waiting for the first pieces
  from the swarm; byte warmup runs on its own bounded queue and never holds a
  metadata-prefetch slot. Prefetch/play checks also record whether metadata arrived
  and how many peers connected; confirmed dead no-peer swarms are removed from
  subsequent stream results so the next healthy candidate fills the slot.

### Features

- Fetches Torrentio stream candidates and returns Stremio `/play` proxy URLs.
- Resolves the exact video file in TorrServer via its `file_stats` metadata,
  avoiding subtitle/readme mix-ups in multi-file torrents. Resolved
  `file_stats` are cached per torrent hash for up to 60 seconds (bounded to
  200 entries) and reused across `/play`/prefetch lookups, including multiple
  filenames of a multi-episode pack; TorrServer errors/missing lookups
  invalidate the entry.
- Caches valid Torrentio responses in memory for 5 minutes by default, bounded
  by entry count (200), byte budget (32 MiB), and concurrent upstream requests
  (32 per process). Expired entries are served stale for up to 30 minutes while
  one background refresh runs (capped at 4 concurrent background refreshes and
  always reserving at least one foreground upstream slot); a failed refresh
  enters a 30-second per-title cooldown while stale data keeps being served.
  Concurrent requests for the same title are coalesced, and derived stream
  selection is memoized per cached candidate array.
- Reuses persistent HTTP(S) connections for Torrentio and TorrServer through a
  built-in keep-alive transport (gzip/deflate/brotli decoding, streaming byte
  limits, timeout aborts, redirect handling).
- Environment-only configuration: request parameters cannot override the
  TorrServer URL, Torrentio path prefix, stream language/ranking rules, or any
  other setting.
- Filters Torrentio candidates to German/English audio by default (German
  ranked ahead of English), parses seeders and quality from Torrentio metadata,
  sorts deterministically, and caps results to 10 by default. Subtitle-only
  markers and explicitly foreign-language releases are excluded; releases with
  no recognizable language marker are excluded by default and can be appended
  after known languages with `STREAM_ALLOW_UNKNOWN_LANGUAGES=true`.
- Rewrites each stream's Torrentio language-flag line to an explicit audio-only
  line derived from the same dub/audio detector used for filtering, e.g.
  `Audio: 🇩🇪 German / 🇬🇧 English` or `Audio: 🇬🇧 English`. Subtitle-only
  language flags are removed from that display line (release titles and other
  Torrentio metadata are kept), and streams with no recognizable audio
  evidence show `Audio: ❓ Unknown`.
- Prefetches metadata for the top `STREAM_PREFETCH_COUNT` selected streams
  asynchronously (default `1`, set `0` to disable; skipped for `HEAD`, bounded
  to 2 concurrent prefetch tasks and a 64-entry queue; duplicate queued/active
  keys are coalesced and stale queued entries are dropped). When
  `STREAM_PREFETCH_BYTES` is non-zero, the same background task sends a bounded
  server-to-server Range request for the first bytes of the top selected stream
  to internal TorrServer after metadata resolves, warming the initial pieces
  for the player's click; warmups have their own bounded queue/concurrency and
  do not occupy metadata prefetch slots. Live metadata/peer results are retained for 5 minutes: a single metadata timeout is
  inconclusive and never overrides a healthy result; two consecutive metadata
  timeouts with no connected peers mark a swarm unhealthy and remove it from
  subsequent `/stream` results, backfilling from the next eligible candidate
  (including German streams, so dead German entries do not take slots or block
  English fallback). Coalesced prefetch/`/play` callers sharing one lookup
  apply only one health update. Connected peers clear a previous dead latch,
  and errors are logged at debug level and never delay or fail `/stream`;
  repeated prefetch requests for the same hash/filename are deduplicated for
  20 seconds.
- Validates all inputs, enforces byte limits while reading responses, applies
  HTTP timeouts, streams static assets instead of buffering them, and serves
  assets only from the bundled `assets/` directory.
- Supports absolute `TORRSERVER_URL` values or root-relative paths such as
  `/ts`, which are resolved against the incoming request origin. This lets the
  same deployment serve a TV on the LAN and a desktop client through a
  loopback/reverse proxy without mixed-content or host-mismatch redirects.

### Requirements

- Node.js **20 or newer** (current host compatibility; Node 22/24 LTS
  recommended) or Docker
- A reachable TorrServer instance
- Outbound HTTPS access to Torrentio from the Moisa host (direct egress; the
  built-in keep-alive transport, like Node's native `fetch`, does not honor
  `HTTP_PROXY`/`HTTPS_PROXY`)

### Configuration

Moisa is configured with environment variables. It does **not** load `.env`
files automatically; use your shell, systemd unit, container runtime, or
`docker compose` to pass them. See [`.env.example`](.env.example).

| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `0.0.0.0` | HTTP listen address |
| `PORT` | `8080` | HTTP listen port (`1-65535`) |
| `TORRENTIO_BASE` | `https://torrentio.strem.fun` | Torrentio service base URL (http/https) |
| `TORRENTIO_PATH_PREFIX` | `qualityfilter=threed,480p,scr,cam,unknown` | Torrentio path/filter prefix; empty string disables it |
| `TORRENTIO_TIMEOUT_MS` | `25000` | Torrentio request timeout (`100-120000`) |
| `TORRENTIO_CACHE_TTL_MS` | `300000` | Torrentio result cache TTL in ms; `0` disables caching (`0-3600000`) |
| `TORRENTIO_CACHE_MAX_ENTRIES` | `200` | Maximum cached Torrentio entries (`1-10000`) |
| `TORRENTIO_CACHE_MAX_BYTES` | `33554432` | Maximum total cached Torrentio JSON bytes (`1024-268435456`) |
| `TORRSERVER_URL` | `http://127.0.0.1:8090` | TorrServer URL returned to Stremio in `/play` redirects; absolute URL or root-relative path like `/ts` resolved per request |
| `TORRSERVER_INTERNAL_URL` | `http://127.0.0.1:8090` | TorrServer API URL called by Moisa to resolve file IDs (must be reachable from Moisa) |
| `TORRSERVER_POLL_INTERVAL_MS` | `100` | Poll interval while waiting for TorrServer metadata after adding a torrent (`25-5000`) |
| `SELF_BASE_URL` | request `Host` | Optional public base URL for manifest logo and generated `/play` links (e.g. behind a path prefix) |
| `STREAM_LANGUAGES` | `ger,eng` | Ordered language preference; streams must contain at least one of these audio languages, and the first matching language is always preferred over later ones. Aliases like `german`, `de`, `english`, `en` are accepted and normalized to `ger`/`eng`. |
| `STREAM_ALLOW_UNKNOWN_LANGUAGES` | `false` | Whether candidates with no language evidence are included after known languages (explicitly foreign-language candidates are still excluded) |
| `STREAM_LANGUAGE_FALLBACK_ONLY` | `false` | When `true`, lower-priority languages are only returned if no higher-priority language has candidates left after filtering (e.g. German-only unless no German stream survives, then English as fallback). When `false`, lower-priority languages fill remaining result slots up to `STREAM_MAX_RESULTS`. |
| `STREAM_MIN_SEEDERS` | `0` | Minimum parsed seeder count required to include a stream (`0-1000000000`) |
| `STREAM_QUALITY_SEED_FLOORS` | empty (disabled) | Optional comma-separated `<resolution>:<minimumSeeders>` floors, e.g. `2160:5,1440:3,1080:2,720:1` (aliases: `2160`/`2160p`/`4k`/`uhd`, `1440`/`1440p`, `1080`/`1080p`, `720`/`720p`, `sd`/`480`/`480p`, `unknown`/`other`). Candidates below their tier's floor are demoted below healthy streams in the same language group, not dropped. |
| `STREAM_HEAVY_REMUX_MIN_SEEDERS` | `0` (disabled) | Optional seeder floor for 2160p REMUX/BDRemux sources, which are borderline on slower links. Below this count they are demoted below healthy lighter-source candidates in the same language group, not dropped (`0-1000000000`). |
| `STREAM_SORT_KEYS` | `quality,seeders` | Ordered sort keys within each language preference group; supported keys are `quality` and `seeders` (e.g. `seeders,quality` to prioritize healthy torrents first) |
| `STREAM_MAX_RESULTS` | `10` | Maximum streams returned per request (`1-100`); legacy `MAX_STREAMS` is accepted as an alias when `STREAM_MAX_RESULTS` is empty/unset (the bundled Compose file forwards both) |
| `STREAM_PREFETCH_COUNT` | `1` | Number of top selected streams whose torrent metadata is warmed in TorrServer after `/stream` returns (`0-10`; `0` disables; never runs for `HEAD`) |
| `STREAM_PREFETCH_BYTES` | `0` | After metadata resolves for the top prefetched stream, fetch up to this many initial bytes from TorrServer into its cache in the background (`0` disables, max `16777216`; warmup is capped at 5 s after metadata resolves; byte warmup applies only to the top selected stream) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent` |

`TORRSERVER_URL` is sent to the Stremio client, while
`TORRSERVER_INTERNAL_URL` is only used by the Moisa process. With Docker
Compose, the internal URL usually points at the `torrserver` service name while
the public URL must be reachable from the TV/computer running Stremio. A
root-relative public URL such as `/ts` works when TorrServer streaming and
Moisa are exposed on the same reverse-proxy origin (for example Caddy routes
`/ts/stream/*` to TorrServer and the addon routes to Moisa).

### Stream selection

Stream selection is deterministic and language-first. By default:

1. Only streams advertising German or English audio are kept; subtitle-only
   markers such as `Sub (Rus Eng Deu Heb)` and `Multi Subs / 🇩🇪` do not count
   as audio languages. Multi/Dual Audio flags count as audio languages, so a
   release with both German and English tracks lands in the preferred German
   group. Candidates with no recognizable language are excluded unless
   `STREAM_ALLOW_UNKNOWN_LANGUAGES=true`; explicitly foreign-language releases
   without German/English remain excluded.
2. Groups follow `STREAM_LANGUAGES` order (`ger` before `eng` by default).
   Streams containing the first preferred language, even when they also contain
   English or other tracks, rank ahead of streams that only contain later
   languages. By default lower-priority languages fill remaining slots (up to
   the result cap) when fewer preferred-language streams exist; set
   `STREAM_LANGUAGE_FALLBACK_ONLY=true` to return only the first language group
   that has candidates after filtering — e.g. only German streams whenever any
   German stream survives `STREAM_MIN_SEEDERS` and health filtering, with
   English appearing only as a fallback when no live German candidate remains.
   Unknown languages (when `STREAM_ALLOW_UNKNOWN_LANGUAGES=true`) follow the
   same fallback-only rule. Confirmed dead streams are removed before this
   choice, so dead German entries never block English fallback.
3. Within a language group, `STREAM_SORT_KEYS` controls sorting. `quality`
   ranks resolution (4K/2160p > 1440p > 1080p > 720p > SD), then source
   (REMUX > BluRay > WEB > HDTV/DVD) and HDR/Dolby Vision; `seeders` uses the
   `👤 N` count from Torrentio metadata (missing counts as `0`). Default is
   `quality,seeders`; set `seeders,quality` to prioritize healthy torrents.
4. Confirmed dead swarms (two consecutive no-peer metadata timeouts in the
   recent health check) are excluded from results entirely, and the next
   eligible candidate backfills the slot. Within each language group, remaining
   candidates are ordered by health/source tier: healthy streams first, then
   low-seed 2160p REMUX/BDRemux sources below
   `STREAM_HEAVY_REMUX_MIN_SEEDERS`, then streams below their configured
   `STREAM_QUALITY_SEED_FLOORS` tier floor. These floors only demote; they
   never remove a candidate, so a low-seed heavy release can still appear lower
   down as a fallback. Example: `STREAM_QUALITY_SEED_FLOORS=2160:5,1440:3,1080:2,720:1`
   lets a healthy 1080p 50-seed stream outrank a 3-seed 2160p stream in the
   same language group; `STREAM_HEAVY_REMUX_MIN_SEEDERS=15` lets healthy
   2160p WEB/BDRip or 1080p streams outrank a 2160p REMUX with fewer than 15
   seeds. Language preference still comes first, so live German streams remain
   ahead of English ones.
5. Streams below `STREAM_MIN_SEEDERS` are dropped, then the list is capped to
   `STREAM_MAX_RESULTS` (default `10`). The cap is global after GER-first
   grouping, so if at least 10 German candidates qualify, no English candidates
   appear in the result list. The default seeder floor is `0`; a dead 2160p
   remux can therefore outrank a healthy 1080p stream — set
   `STREAM_MIN_SEEDERS=1` (or higher), configure
   `STREAM_QUALITY_SEED_FLOORS`, and/or use `STREAM_SORT_KEYS=seeders,quality`
   if you prefer playable results over strict quality-first ordering.

Language markers come from Torrentio's flags and release-title/filename tokens.
Subtitle clauses (`Sub (...)`, `Subs: ...`, `German.Subs`, `ENG SUB`,
`Multi Subs / …`, and similar forms) are never treated as audio languages.
Plain flags are trusted when corroborated by audio-language text, or when a
single plain flag is the only language evidence; multi-language plain flag rows
without audio text are treated as ambiguous. Untagged/ambiguous releases cannot
be verified as German/English, so they are omitted by default; set
`STREAM_ALLOW_UNKNOWN_LANGUAGES=true` to append them after known German/English
results (explicitly foreign-language releases stay excluded). Language-name
tokens in a movie's own title are a heuristic limitation (for example a film
whose title contains a language word).

### Behaviour and safety

- `/stream/:type/:id.json` asks Torrentio for candidates and returns stream
  entries whose URL points back to Moisa (`/play?...`). The redirect to
  TorrServer happens on playback. After a successful `GET /stream`, Moisa
  starts a background lookup/add (`POST /torrents` `get`/`add`, same resolver)
  for the top `STREAM_PREFETCH_COUNT` candidates so their metadata and peer
  handshakes start before the click; this only warms TorrServer metadata (no
  file/payload download or `preload`) and TorrServer drops idle torrents after
  its disconnect timeout. The prefetch is deduplicated per `infoHash:filename`
  for 20 s, does not block `/stream`, is skipped for `HEAD`, and errors are
  logged at debug level. Set `STREAM_PREFETCH_COUNT=0` to disable it.
- Prefetch and `/play` lookups also return TorrServer's peer/status fields
  (`active_peers`, `total_peers`, `connected_seeders`). Moisa records a
  bounded 5-minute health cache per `infoHash:filename`: successful metadata
  resolution marks the swarm healthy with its observed peer counts. A single
  metadata timeout is inconclusive: a healthy entry stays healthy (while
  counting the timeout), and a second consecutive no-peer timeout then marks it
  unhealthy; connected peers clear that dead latch. Coalesced prefetch/`/play`
  lookups apply one health update per underlying TorrServer lookup. Confirmed
  unhealthy candidates are removed from the next `/stream` response, with the
  next eligible candidate backfilling the result list (the selection cache is
  invalidated only when a candidate's unhealthy state changes), rather than
  trusting Torrentio's stale seeder count forever. Transport errors are not
  treated as dead swarms. Health entries expire after 5 minutes (so hidden dead
  entries can reappear after expiry and require two fresh timeouts again) and
  are capped at 300 entries.
- Torrentio's `fileIdx` is 0-based in the scraper's torrent order, while
  TorrServer exposes 1-based IDs sorted by path. On `/play`, Moisa calls
  `TORRSERVER_INTERNAL_URL` (`POST /torrents` with `action: "get"`/`"add"`),
  matches Torrentio's `behaviorHints.filename` against TorrServer `file_stats`
  video paths, and redirects with the matching ID. If metadata is not loaded
  yet, it polls an existing pending torrent or adds it only when genuinely
  missing, and re-adds it once if TorrServer drops it during polling. Polling
  starts at `TORRSERVER_POLL_INTERVAL_MS` (default 100 ms) and after the first
  1.5 seconds backs off to `max(2 × interval, 250 ms)` for up to 8 seconds
  total (bounded by the overall deadline). If the API is unavailable or
  metadata does not arrive in time it falls back to the old `fileIdx + 1` guess
  with a warning. Empty/plain-text 2xx TorrServer responses are tolerated;
  401/429/5xx responses fail fast to the fallback. After `/stream`, metadata
  for the top selected candidate(s) is prefetched in the background (see
  above) and `/play` coalesces with an in-flight prefetch for the same
  hash/filename; resolved `file_stats` are reused from a short per-hash cache
  without another API call.
- Subtitles and readme files are never chosen by exact filename matches; the
  fallback is the largest recognized video file, or the largest usable file if
  no recognized video extension exists.
- Request parameters cannot override the TorrServer URL, credentials, or
  Torrentio path prefix; configuration comes from the service environment only.
  InfoHashes, IMDb-style IDs, filenames, and numeric parameters are validated,
  and `/play` numeric fields are bounded.
- Stream URLs returned to Stremio use the request protocol (HTTP or HTTPS) and
  include the infoHash in query parameters. No magnet URI is sent to the
  client. Logs omit hashes and full upstream URLs.
- Caddy or another reverse proxy is recommended if you need authentication or
  want to restrict which endpoints are reachable from a LAN.
- The legacy `/api/moisa` path prefix is accepted and preserved in generated
  URLs; set `SELF_BASE_URL` when the public base differs from the incoming
  request `Host`/prefix.

Routes:

| Path | Method | Purpose |
|---|---|---|
| `/`, `/manifest.json` | GET/HEAD | Addon manifest |
| `/stream/:type/:id.json` | GET/HEAD | Stream resource |
| `/play` | GET/HEAD | Validate params, resolve TorrServer file ID, `302` redirect |
| `/config`, `/configure` | GET/HEAD | Install/configuration page |
| `/assets/*`, `/favicon.ico` | GET/HEAD, OPTIONS | Bundled static images only |

### Local usage (Node)

```bash
npm ci
TORRSERVER_URL=http://192.168.1.10:8090 \
TORRSERVER_INTERNAL_URL=http://192.168.1.10:8090 \
npm start
```

TorrServer must be reachable at `TORRSERVER_INTERNAL_URL`; Stremio clients must
be able to reach `TORRSERVER_URL`. The manifest is then at:

```text
http://127.0.0.1:8080/manifest.json
```

To load variables from a file, source it in your shell:

```bash
set -a
. ./.env
set +a
npm start
```

### Docker and Docker Compose

```bash
docker compose up -d --build
```

TorrServer is published on port `8090` and Moisa on `8080` by default. Pass
`TORRSERVER_URL` with an address the Stremio device can reach; the default
`http://127.0.0.1:8090` only works when Stremio runs on the Docker host itself:

```bash
TORRSERVER_URL=http://192.168.1.10:8090 docker compose up -d --build
```

The compose file forwards `TORRENTIO_BASE`, `TORRENTIO_PATH_PREFIX` (an
explicitly empty value stays empty), `TORRENTIO_TIMEOUT_MS`,
`TORRENTIO_CACHE_TTL_MS`, `TORRENTIO_CACHE_MAX_ENTRIES`,
`TORRENTIO_CACHE_MAX_BYTES`, `TORRSERVER_URL`,
`TORRSERVER_INTERNAL_URL` (defaults to `http://torrserver:8090`),
`TORRSERVER_POLL_INTERVAL_MS`, `SELF_BASE_URL`, `STREAM_LANGUAGES`,
`STREAM_ALLOW_UNKNOWN_LANGUAGES`, `STREAM_LANGUAGE_FALLBACK_ONLY`,
`STREAM_MIN_SEEDERS`, `STREAM_QUALITY_SEED_FLOORS`, `STREAM_SORT_KEYS`,
`STREAM_MAX_RESULTS` (plus legacy `MAX_STREAMS` when `STREAM_MAX_RESULTS` is
empty), `STREAM_PREFETCH_COUNT`, and `LOG_LEVEL`. The 30-minute stale window
for expired Torrentio cache entries is fixed; the TTL itself is controlled by
`TORRENTIO_CACHE_TTL_MS`.

A standalone image can also be built directly:

```bash
docker build -t moisa-addon .
docker run --rm -p 8080:8080 \
  -e TORRSERVER_URL=http://192.168.1.10:8090 \
  -e TORRSERVER_INTERNAL_URL=http://192.168.1.10:8090 \
  moisa-addon
```

The Dockerfile installs from the lockfile with `npm ci`, runs as the
unprivileged `node` user, and has a healthcheck against `/manifest.json` on
`127.0.0.1` (keep loopback in `HOST`, as the default `0.0.0.0` does, or adjust
the healthcheck if binding exclusively to another interface).

### Development

```bash
npm test
```

The test suite uses Node's built-in test runner and covers configuration
validation (including stream filters/ranking and prefetch/poll settings),
incremental response-size limits and timeouts, keep-alive connection reuse,
gzip/brotli decoding, redirects and aborted response reads, Torrentio
caching/coalescing/concurrency/byte budgets, language detection and
subtitle/audio disambiguation, quality/seeder parsing and selection plus
selection memoization and prefetch deduplication, TorrServer file-ID resolution
and error handling, `/play` redirects (absolute and root-relative TorrServer
URLs), path-prefixed and `SELF_BASE_URL` deployments, static assets, input
validation, server startup/shutdown, and HTTP error handling. GitHub Actions runs tests on Node 20, 22, and 24 plus
`docker compose config` and `docker build`.

Project layout:

```text
server.js                     Node HTTP server + graceful shutdown
src/config.js                 Environment parsing and validation
src/app.js                    Wires services, addon, and HTTP handler
src/addon/index.js            Manifest, stream handler, /play URL resolution
src/services/torrentio.js     Torrentio fetch + bounded TTL/LRU/byte cache
src/services/torrserver.js    TorrServer metadata lookup, deadline, file-id picking
src/services/streamSelector.js Language/quality/seeder filtering and ranking
src/http/handler.js           HTTP routes, streaming assets, validation, headers
src/http/configure.html       Configuration/install page
src/utils/http.js             Fetch JSON helper with timeout/byte limits
src/utils/keepaliveFetch.js   Zero-dependency keep-alive HTTP(S) fetch transport
src/utils/languages.js        Language aliases, flags, and token maps
src/utils/logger.js           Leveled console logger
src/utils/validation.js       Input validators
assets/                       Small PNG icons used by manifest/favicon/assets
test/                         Node test suite
```

### Flows

#### Direct Torrentio usage in Stremio

```mermaid
sequenceDiagram
    participant U as User
    participant S as Stremio
    participant T as Torrentio Addon (API)
    participant P as Stremio Stream Engine

    U->>S: Browses catalog and selects a title
    S-->>U: Shows available addon sources (e.g., Torrentio)
    U->>S: Selects Torrentio as stream source
    S->>T: GET /stream/{type}/{id}.json
    T-->>S: Returns stream list (magnet URLs, infoHash, fileIdx, etc.)
    U->>S: Starts playback for a chosen stream
    S->>P: Sends chosen magnet to internal torrent engine
    P-->>S: Starts video stream
```

#### Stremio using Moisa as a proxy to TorrServer

```mermaid
sequenceDiagram
    participant U as User
    participant S as Stremio
    participant M as Moisa Addon
    participant T as Torrentio Addon (API)
    participant R as TorrServer

    U->>S: Browses catalog and selects a title
    S->>M: GET /stream/{type}/{id}.json
    M->>T: GET /stream/{type}/{id}.json (cached)
    T-->>M: Returns stream candidates (infoHash, fileIdx, filename...)
    M-->>S: Returns stream list with /play?infoHash=... URLs
    U->>S: Starts playback for a chosen stream
    S->>M: GET /play?infoHash=...&filename=...&fileIndex=...
    M->>R: POST /torrents get/add; resolve file id by filename
    M-->>S: HTTP 302 to /stream/<name>?link=infoHash&index=<file id>&play
    S->>R: GET /stream/...
    R-->>S: Starts video stream
```

## Licence

MIT; see [LICENSE](LICENSE). Original project:
[peronecode/moisa-addon](https://github.com/peronecode/moisa-addon).
