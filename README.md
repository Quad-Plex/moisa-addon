<p>
  <img src="assets/moisa-addon-icon-180.png" alt="Moisa addon logo" width="180" />
</p>

## Moisa – Stremio addon for TorrServer

Moisa is a small self-hosted Stremio addon that takes torrent stream
candidates from Torrentio, Comet, optional MediaFusion and the optional Knaben
and TorrentGalaxy public torrent search sources and points playback at a
TorrServer instance you control. Playback uses your own TorrServer for buffering,
metadata, and 4K streaming.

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
- **Filename-based file resolution** for Torrentio's/Comet's 0-based `fileIdx`
  vs TorrServer's 1-based, path-sorted file IDs, plus bounded per-source caches
  with request coalescing.
- **Language verification:** provider flag catalogues such as
  `Dual Audio / <20 flags>` are not trusted as audio evidence, but long
  `Multi Audio / <flags>` catalogues on `MULTi` releases are accepted and
  probed; ffprobe also reads actual audio `language` tags (shown in the `Audio:`
  line, used to filter complete foreign mismatches, and to promote verified
  configured-language streams on later listings). Untagged releases of
  Cinemeta English/German-origin titles (US/UK/CA/AU/NZ/IE or DE/AT/CH/LI,
  including common aliases; other origins stay unknown) infer their original
  language from country metadata (`STREAM_INFER_ORIGINAL_LANGUAGE`), while
  foreign-origin untagged rows stay unknown. Movie-title words, bracketed
  codes (`[EN]`) and subtitle catalogues are separated from audio evidence, and
  movie rows whose release title shares no meaningful token with the Cinemeta
  name/originalName/aliases are dropped unless they advertise explicit audio
  in a configured `STREAM_LANGUAGES` language: those fully-localized titles
  (e.g. German `Die Verurteilten` for *The Shawshank Redemption*) are retained
  as demoted `titleMismatch` fallbacks within their language group instead of
  being lost when Cinemeta has no localized alias. Fail-open and configurable
  via `STREAM_TITLE_FILTER_ENABLED`.
- **Compact TV-friendly stream titles:** Stremio on Android TV shows only about
  five description lines. `formatStreamTitle` keeps the first release line,
  collapses all remaining metadata lines (Comet's emoji `📹`/`⭐`/`🏷️`/`💾`
  rows) into one long ` | `-separated line, and appends the Audio/Codec line
  last, so every stream uses at most three lines.
- **Source union and dedupe:** Torrentio, Comet, optional MediaFusion, Knaben
  and TorrentGalaxy are
  queried in parallel (failures of one do not block the others), merged in
  source order, and deduplicated by infoHash + normalized filename before
  selection (MediaFusion duplicates collapse onto Torrentio/Comet candidates
  with more reliable filenames, while MediaFusion-only multi-file torrents keep
  their distinct files). Movie rows are cross-checked against cached Cinemeta
  year/title metadata (year validation plus title/original/alias matching for
  all sources) to drop cross-mapped wrong films. Bilingual/localized titles keep Latin title tokens
  after a non-Latin prefix so e.g. Chinese+CJK titles with an embedded English
  release name are not falsely filtered. Comet rows whose title/filename carry
  conflicting wrong years are rejected by the year check instead of slipping
  through the single-year ±1 tolerance.
- **Optional MediaFusion third source:** `MEDIAFUSION_ENABLED=true` adds
  MediaFusion (`MEDIAFUSION_BASE` + encrypted user-data `MEDIAFUSION_PATH_PREFIX`,
  optional and fail-open). Torrent entries are normalized (description mapped
  to title, `🌐` language lines parsed by the existing detector, `📦` sizes and
  `👤` seeders parsed, trackers preserved). Because MediaFusion filenames are
  often the torrent display name and most rows duplicate Torrentio/Comet,
  MediaFusion duplicates with an existing infoHash are collapsed onto the
  earlier source's candidate (keeping its filename and merging trackers);
  MediaFusion contributes only torrents Torrentio/Comet lack. The public
  ElfHosted instance disables Direct P2P (`disabled_providers: ["p2p"]`), so
  the deployed config uses the P2P-enabled Midnight community instance.
- **Optional Knaben and TorrentGalaxy search sources:** `KNABEN_ENABLED=true`
  queries Knaben's public v2 search API by title (and series episode code) and
  maps hits with trackers, size and live seeder counts into Moisa candidates.
  `TORRENTGALAXY_ENABLED=true` queries TorrentGalaxy's HTML search (`tgok=1`
  cookie) by IMDb ID plus title+German for movies and title+episode+German for
  series, extracting magnets, sizes, seeders, categories and IMDb links. Both
  trim candidates to the requested movie/series identity (including exact
  series episode/title matching), preserve trackers, cache results, fail open
  when an upstream query errors, and are deduplicated onto earlier sources.
  They surface public German-dubbed / 5.1 movie releases (e.g. Downfall,
  The Furious, Das Boot) that Torrentio/Comet alone may miss. TorrentGalaxy
  IMDb-ID matches can mark a localized release's torrent hash as
  identity-verified, so a matching earlier row is not discarded by the title
  filter. Both sources are primary (awaited like Torrentio) and disabled by
  default; the Pi unit enables them with 8 s timeouts and 5 min caches.
- **Configurable stream selection:** candidates are ordered strictly by
  language group (`STREAM_LANGUAGES`, German before English by default), so
  every candidate in the preferred language precedes every later-language
  candidate. Within a language group, playback feasibility/quality comes next:
  incompatible video codecs (`STREAM_DEMOTE_VIDEO_CODECS`), unverified
  unknown-seed Comet rows, below-floor seed tiers
  (`STREAM_QUALITY_SEED_FLOORS`) and slow metadata swarms are demoted (never
  dropped) below healthy streams, then `STREAM_SORT_KEYS` (default
  `quality,seeders`; `seeders,quality` prioritizes reliable swarms). Optional
  bandwidth/remux demotions (`STREAM_MAX_BITRATE_MBPS`,
  `STREAM_SIZE_DEMOTION_GB`, `STREAM_HEAVY_REMUX_MIN_SEEDERS`) are available
  but disabled by default (0), so 4K remuxes are not demoted by size or
  bitrate. Also supports original-language inference for untagged releases
  (`STREAM_INFER_ORIGINAL_LANGUAGE`), strict preferred-language fallback
  (`STREAM_LANGUAGE_FALLBACK_ONLY`), minimum-seeder filtering and a capped
  result list (default 10).
- **Probed codec labels:** every listed stream is probed with ffprobe through
  TorrServer's loopback responsive stream endpoint (`?probe`) and the result is
  appended to the existing `Audio:` line (video codec, bit depth, resolution;
  audio codecs/layouts) and actual audio language tags replace inferred labels
  when present. Results are cached per hash+filename; metadata that is still
  downloading shows `Codec: probing` and retries on a short pending TTL instead
  of being cached as unavailable.
- **Free P2P readiness gate:** when `STREAM_READINESS_GATE_ENABLED=true`,
  `/stream` no longer returns a list of hopeful torrents that the user has to
  try and time out one by one. Moisa ranks all eligible candidates and probes
  in tiers: compatible normal encodes, then demoted-codec normal encodes
  (`STREAM_DEMOTE_VIDEO_CODECS`, AV1/VC-1), then heavy compatible remuxes, then
  heavy demoted remuxes. Up to `STREAM_READINESS_PROBE_COUNT` candidates race
  per tier (`4` on the Pi), failed slots are refilled from the same tier, and
  the next tier is only probed after the current one fails entirely. Probe
  priority uses log-compressed advertised seeders, strongly resolution-weighted
  quality, estimated bitrate and recently persisted readiness results, so a
  dead 480p DVDRip with inflated seeder counts cannot crowd out a healthy
  1080p/4K stream. Placeholder media metadata (parsed size under 1 MiB or
  estimated bitrate below 0.5 Mbps) is probed only in a lowest placeholder tier
  with unknown-bitrate priority, and a warmed file whose TorrServer-reported
  total size is still implausible is rejected instead of being marked ready.
  Trailer/sample/teaser rows and CAM/telecine releases are excluded from
  readiness probing, duplicate infoHashes share one probe slot, and the
  unknown-language fallback group is round-robined with the configured
  languages. A stream is ready **only**
  after TorrServer actually transfers the ready target (the
  `STREAM_READINESS_READY_BYTES` ceiling, default 4 MiB / Pi 8 MiB, or with
  `STREAM_READINESS_READY_SECONDS` a bitrate-derived 2 MiB..ceiling target)
  within `STREAM_READINESS_WAIT_MS` (Pi 30 s), short/truncated
  responses are rejected, and the post-first-byte rate is at least 85% of its
  estimated file bitrate (startup piece fill is excluded; the
  `STREAM_READINESS_MIN_BITRATE_MBPS` fallback floor applies when size/runtime
  metadata is missing or implausible). The gate returns up to
  `STREAM_READINESS_READY_RESULTS` verified streams in ranking order (Pi 3),
  waiting up to `STREAM_READINESS_PREFERRED_GRACE_MS` (default 8 s; Pi 4 s)
  while a higher-priority language candidate is still pending. With
  `STREAM_READINESS_COLLECT_MS` set (Pi 1.5 s), after the first ready stream the
  gate keeps refilling probes and collecting additional ready streams up to
  `STREAM_READINESS_READY_RESULTS` for that window instead of closing at the
  legacy 500 ms batch window; each probe's metadata lookup and warmup are capped
  by `STREAM_READINESS_METADATA_TIMEOUT_MS` (default 12 s; Pi 18 s to cover
  cold TorrServer metadata) and
  `STREAM_READINESS_WARM_TIMEOUT_MS` (default 20 s; Pi 15 s), so dead swarms
  free their slot and healthy candidates behind them can still be probed.
  Probes aborted because the gate closed are not marked slow. Cancelled metadata lookups receive an AbortSignal (stopping
  polling/fetch) and non-chosen probe torrents are best-effort dropped from
  TorrServer. If none qualifies the response is empty. Each returned stream has
  its first 8 MiB cached for an immediate `/play` click. A brief foreground
  codec probe (`STREAM_READINESS_CODEC_PROBE_WAIT_MS`, default 3 s; Pi 5 s)
  runs only on the gate-selected winner(s), so rows show actual labels such as
  `Video: HEVC 10-bit 3840x1600 · Audio codec: DTS 5.1, DTS 7.1`. Gate warmup
  requests carry `&warmup`; the patched Pi TorrServer caps their read-ahead to
  `TS_WARMUP_READAHEAD_MB=8` while keeping verified-piece semantics. Readiness
  health persists across restarts via `STREAM_READINESS_STATE_PATH` (atomic
  JSON temp+rename, TTL-pruned, max 300 entries). Candidate tracker lists from
  Torrentio/Comet (and Knaben/TorrentGalaxy magnet trackers) `sources` are passed to TorrServer as magnet `&tr=` entries
  when the source provides them. Comma-separated bracketed language lists such
  as Comet's `[ger, eng]` are parsed as audio evidence while hyphen pairs like
  `[ES-EN]` remain metadata. This mode bypasses the legacy background
  codec/prefetch queues; the legacy fast path below remains available with the
  gate disabled.
- **Accurate language and multi-audio detection:** Comet's trailing emoji-only
  language line (`🌎/🇩🇪`, `🌎/💃🏻/🇩🇪`, `🇩🇪`) is stripped during
  normalization because Comet/RTN misreads Spanish/Portuguese/French words like
  `de`/`la` (and title aliases) as German/Latino; Moisa detects audio from the
  release filename/title instead. Multi-file collection rows whose
  `behaviorHints.filename` carries a conflicting year or Part marker are
  rejected even when the title line matches (playback resolves by filename).
  Non-audio source tags such as `DEU Transfer` are ignored, and ffprobe audio
  parsing keeps up to 64 distinct codec/layout/language tracks so German audio
  late in a many-audio-track remux is still identified; probed labels show
  configured languages first and cap long lists with `(+N)`. After winner codec
  probing, ready streams are reordered using probe-confirmed audio languages.
- **Faster first playback and live swarm health (gate disabled):** after
  `/stream`, Moisa warms TorrServer metadata for the top selected candidate(s)
  (`STREAM_PREFETCH_COUNT`) and polls new metadata every 100 ms by default, so
  `/play` can resolve from a warm torrent instead of waiting for DHT/tracker
  metadata after the click. With `STREAM_PREFETCH_BYTES` set, it also fetches
  the first bytes of the top prefetched stream into TorrServer's cache after
  metadata arrives (a bounded Range request), so the player's first Range
  request is served from cache instead of waiting for the first pieces from
  the swarm; byte warmup runs on its own bounded queue, never holds a
  metadata-prefetch slot, and is bounded by
  `STREAM_PREFETCH_WARMUP_TIMEOUT_MS` (default 5 s; raise it with larger
  `STREAM_PREFETCH_BYTES` when slow swarms need time to finish a verified
  piece). Prefetch/play checks also record whether metadata arrived
  and how many peers connected; confirmed dead no-peer swarms are removed from
  subsequent stream results, slow-metadata swarms with connected peers are
  demoted after two timeouts, and a late background watcher keeps waiting for
  metadata and warms the top stream once it arrives.

### Features

- Fetches Torrentio, Comet, optional MediaFusion and the optional Knaben and TorrentGalaxy search sources in parallel, deduplicates them by infoHash + normalized filename (Torrentio wins exact duplicates; MediaFusion duplicates collapse onto earlier Torrentio/Comet candidates with more reliable filenames), validates movie year/title against cached Cinemeta metadata for all sources (year/identity filter rejects wrong-model IMDb IDs and conflicting Part/Partie sequel markers, disables ±1 tolerance when the expected title has a part marker, and applies to Torrentio rows as well as Comet; title/original/alias matching remains fail-open), and returns Stremio `/play` proxy URLs. Uppercase `DE`/`EN` prose inside all-caps titles and lone flags on French `MULTi VFF/VFQ/VOSTFR` releases no longer count as German/English audio; French markers classify the row as other-language when no explicit audio text exists. Comet rows without a seeder count are treated as unknown rather than zero; explicit zero-seeder rows still honor `STREAM_MIN_SEEDERS`.
- Resolves the exact video file in TorrServer via its `file_stats` metadata,
  avoiding subtitle/readme mix-ups in multi-file torrents. Resolved
  `file_stats` are cached per torrent hash for up to 60 seconds (bounded to
  200 entries) and reused across `/play`/prefetch lookups, including multiple
  filenames of a multi-episode pack; TorrServer errors/missing lookups
  invalidate the entry.
- Caches valid Torrentio, Comet and optional MediaFusion responses in memory for 5 minutes by default,
  each bounded by entry count, byte budget (32 MiB), and concurrent upstream
  requests (32 per process; Comet has its own cache/concurrency budget). Expired
  entries are served stale for up to 30 minutes while one background refresh
  runs (capped at 4 concurrent background refreshes and always reserving at
  least one foreground upstream slot); a failed refresh enters a 30-second
  per-title cooldown while stale data keeps being served. Concurrent requests
  for the same title are coalesced, a failing source does not block the other
  source, and derived stream selection is memoized per cached merged array.
  Knaben and TorrentGalaxy title-search results are cached in memory for 5
  minutes by default with their own entry-count, 8 MiB byte budget, and
  16-load concurrency cap; results produced without Cinemeta metadata or from
  only partially successful multi-query lookups are returned fail-open but not
  cached, so a transient metadata/upstream failure does not hide releases for
  the full TTL.
- Reuses persistent HTTP(S) connections for Torrentio, Comet, Cinemeta and
  TorrServer through a built-in keep-alive transport (gzip/deflate/brotli
  decoding, streaming byte limits, timeout aborts, redirect handling).
- Environment-only configuration: request parameters cannot override the
  TorrServer URL, Torrentio path prefix, stream language/ranking rules, or any
  other setting.
- Filters merged candidates from all sources to German/English audio by default (German
  ranked ahead of English), parses seeders, size and quality from source metadata,
  sorts deterministically, and caps results to 10 by default. Subtitle-only
  markers, inconsistent provider `Dual Audio / <many flags>` catalogues and
  explicitly foreign-language releases are excluded. Untagged releases of
  English/German-origin titles are classified by their inferred original
  language (`STREAM_INFER_ORIGINAL_LANGUAGE=true`); other releases with no
  recognizable language marker remain excluded by default and can be appended
  after known languages with `STREAM_ALLOW_UNKNOWN_LANGUAGES=true`. Movie rows
  whose release title does not resemble the Cinemeta title/original/aliases are
  dropped (fail-open, `STREAM_TITLE_FILTER_ENABLED`), except rows advertising
  explicit configured-language audio which are retained as demoted
  localized-title fallbacks. Once ffprobe reports
  actual audio languages, complete foreign tracks are filtered out, verified
  configured-language tracks are promoted, and the remaining list is backfilled
  from the next candidate.
- Rewrites each stream's source language-flag line to an explicit audio-only
  line derived from the same dub/audio detector used for filtering, e.g.
  `Audio: 🇩🇪 German / 🇬🇧 English` or `Audio: 🇬🇧 English`. Subtitle-only
  language flags and inconsistent `Dual Audio / <many flags>` catalogues are
  removed from that display line (release titles and other Torrentio metadata
  are kept), and streams with no recognizable audio evidence show
  `Audio: ❓ Unknown` (or `Audio: 🇬🇧 English (inferred)` when the original
  language is inferred for an untagged row). When `CODEC_PROBE_ENABLED=true`, actual ffprobe audio
  language tags override the inferred labels when present (e.g.
  `Audio: 🇵🇹 Portuguese / 🇫🇷 French`), and the line continues with the
  probed codecs, e.g. `Audio: 🇩🇪 German / 🇬🇧 English · Video: AV1 10-bit
  3840x2160 · Audio codec: Opus 7.1, Opus 5.1`, or `· Codec: probing` /
  `· Codec: unavailable` while/after probing.
- Prefetches metadata for the top `STREAM_PREFETCH_COUNT` selected streams
  asynchronously (default `1`, set `0` to disable; skipped for `HEAD`, bounded
  to 2 concurrent prefetch tasks and a 64-entry queue; duplicate queued/active
  keys are coalesced and stale queued entries are dropped). When
  `STREAM_PREFETCH_BYTES` is non-zero, the same background task sends a bounded
  server-to-server Range request for the first bytes of the top selected stream
  to internal TorrServer after metadata resolves, warming the initial pieces
  for the player's click; warmups have their own bounded queue/concurrency,
  do not occupy metadata prefetch slots, and abort after
  `STREAM_PREFETCH_WARMUP_TIMEOUT_MS`. Live metadata/peer results are retained
  for 5 minutes (confirmed dead swarms stay dead for 6 hours): a single
  metadata timeout is inconclusive and never overrides a healthy result; two
  consecutive metadata timeouts with no connected peers mark a swarm unhealthy
  and remove it from subsequent `/stream` results, backfilling from the next
  eligible candidate (including German streams, so dead German entries do not
  take slots or block English fallback). Codec probe metadata resolutions feed
  the same health cache, so an unseeded Comet row is filtered even when it is
  not the top prefetched stream or clicked via `/play`. Coalesced
  prefetch/`/play`/probe callers sharing one lookup apply only one health
  update. Connected peers clear a previous dead latch, and errors are logged at
  debug level and never delay or fail `/stream`; repeated prefetch requests for
  the same hash/filename are deduplicated for 20 seconds.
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
- Optional: `ffprobe` (part of ffmpeg) on the Moisa host when
  `CODEC_PROBE_ENABLED=true`; the deployed Pi unit uses `/usr/bin/ffprobe` and a
  TorrServer build with the loopback `?probe` responsive-stream patch. The
  stock `ghcr.io/yourok/torrserver:latest` Compose image and Moisa Docker image
  lack that patch/ffprobe, so codec probing is disabled in Compose by default.
- Outbound HTTPS access to Torrentio, Comet, Cinemeta and (when enabled)
  Knaben and TorrentGalaxy from the Moisa host (direct egress; the built-in
  keep-alive transport, like Node's native `fetch`, does not honor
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
| `COMET_ENABLED` | `true` | Enable the Comet torrent source alongside Torrentio |
| `COMET_BASE` | `https://comet.feels.legal` | Comet service base URL (http/https) |
| `COMET_PATH_PREFIX` | empty | Optional Comet path/config prefix; empty disables it |
| `COMET_TIMEOUT_MS` | `8000` | Comet request timeout (`100-120000`) |
| `COMET_CACHE_TTL_MS` | `300000` | Comet result cache TTL in ms; `0` disables caching (`0-3600000`) |
| `COMET_CACHE_MAX_ENTRIES` | `100` | Maximum cached Comet entries (`1-10000`) |
| `COMET_CACHE_MAX_BYTES` | `33554432` | Maximum total cached Comet JSON bytes (`1024-268435456`) |
| `MEDIAFUSION_ENABLED` | `false` | Enable the optional MediaFusion torrent source alongside Torrentio/Comet; the Pi unit sets `true` with the Midnight P2P-enabled instance; Knaben and TorrentGalaxy are separate optional sources |
| `MEDIAFUSION_BASE` | `https://mediafusionfortheweebs.midnightignite.me` | MediaFusion base URL (http/https); the public ElfHosted instance disables Direct P2P |
| `MEDIAFUSION_PATH_PREFIX` | empty | Encrypted MediaFusion user-data config path generated with `POST /encrypt-user-data` (P2P-only config, no credentials) |
| `MEDIAFUSION_TIMEOUT_MS` | `10000` | MediaFusion request timeout (`100-120000`) |
| `MEDIAFUSION_CACHE_TTL_MS` | `300000` | MediaFusion result cache TTL in ms; `0` disables caching (`0-3600000`) |
| `MEDIAFUSION_CACHE_MAX_ENTRIES` | `100` | Maximum cached MediaFusion entries (`1-10000`) |
| `MEDIAFUSION_CACHE_MAX_BYTES` | `33554432` | Maximum total cached MediaFusion JSON bytes (`1024-268435456`) |
| `KNABEN_ENABLED` | `false` | Enable the optional Knaben public torrent search source (v2 API); the Pi unit sets `true` |
| `KNABEN_BASE` | `https://api.knaben.org` | Knaben API base URL (http/https) |
| `KNABEN_TIMEOUT_MS` | `8000` | Knaben query timeout (`100-120000`) |
| `KNABEN_CACHE_TTL_MS` | `300000` | Knaben result cache TTL in ms; `0` disables caching (`0-3600000`) |
| `KNABEN_CACHE_MAX_ENTRIES` | `100` | Maximum cached Knaben entries (`1-10000`) |
| `TORRENTGALAXY_ENABLED` | `false` | Enable the optional TorrentGalaxy HTML search source; the Pi unit sets `true` |
| `TORRENTGALAXY_BASE` | `https://torrentgalaxy.one` | TorrentGalaxy base URL (http/https) |
| `TORRENTGALAXY_TIMEOUT_MS` | `8000` | TorrentGalaxy search timeout (`100-120000`) |
| `TORRENTGALAXY_CACHE_TTL_MS` | `300000` | TorrentGalaxy result cache TTL in ms; `0` disables caching (`0-3600000`) |
| `TORRENTGALAXY_CACHE_MAX_ENTRIES` | `100` | Maximum cached TorrentGalaxy entries (`1-10000`) |
| `CINEMETA_ENABLED` | `true` | Enable cached Cinemeta metadata for Comet year validation, the title/original/alias filter and original-language inference; queried when Comet, MediaFusion, Knaben, TorrentGalaxy, `STREAM_TITLE_FILTER_ENABLED` or `STREAM_INFER_ORIGINAL_LANGUAGE` needs it |
| `CINEMETA_BASE` | `https://v3-cinemeta.strem.io` | Cinemeta service base URL |
| `CINEMETA_TIMEOUT_MS` | `2500` | Cinemeta request timeout (`100-30000`); failures fail open |
| `TORRSERVER_URL` | `http://127.0.0.1:8090` | TorrServer URL returned to Stremio in `/play` redirects; absolute URL or root-relative path like `/ts` resolved per request |
| `TORRSERVER_INTERNAL_URL` | `http://127.0.0.1:8090` | TorrServer API URL called by Moisa to resolve file IDs (must be reachable from Moisa) |
| `TORRSERVER_POLL_INTERVAL_MS` | `100` | Poll interval while waiting for TorrServer metadata after adding a torrent (`25-5000`) |
| `TORRSERVER_PLAY_METADATA_WAIT_MS` | `22000` | When `/play` finds metadata still pending and peers connected, wait up to this long longer (on top of the initial lookup timeout, default 8 s) before returning a retryable `503` instead of guessing a file index (`0-120000`); `0` returns `503` after the initial lookup timeout |
| `TORRSERVER_NO_PEER_TIMEOUT_MS` | `0` (disabled) | Stop polling a torrent that has no metadata and zero active peers/connected seeders after this many ms (`0-120000`). TorrServer's own add timeout has usually fired by then; freeing the probe slot lets the next candidate run. `0` keeps the full metadata budget. The Pi unit uses `12000`. |
| `TORRSERVER_TRACKER_STATE_PATH` | unset | Optional JSON path to persist source tracker lists (1 h TTL, max 1000 hashes, atomic temp+rename mode 600, batched per candidate fetch, load-pruned) so magnet `&tr=` adds survive Moisa restarts; unset keeps them in memory. The Pi unit uses `/var/lib/torrent-vpn/moisa-trackers.json` |
| `FFPROBE_PATH` | `/usr/bin/ffprobe` | ffprobe executable used when codec probing is enabled |
| `CODEC_PROBE_ENABLED` | `false` | Probe actual video/audio codecs for every listed stream and append them to the `Audio:` line (the deployed Pi unit sets `true`) |
| `CODEC_PROBE_WAIT_MS` | `3000` | Legacy top-stream foreground probe wait (`0-30000`), used only when `STREAM_RESULT_WAIT_MS=0`; unfinished probes keep running in the background and fill the cache for the next listing |
| `CODEC_PROBE_TIMEOUT_MS` | `30000` | Per-stream ffprobe timeout (`100-30000`); cold remux headers can take 10-25 s from slow swarms |
| `CODEC_PROBE_PROBESIZE` | `2M` | ffprobe `-probesize` window (`<n>[KMG]`). Raise for containers whose tracks appear late; the probe endpoint only serves the header, so this stays cheap. |
| `CODEC_PROBE_ANALYZEDURATION` | `2M` | ffprobe `-analyzeduration` window (`<n>[KMG]`). |
| `CODEC_PROBE_METADATA_TIMEOUT_MS` | `15000` | Per-stream TorrServer metadata timeout before a codec probe is cached as `pending`/`metadata_pending` for 5 s and retried (`100-30000`) |
| `CODEC_PROBE_CONCURRENCY` | `4` | Maximum concurrent codec probes/ffprobe processes (`1-16`) |
| `SELF_BASE_URL` | request `Host` | Optional public base URL for manifest logo and generated `/play` links (e.g. behind a path prefix) |
| `STREAM_LANGUAGES` | `ger,eng` | Ordered language preference; streams must contain at least one of these audio languages, and the first matching language is always preferred over later ones. Aliases like `german`, `de`, `english`, `en` are accepted and normalized to `ger`/`eng`. |
| `STREAM_INFER_ORIGINAL_LANGUAGE` | `true` | Infer the original audio language of untagged releases from Cinemeta country (`United States`/`United Kingdom`/`Canada`/`Australia`/`New Zealand`/`Ireland`, including common aliases such as `U.S.`, `USA`, `UK` -> `eng`; `Germany`/`Austria`/`Switzerland`/`Liechtenstein`, including `West/East Germany` -> `ger`; other origins stay unknown). Explicit foreign-language rows are never overridden, and this fallback is skipped when `false`. |
| `STREAM_ALLOW_UNKNOWN_LANGUAGES` | `false` | Whether remaining candidates with no language evidence are included after known languages (explicitly foreign-language candidates are still excluded) |
| `STREAM_PROBE_UNKNOWN_LANGUAGES` | `false` | With the readiness gate and header probe enabled, admit up to `STREAM_UNKNOWN_PROBE_COUNT` best unknown-language rows into the gate's last probe tier. A row counts as ready only if ffprobe proves German/English audio, so untagged German dubs can be recovered without widening the displayed list. |
| `STREAM_UNKNOWN_PROBE_COUNT` | `2` | Maximum unknown-language rows added to the last probe tier (`0-5`). |
| `STREAM_LANGUAGE_FALLBACK_ONLY` | `false` | When `true`, lower-priority languages are only returned if no higher-priority language has candidates left after filtering (e.g. German-only unless no German stream survives, then English as fallback). When `false`, lower-priority languages fill remaining result slots up to `STREAM_MAX_RESULTS`. |
| `STREAM_MIN_SEEDERS` | `0` | Minimum parsed seeder count required to include a stream (`0-1000000000`). Explicit `👤 0` rows are filtered when >0; rows with no seeder count (Comet) are unknown and pass, then are checked by prefetch health. |
| `STREAM_QUALITY_SEED_FLOORS` | empty (disabled) | Optional comma-separated `<resolution>:<minimumSeeders>` floors, e.g. `2160:5,1440:3,1080:2,720:1` (aliases: `2160`/`2160p`/`4k`/`uhd`, `1440`/`1440p`, `1080`/`1080p`, `720`/`720p`, `sd`/`480`/`480p`, `unknown`/`other`). Candidates below their tier's floor are demoted below healthy streams in the same feasibility tier/pass, not dropped. |
| `STREAM_HEAVY_REMUX_MIN_SEEDERS` | `0` (disabled) | Optional seeder floor for 2160p REMUX/BDRemux sources, which are borderline on slower links. Below this count they are demoted below healthy lighter-source candidates in the same feasibility tier, not dropped (`0-1000000000`). |
| `STREAM_SIZE_DEMOTION_GB` | `0` (disabled) | Optional size threshold in GB. Parsed-size streams above it (Torrentio/Comet `💾 … GB` or `behaviorHints.videoSize`) are demoted below smaller candidates, not dropped (`0-100000`). Used when `STREAM_MAX_BITRATE_MBPS` cannot estimate a movie bitrate (no Cinemeta runtime) and for series. |
| `STREAM_MAX_BITRATE_MBPS` | `0` (disabled) | Optional estimated-bitrate budget in Mbps for movies (`0-1000`). Computed from parsed file size and Cinemeta runtime; streams above it are demoted (never dropped) below playable candidates, e.g. `30` demotes 60 Mbps 4K remuxes on a ~60 Mbps link. |
| `STREAM_DEMOTE_VIDEO_CODECS` | empty (disabled) | Comma-separated video codecs to demote below compatible encodes (`av1`, `vc1`, `hevc`, `h264`, `vp9`, `mpeg2`, `mpeg4`; aliases like `vc-1`, `x265`, `x264` accepted). Title/filename heuristics are used before probing; probed codec results override them and trigger reselection. |
| `STREAM_PREFER_SURROUND` | `false` | When probed audio layouts are available, a 5.1/7.1 track breaks a full tie (same language, quality and seeders) ahead of stereo. Quality still dominates, so a 1080p 5.1 stream cannot outrank a 4K stereo one. |
| `STREAM_SOURCE_GRACE_MS` | `2000` | Maximum wait for optional Comet/MediaFusion/Cinemeta after primary Torrentio plus enabled Knaben/TorrentGalaxy sources settle when `STREAM_RESULT_WAIT_MS=0` (`100-30000`). Slow optional results continue in the background and cache for the next request; failed sources skip for a 30 s cooldown. With a result wait budget the caller's absolute deadline caps primary, optional and metadata waits; a hanging optional source may consume the remaining budget, leaving less time for probing. |
| `STREAM_PRIMARY_WAIT_MS` | `10000` | Cap on the primary-source phase when no caller deadline exists (`0` disables, `0-60000`). Prevents one hung Torrentio/Knaben/TorrentGalaxy call from blocking the listing for its full timeout; late results still fill caches. |
| `STREAM_RESULT_WAIT_MS` | `10000` | Total `/stream` wait budget from request start (`0-30000`; `0` disables and uses legacy `CODEC_PROBE_WAIT_MS` top-only wait + background rest). When non-zero, primary/optional source and metadata waits are capped at the deadline, all selected streams are probed within the remaining budget (top foreground, rest background queue), probed promotions/foreign filtering trigger reselection and backfilled candidates are probed within the same budget; returns early when probes settle. |
| `STREAM_SORT_KEYS` | `quality,seeders` | Ordered sort keys within each language group and feasibility tier; supported keys are `quality` and `seeders` (e.g. `seeders,quality` to prioritize reliable swarms first) |
| `STREAM_MAX_RESULTS` | `10` | Maximum streams returned per request (`1-100`); legacy `MAX_STREAMS` is accepted as an alias when `STREAM_MAX_RESULTS` is empty/unset (the bundled Compose file forwards both) |
| `STREAM_PREFETCH_COUNT` | `1` | Number of top selected streams whose torrent metadata is warmed in TorrServer after `/stream` returns (`0-10`; `0` disables; never runs for `HEAD`) |
| `STREAM_PREFETCH_BYTES` | `0` | After metadata resolves for the top prefetched stream, fetch up to this many initial bytes from TorrServer into its cache in the background (`0` disables, max `16777216`; byte warmup applies only to the top selected stream) |
| `STREAM_PREFETCH_WARMUP_TIMEOUT_MS` | `5000` | Maximum time for the background top-stream byte warmup before aborting (`100-120000`); raise together with `STREAM_PREFETCH_BYTES` for slow swarms with large (4-16 MiB) pieces |
| `STREAM_PREFETCH_METADATA_TIMEOUT_MS` | `120000` | If the initial top prefetch times out with connected peers, keep watching for metadata in the background up to this long and warm once it resolves (`0-600000`; `0` disables the late watcher) |
| `STREAM_READINESS_GATE_ENABLED` | `false` | Enables the free P2P readiness gate. Probes tiers in order — compatible normal encodes, demoted-codec normal encodes (`STREAM_DEMOTE_VIDEO_CODECS`), heavy compatible remuxes, heavy demoted remuxes, placeholder rows, then unknown-language rows admitted by `STREAM_PROBE_UNKNOWN_LANGUAGES` — refilling slots as normal probes fail and moving to the next tier only after the current tier fails. Trailer/sample/teaser and CAM/telecine rows are not probed; shared infoHashes probe once. With `STREAM_READINESS_HEADER_PROBE` a cheap ffprobe header check runs before warmup and drops complete-foreign rows. Returns up to `STREAM_READINESS_READY_RESULTS` streams that actually deliver the ready target within `STREAM_READINESS_WAIT_MS` at a post-first-byte rate matching their estimated bitrate and keep a plausible media size (empty list if none). Cancelled probe lookups are aborted and non-chosen probe torrents dropped; persisted ready results are reused. The Pi unit sets `true`, probe count `4`, ready results `3` |
| `STREAM_READINESS_WAIT_MS` | `20000` | Total readiness-gate deadline from after source/selection (`100-60000`); the Pi unit uses `30000`. Includes per-candidate metadata lookup and verified byte transfer; unready probes are aborted at timeout |
| `STREAM_READINESS_PROBE_COUNT` | `4` | Maximum normal candidates raced concurrently by the readiness gate (`1-8`); picks round-robin across configured language groups plus the unknown-language fallback group by probe priority (log-compressed advertised seeders, quality, estimated bitrate, recent readiness health); placeholder rows (<1 MiB or <0.5 Mbps estimated) are confined to the lowest tier and duplicate infoHashes share one slot |
| `STREAM_READINESS_READY_BYTES` | `4194304` | Verified byte target a candidate must actually deliver before it is considered ready (`1048576-16777216`, default 4 MiB; Pi unit uses `8388608` = 8 MiB). Short/truncated responses are rejected; prevents accepting a single cached 1 MiB chunk from a stalled swarm |
| `STREAM_READINESS_HEAVY_SIZE_GB` | `30` | Readiness-gate heavy fallback size threshold in GB (`0-1000`); normal encodes are probed before heavy remuxes |
| `STREAM_READINESS_HEAVY_BITRATE_MBPS` | `35` | Readiness-gate heavy fallback estimated bitrate threshold in Mbps from size and Cinemeta runtime (`0-1000`); REMUX/BDRemux titles are always classified heavy |
| `STREAM_READINESS_PREFERRED_GRACE_MS` | `8000` | After a ready candidate appears, keep waiting up to this long while a higher-priority language candidate is still pending, so a slower German stream can outrank a fast English fallback (`0-30000`) |
| `STREAM_READINESS_COLLECT_MS` | `0` | After the first ready stream, keep refilling probes and collecting more ready streams up to `STREAM_READINESS_READY_RESULTS` for up to this long (`0-30000`; `0` keeps the legacy 500 ms batch window; Pi unit uses `1500`) |
| `STREAM_READINESS_METADATA_TIMEOUT_MS` | `12000` | Per-probe TorrServer metadata resolution timeout, capped by the gate deadline (`1000-60000`; Pi unit uses `18000` to cover cold metadata after restart/VPN reconnect); dead swarms free their probe slot so queued healthy candidates can still be tried |
| `STREAM_READINESS_WARM_TIMEOUT_MS` | `20000` | Per-probe verified-byte warmup timeout, capped by the gate deadline (`1000-120000`; Pi unit uses `15000`) |
| `STREAM_READINESS_READY_RESULTS` | `1` | Maximum verified-ready streams returned per request in ranking order (`1-10`; Pi unit uses `3`). With `STREAM_READINESS_COLLECT_MS=0` the gate waits only the legacy short 500 ms batch window for co-ready alternatives |
| `STREAM_READINESS_MIN_BITRATE_MBPS` | `2` | Fallback sustained-rate floor when candidate size or Cinemeta runtime is unknown or implausible (`<1 MiB` or `<0.5 Mbps`; `0-1000`); measured post-first-byte rate must be at least 85% of this floor |
| `STREAM_READINESS_CODEC_PROBE_WAIT_MS` | `3000` | Foreground codec-probe budget for the gate-selected winner(s) (`0-15000`). With the header probe enabled the winners were already probed before warmup, so the Pi unit uses `0` (queue labels in the background, never delay the response). |
| `STREAM_READINESS_READY_SECONDS` | `0` (disabled) | When > 0, the ready byte target becomes `bitrate × seconds` clamped to 2 MiB..`STREAM_READINESS_READY_BYTES` (`0-15`). This trims low-bitrate probes (a fixed 8 MiB is 32 s of a 2 Mbps stream) while high-bitrate files keep the configured ceiling; series without runtime metadata keep the ceiling. The Pi unit uses `4`. |
| `STREAM_READINESS_MAX_PROBES` | `0` (unlimited) | Total probes started per request (`0-50`), counting refills across tiers. Bounds torrent churn and bandwidth on a 30 s gate. |
| `STREAM_READINESS_REUSE_READY` | `true` | Return persisted `ready` streams immediately instead of re-proving them on every listing. Ready entries use `STREAM_READINESS_READY_TTL_MS`, slow entries `STREAM_READINESS_SLOW_TTL_MS`, and reuse is additionally bounded by `STREAM_READINESS_REUSE_MAX_AGE_MS`. |
| `STREAM_READINESS_REUSE_MAX_AGE_MS` | `600000` | Only reuse a ready entry younger than this (`0` disables the extra age check and relies on the TTL alone). Limits the chance of serving a dead stream while keeping a longer TTL for ranking priority. |
| `STREAM_READINESS_READY_TTL_MS` | `1800000` | TTL for `ready` readiness entries (`60000-86400000`). |
| `STREAM_READINESS_SLOW_TTL_MS` | `300000` | TTL for `slow` readiness entries (`60000-86400000`); kept short so a recovered swarm stops being demoted. |
| `STREAM_READINESS_HEADER_PROBE` | `false` | Before warming a candidate, run a cheap loopback ffprobe header probe. A complete foreign audio result drops the row without downloading MiB; probed codec/layout also feeds labels and 5.1 ranking. |
| `STREAM_READINESS_HEADER_PROBE_WAIT_MS` | `3000` | Per-candidate cap for the header probe (`100-15000`), also capped by the gate deadline. |
| `STREAM_READINESS_SHARE_BANDWIDTH` | `false` | When several probes transfer at once, multiply the measured post-first-byte rate by the peak number of concurrently transferring probes before comparing it with the file bitrate. Estimates solo throughput on a shared tunnel; it can over-admit when siblings were idle, so A/B it. |
| `STREAM_READINESS_STATE_PATH` | unset | Optional JSON path to persist readiness health (`ready`/`slow`, latency, measured Mbps) across restarts with atomic temp+rename writes, TTL pruning, and a 300-entry cap; unset keeps health in memory. The Pi unit uses `/var/lib/torrent-vpn/moisa-readiness.json` (`ReadWritePaths=/var/lib/torrent-vpn`) |
| `STREAM_TITLE_FILTER_ENABLED` | `true` | Drop movie rows whose parsed release title shares no meaningful token with the Cinemeta name/originalName/aliases, except rows advertising explicit configured-language audio which are kept as demoted localized-title fallbacks (`titleMismatch`, tier 9; fail-open when metadata or title is missing; disable to skip title filtering entirely) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent` |

`TORRSERVER_URL` is sent to the Stremio client, while
`TORRSERVER_INTERNAL_URL` is only used by the Moisa process. With Docker
Compose, the internal URL usually points at the `torrserver` service name while
the public URL must be reachable from the TV/computer running Stremio. A
root-relative public URL such as `/ts` works when TorrServer streaming and
Moisa are exposed on the same reverse-proxy origin (for example Caddy routes
`/ts/stream/*` to TorrServer and the addon routes to Moisa).

### Stream selection

Stream selection is deterministic and orders language groups strictly first, then playback feasibility/quality within each language group. When `STREAM_READINESS_GATE_ENABLED=true`, that ranking feeds the readiness probe groups/priorities, but the final response contains only candidate(s) that actually delivered verified bytes at a sufficient rate (up to `STREAM_READINESS_READY_RESULTS`, ranked, with preferred-language grace); if none qualifies, `/stream` returns an empty list rather than unverified streams. By default:

1. Only streams advertising or inferring German or English audio are kept;
   subtitle-only markers such as `Sub (Rus Eng Deu Heb)` and `Multi Subs / 🇩🇪`
   do not count as audio languages. Multi/Dual Audio flags count as audio
   languages when consistent (a `Dual Audio / 🇬🇧 / 🇩🇪` pair, or a short flag
   list); long `Multi Audio / <flags>` catalogues on `MULTi` releases are
   accepted, while provider catalogue lines such as `Dual Audio / <20 flags>`
   are ignored as ambiguous unless the title/filename explicitly names a
   language. Bracketed codes (`[EN] [EN]`), title words from the film name and
   `Ingles+Subs` / `+ ENG + Sub` audio markers are parsed correctly, and
   bracket/subtitle catalogues are kept out of audio evidence. Untagged rows of
   configured-language-origin titles are classified by the inferred original
   language (`STREAM_INFER_ORIGINAL_LANGUAGE=true`); other candidates with no
   recognizable language are excluded unless
   `STREAM_ALLOW_UNKNOWN_LANGUAGES=true`. Explicitly foreign-language releases
   without German/English remain excluded. Movie rows whose parsed release title
   shares no meaningful token with the Cinemeta name/originalName/aliases are
   dropped before selection (`STREAM_TITLE_FILTER_ENABLED`), unless they
   advertise explicit audio in a configured `STREAM_LANGUAGES` language: those
   fully-localized titles are retained as shallow copies marked
   `titleMismatch` so the selector keeps them as demoted fallbacks within their
   language group rather than silently dropping them (rows without allowed
   explicit audio are still dropped). Trailer/sample/teaser rows are also
   dropped before selection (`junkFilteredCount` in the summary), and
   CAM/telecine rows are never probed by the readiness gate. Complete probed
   audio tracks with no configured language are filtered out, probed
   configured-language tracks promote the candidate (only candidates admitted
   by metadata/inference/unknown fallback are probed; foreign-tagged rows are
   filtered before probing), and the list backfills from the next candidate.
2. Language is the primary sort key: groups follow `STREAM_LANGUAGES` order
   (`ger` before `eng` by default). Every candidate containing the first
   preferred language — healthy, high-quality/well-seeded or lower-quality
   fallback — ranks ahead of every candidate that only contains later
   languages; then the same ordering repeats for English. Streams containing
   multiple configured languages count under their first matching language.
   When fewer preferred-language candidates exist, lower-priority languages
   fill the remaining slots up to the result cap; set
   `STREAM_LANGUAGE_FALLBACK_ONLY=true` to return only the first language group
   that has candidates after filtering. Unknown languages (when
   `STREAM_ALLOW_UNKNOWN_LANGUAGES=true`) follow the same ordering. Confirmed
   dead streams are removed before this choice, so dead German entries never
   block English or German backfill.
3. Within a language group, candidates are ranked by **playback feasibility
   tier**, then `STREAM_SORT_KEYS`. The demotion tiers (higher number = ranked
   later, never dropped) are: localized-title fallback marked `titleMismatch`
   (9), bitrate above `STREAM_MAX_BITRATE_MBPS` (8),
   incompatible codec in `STREAM_DEMOTE_VIDEO_CODECS` (7), size above
   `STREAM_SIZE_DEMOTION_GB` when no bitrate estimate applies (6), unverified
   unknown-seed Comet candidate (5), below its `STREAM_QUALITY_SEED_FLOORS`
   tier floor (4), low-seed 2160p REMUX/BDRemux below
   `STREAM_HEAVY_REMUX_MIN_SEEDERS` (3), slow-metadata swarm (2), otherwise
   healthy (0). Comet rows omit seeders; once health knows metadata resolved,
   their observed `active_peers`/`connected_seeders` count is used as an
   effective seeder count, so a verified Comet release can enter tier 0 while
   untested ones stay demoted. The language group is never crossed by these
   tiers: a German fallback still precedes English healthy streams. With the
   default `STREAM_HEAVY_REMUX_MIN_SEEDERS=0`, `STREAM_SIZE_DEMOTION_GB=0`
   and `STREAM_MAX_BITRATE_MBPS=0` (the Pi stack), size/bitrate/heavy-remux
   demotions are disabled and 4K remuxes are not demoted by bandwidth.
4. Within a language group and feasibility tier, `STREAM_SORT_KEYS` controls
   ordering. `quality` ranks resolution (4K/2160p > 1440p > 1080p > 720p > SD),
   then source (REMUX > BluRay > WEB > HDTV/DVD) and HDR/Dolby Vision;
   `seeders` uses the `👤 N` count from source metadata (or observed Comet
   peers after health verification). Unknown Comet counts pass
   `STREAM_MIN_SEEDERS` and skip seeder floors, while sorting as `0`.
   Default is `quality,seeders`; `seeders,quality` prioritizes reliable
   swarms first.
5. Confirmed dead swarms (two consecutive no-peer metadata timeouts in the
   recent health check) are excluded from results entirely, and the next
   eligible candidate backfills the slot. Swarms with repeated metadata
   timeouts despite connected peers are marked slow and demoted below streams
   with confirmed metadata. Streams below `STREAM_MIN_SEEDERS` are dropped,
   then the list is capped to `STREAM_MAX_RESULTS` (default `10`) across
   language ranks so English/other candidates fill leftover slots only after
   the preferred-language candidates are exhausted.

Language markers come from Torrentio/Comet flags and release-title/filename tokens.
Subtitle clauses (`Sub (...)`, `Subs: ...`, `German.Subs`, `ENG SUB`,
`Multi Subs / …`, and similar forms) are never treated as audio languages.
Plain flags are trusted when corroborated by audio-language text, or when a
single plain flag is the only language evidence; multi-language plain flag rows
without audio text are treated as ambiguous. Untagged releases of US/UK/CA/AU/
NZ/Irish titles infer `eng`, and purely German-speaking (DE/AT/CH/LI) titles
infer `ger`, unless `STREAM_INFER_ORIGINAL_LANGUAGE=false`; other untagged
releases are omitted by default. Set `STREAM_ALLOW_UNKNOWN_LANGUAGES=true` to append
remaining unknown rows after known German/English results (explicitly
foreign-language releases stay excluded). Language words from the film's own
Cinemeta title/original/aliases are stripped from release text before detection,
and title/tag parser regressions cover The French Connection, The German
Doctor, `[EN] [EN]`, `Ingles+Subs`, Black Clover subtitle catalogues and
Multi Audio `MULTi` rows.

### Behaviour and safety

- `/stream/:type/:id.json` asks Torrentio, Comet, optional MediaFusion and enabled Knaben/TorrentGalaxy sources for candidates in parallel, merges/dedupes them (Torrentio preferred on exact duplicates; MediaFusion duplicates keep Torrentio/Comet filenames), applies Cinemeta year validation to movie rows and a fail-open title/original/alias filter to all movie rows (retaining explicit configured-language localized rows as demoted fallbacks; logging a warning and returning empty if every row is filtered), and returns stream
  entries whose URL points back to Moisa (`/play?...`). The redirect to
  TorrServer happens on playback. After a successful `GET /stream`, Moisa
  starts a background lookup/add (`POST /torrents` `get`/`add`, same resolver)
  for the top `STREAM_PREFETCH_COUNT` candidates so their metadata and peer
  handshakes start before the click; this only warms TorrServer metadata (no
  file/payload download or `preload`) and TorrServer drops idle torrents after
  its disconnect timeout. The prefetch is deduplicated per `infoHash:filename`
  for 20 s, does not block `/stream`, is skipped for `HEAD`, and errors are
  logged at debug level. Set `STREAM_PREFETCH_COUNT=0` to disable it.
- When `CODEC_PROBE_ENABLED=true`, `GET /stream` probes every selected stream
  before building its response: Moisa requests the file through
  `TORRSERVER_INTERNAL_URL` using a shared metadata lookup (probe callers race
  their own deadline without cancelling the shared work; prefetch/`/play`
  reuse the same in-flight lookup), then runs
  `FFPROBE_PATH` with a 2 MiB probesize / 2 s analyzeduration and a hard 30 s
  timeout against `http://127.0.0.1:8090/stream/probe.mkv?link=<hash>&index=<id>&play&probe`.
  The loopback-only `?probe` asks a patched TorrServer for responsive chunks so
  ffprobe reads just the header without enabling global `ResponsiveMode` for
  playback, and probe readers stay at read-ahead 0 so the 64 MB playback
  read-ahead never applies to them. Probes run on a bounded queue
  (`CODEC_PROBE_CONCURRENCY`, max 128 queued per priority) with one worker slot
  reserved from background probes for foreground/top-stream work. With the
  default `STREAM_RESULT_WAIT_MS=10000`, the request deadline is shared across
  source/metadata waits, probing and reselection: all selected streams are
  probed within the remaining budget (the top candidate runs foreground and
  the rest use the background queue), completed probes promote/filter and
  backfill new candidates in up to 20 waves while time remains, and the
  response returns early when probes settle. Prefetch starts after probing
  settles so a stream filtered by its probe is not warmed. With
  `STREAM_RESULT_WAIT_MS=0` the legacy behavior applies: the top stream gets
  the `CODEC_PROBE_WAIT_MS` foreground wait only when TorrServer metadata is
  already cached; cold metadata and all remaining streams are queued in the
  background and render `Codec: probing` until cached for the next listing
  (queue-full entries also render probing, not unavailable). ffprobe requests
  audio `language` tags alongside codecs: parsed audio rows are deduplicated by
  codec/layout/language and capped at 64 unique entries. Successful codecs and
  actual track languages are cached per `infoHash:filename` for 7 days (max
  500 entries); metadata that times out is cached as `pending` for 5 seconds
  and retried, while real ffprobe/spawn failures are cached for 60 seconds and
  displayed as `Codec: unavailable`. `HEAD` requests do not probe. Each ffprobe process has
  a hard timeout and bounded stdout; spawned children stay inside the Moisa
  process namespace/cgroup and inherit its `TORRSERVER_INTERNAL_URL` network.
- Prefetch, codec-probe and `/play` lookups also return TorrServer's
  peer/status fields (`active_peers`, `total_peers`, `connected_seeders`).
  Moisa records a bounded health cache per `infoHash:filename`: successful metadata
  resolution marks the swarm healthy with its observed peer counts. A single
  metadata timeout is inconclusive: a healthy entry stays healthy (while
  counting the timeout), and a second consecutive no-peer timeout then marks it
  unhealthy; connected peers clear that dead latch, while two metadata
  timeouts with connected peers mark the swarm slow and demote it below
  confirmed-metadata streams. A failed top prefetch with connected peers
  starts a bounded late background watcher (`STREAM_PREFETCH_METADATA_TIMEOUT_MS`)
  for the top stream that warms it once metadata finally arrives (queued
  watchers expire after 20 s). Coalesced
  prefetch/`/play` lookups apply one health update per underlying TorrServer
  lookup. Confirmed unhealthy candidates are removed from the next `/stream`
  response, with the next eligible candidate backfilling the result list (the
  selection cache is invalidated when a candidate's unhealthy/slow state or
  cached codec/probed language changes), rather than trusting a stale seeder
  count forever. Torrentio, Comet and optional MediaFusion/Knaben/TorrentGalaxy each have their own cache/cooldown; a failed source is skipped for a 30s cooldown and never blocks the others. Transport errors are not
  treated as dead swarms. Ordinary health entries expire after 5 minutes;
  confirmed dead entries stay filtered for 6 hours (the original dead timestamp
  is kept on repeated no-peer retries instead of sliding forward) so an
  unseeded Comet row does not reappear after 5 minutes and repeatedly return
  `503` from `/play` (it is re-checked after expiry and still requires two fresh
  no-peer timeouts, and a successful lookup or connected peers clears the dead
  latch earlier). Health entries are capped at 300 entries.
- Torrentio's `fileIdx` is 0-based in the scraper's torrent order, while
  TorrServer exposes 1-based IDs sorted by path. On `/play`, Moisa calls
  `TORRSERVER_INTERNAL_URL` (`POST /torrents` with `action: "get"`/`"add"`),
  matches Torrentio's `behaviorHints.filename` against TorrServer `file_stats`
  video paths, and redirects with the matching ID. If metadata is not loaded
  yet, it polls an existing pending torrent or adds it only when genuinely
  missing, and re-adds it once if TorrServer drops it during polling. Polling
  starts at `TORRSERVER_POLL_INTERVAL_MS` (default 100 ms) and after the first
  1.5 seconds backs off to `max(2 × interval, 250 ms)` for up to 8 seconds
  total (bounded by the overall deadline). A poll whose timeout was capped by
  the deadline keeps the last pending status and marks it `timedOut` instead of
  throwing away the lookup and guessing a file index; earlier poll timeouts
  still propagate as transport failures. `/play` normalizes path-shaped
  filenames to their basename so it coalesces with prefetch/probe jobs and
  updates the same health key. If metadata is still pending and peers are
  connected, `/play` waits up to `TORRSERVER_PLAY_METADATA_WAIT_MS` longer; if
  metadata is still unavailable it returns a retryable `503` with
  `Retry-After` instead of guessing a file index. If the API itself is
  unavailable or lookup fails without a pending metadata status, it still
  falls back to the old `fileIdx + 1` guess with a warning.
  Empty/plain-text 2xx TorrServer responses are tolerated; 401/429/5xx
  responses fail fast to the fallback. After `/stream`, metadata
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
`TORRSERVER_POLL_INTERVAL_MS`, `TORRSERVER_PLAY_METADATA_WAIT_MS`,
`TORRSERVER_TRACKER_STATE_PATH`,
`SELF_BASE_URL`, `STREAM_LANGUAGES`,
`STREAM_INFER_ORIGINAL_LANGUAGE`, `STREAM_ALLOW_UNKNOWN_LANGUAGES`,
`STREAM_LANGUAGE_FALLBACK_ONLY`,
`STREAM_MIN_SEEDERS`, `STREAM_QUALITY_SEED_FLOORS`,
`STREAM_HEAVY_REMUX_MIN_SEEDERS`, `STREAM_SIZE_DEMOTION_GB`,
`STREAM_MAX_BITRATE_MBPS`, `STREAM_DEMOTE_VIDEO_CODECS`,
`STREAM_SOURCE_GRACE_MS`, `STREAM_RESULT_WAIT_MS`,
`STREAM_SORT_KEYS`, `STREAM_MAX_RESULTS` (plus legacy `MAX_STREAMS` when
`STREAM_MAX_RESULTS` is empty), `STREAM_PREFETCH_COUNT`, `STREAM_PREFETCH_BYTES`,
`STREAM_PREFETCH_WARMUP_TIMEOUT_MS`, `STREAM_PREFETCH_METADATA_TIMEOUT_MS`,
`STREAM_READINESS_GATE_ENABLED`, `STREAM_READINESS_WAIT_MS`,
`STREAM_READINESS_PROBE_COUNT`, `STREAM_READINESS_READY_BYTES`,
`STREAM_READINESS_HEAVY_SIZE_GB`, `STREAM_READINESS_HEAVY_BITRATE_MBPS`,
`STREAM_READINESS_PREFERRED_GRACE_MS`, `STREAM_READINESS_COLLECT_MS`,
`STREAM_READINESS_METADATA_TIMEOUT_MS`, `STREAM_READINESS_WARM_TIMEOUT_MS`,
`STREAM_READINESS_READY_RESULTS`,
`STREAM_READINESS_MIN_BITRATE_MBPS`, `STREAM_READINESS_CODEC_PROBE_WAIT_MS`,
`STREAM_READINESS_STATE_PATH`,
`STREAM_TITLE_FILTER_ENABLED`,
`COMET_ENABLED`, `COMET_BASE`, `COMET_PATH_PREFIX`, `COMET_TIMEOUT_MS`,
`COMET_CACHE_TTL_MS`, `COMET_CACHE_MAX_ENTRIES`, `COMET_CACHE_MAX_BYTES`,
`MEDIAFUSION_ENABLED`, `MEDIAFUSION_BASE`, `MEDIAFUSION_PATH_PREFIX`,
`MEDIAFUSION_TIMEOUT_MS`, `MEDIAFUSION_CACHE_TTL_MS`,
`MEDIAFUSION_CACHE_MAX_ENTRIES`, `MEDIAFUSION_CACHE_MAX_BYTES`,
`KNABEN_ENABLED`, `KNABEN_BASE`, `KNABEN_TIMEOUT_MS`, `KNABEN_CACHE_TTL_MS`,
`KNABEN_CACHE_MAX_ENTRIES`, `TORRENTGALAXY_ENABLED`, `TORRENTGALAXY_BASE`,
`TORRENTGALAXY_TIMEOUT_MS`, `TORRENTGALAXY_CACHE_TTL_MS`,
`TORRENTGALAXY_CACHE_MAX_ENTRIES`,
`CINEMETA_ENABLED`, `CINEMETA_BASE`, `CINEMETA_TIMEOUT_MS`, and `LOG_LEVEL`. The 30-minute stale window
for expired Torrentio/Comet cache entries is fixed; the TTL itself is controlled by
`TORRENTIO_CACHE_TTL_MS` (Torrentio) and `COMET_CACHE_TTL_MS` (Comet).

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
validation (including stream filters/ranking, prefetch/poll and codec-probe
settings), incremental response-size limits and timeouts, keep-alive connection reuse,
gzip/brotli decoding, redirects and aborted response reads, Torrentio/Comet
caching/coalescing/concurrency/byte budgets, merge/dedupe (including Unicode/path-vs-basename cases), Cinemeta year validation and title/original/alias
matching (including localized-title fallbacks with explicit configured-language audio and wrong multi-year rejection), source grace/cooldown and primary-failure fallback, language detection
(including inconsistent provider flag catalogues) and audio-language tag
normalization, quality/seeder parsing and selection plus selection memoization,
prefetch deduplication, late metadata watcher and shared-timeout status
preservation, probed-language filtering/backfill, mixed tagged/untagged audio,
TorrServer file-ID resolution/extension and error handling, codec
probing/parsing/cache expiry/queue behavior and Audio-line formatting, `/play`
redirects and retryable 503 responses (absolute and root-relative TorrServer
URLs), path-prefixed and `SELF_BASE_URL` deployments, static assets, input
validation, server startup/shutdown, and HTTP error handling. GitHub Actions runs tests on Node 20, 22, and 24 plus
`docker compose config` and `docker build`.

Project layout:

```text
server.js                     Node HTTP server + graceful shutdown
src/config.js                 Environment parsing and validation
src/app.js                    Wires services, addon, and HTTP handler
src/addon/index.js            Manifest, stream handler, /play URL resolution
src/services/streamSource.js  Shared cached fetch service (TTL/LRU/byte/concurrency)
src/services/torrentio.js     Torrentio source adapter
src/services/comet.js         Comet source adapter + stream normalization
src/services/mediafusion.js   Optional MediaFusion source adapter + normalization
src/services/knaben.js        Optional Knaben public search source adapter
src/services/torrentgalaxy.js Optional TorrentGalaxy HTML search adapter
src/services/titleSearchSource.js Shared title-search candidate/cache helpers
src/services/metadata.js      Cached Cinemeta movie year/title lookup (fail-open)
src/services/streamSources.js Parallel source merge, dedupe, year/size helpers
src/services/torrserver.js    TorrServer metadata lookup, deadline, file-id picking
src/services/codecProbe.js    Loopback TorrServer + ffprobe codec probe/cache
src/services/streamSelector.js Language/quality/seeder filtering and ranking
src/http/handler.js           HTTP routes, streaming assets, validation, headers
src/http/configure.html       Configuration/install page
src/utils/http.js             Fetch JSON/text helpers with timeout/byte limits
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
    participant T as Torrentio + Comet + optional MediaFusion/Knaben/TorrentGalaxy APIs
    participant C as Cinemeta (year/title)
    participant R as TorrServer

    U->>S: Browses catalog and selects a title
    S->>M: GET /stream/{type}/{id}.json
    M->>T: GET /stream/{type}/{id}.json in parallel (cached per source)
    T-->>M: Returns stream candidates (infoHash, fileIdx, filename...)
    M->>C: GET /meta/movie/{id}.json (cached, optional/gated)
    C-->>M: Movie year for Comet validation
    M->>M: Merge, dedupe, year-filter, rank, cap
    opt CODEC_PROBE_ENABLED=true
        M->>R: POST /torrents get/add; GET /stream/...&probe (ffprobe header)
        R-->>M: Video/audio codec metadata (cached per hash+filename)
    end
    M-->>S: Returns stream list with /play?infoHash=... URLs and Audio codec labels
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
