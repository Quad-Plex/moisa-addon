<p>
  <img src="assets/moisa-addon-icon-180.png" alt="Moisa addon logo" width="180" />
</p>

## Moisa – Stremio addon

Moisa is a Stremio addon that proxies torrent streams from Torrentio to a
TorrServer instance you control (on your LAN or anywhere else), so playback
runs through your own infrastructure instead of Stremio’s built-in engine.
The only requirement is a reachable TorrServer, which provides a more reliable
torrent client, smoother 4K playback, and greater control over buffering,
storage, and other settings.

### Configuration

Configuration is environment-only; request query parameters cannot override
TorrServer URLs or credentials.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP listen address |
| `TORRENTIO_BASE` | `https://torrentio.strem.fun` | Torrentio service base URL |
| `TORRENTIO_PATH_PREFIX` | `qualityfilter=threed,480p,scr,cam,unknown` | Torrentio path/filter prefix |
| `TORRENTIO_TIMEOUT_MS` | `25000` | Torrentio request timeout (ms) |
| `TORRSERVER_URL` | `http://127.0.0.1:8090` | TorrServer URL exposed to Stremio in `/play` redirects |
| `TORRSERVER_INTERNAL_URL` | `http://127.0.0.1:8090` | Internal TorrServer API URL for resolving the exact file id by filename |
| `SELF_BASE_URL` | request host | Base URL used when building `/play` links |

### Behaviour and safety

- Moisa asks Torrentio for candidates and returns Stremio stream entries whose
  URL points back to Moisa (`/play?...`); the redirect to TorrServer happens
  on playback.
- Torrentio's 0-based `fileIdx` is not mapped directly to TorrServer's 1-based,
  path-sorted file ids. On `/play`, Moisa reads the torrent's `file_stats` from
  `TORRSERVER_INTERNAL_URL` (`POST /torrents` `{action:"get"|"add"}`), matches
  Torrentio's `behaviorHints.filename` against the file paths, and uses that
  id. If metadata is not loaded yet, it adds the torrent and polls for up to
  8 seconds; fallback is the largest/first usable index with a warning.
- Request parameters cannot choose `torrserver`, `torrserverUser`,
  `torrserverPass` or Torrentio path prefixes; those are configured only by
  the service environment. InfoHashes and ids are validated, and the HTTP
  server bounds slow clients with timeouts.
- Stream URLs delivered to Stremio are HTTP URLs on Moisa/TorrServer and
  contain the infoHash in query parameters (no magnet URI is sent to the
  client).

### Local usage (npm)

```bash
npm install
TORRSERVER_URL=http://192.168.1.10:8090 npm start
```

Stremio manifest URL (from the same machine):

```text
http://127.0.0.1:8080/manifest.json
```

Make sure you have a reachable TorrServer when using the addon locally.

### Docker + docker-compose

```bash
docker-compose up -d
```

TorrServer is available on port `8090`; Moisa on `8080`. Pass `TORRSERVER_URL`
(and `TORRSERVER_INTERNAL_URL` if TorrServer is reachable at another address
from inside the container).

### Hosted addon

- **Public addon host**: [https://moisa.fun](https://moisa.fun)
- **Configure URL**: [https://moisa.fun/configure](https://moisa.fun/configure)
- **Manifest URL for Stremio**: [https://moisa.fun/manifest.json](https://moisa.fun/manifest.json)

### Flows

#### Direct Torrentio usage in Stremio flow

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

#### Stremio using Moisa Addon as proxy to TorrServer

```mermaid
sequenceDiagram
    participant U as User
    participant S as Stremio
    participant M as Moisa Addon (proxy)
    participant T as Torrentio Addon (API)
    participant R as Local TorrServer

    U->>S: Browses catalog and selects a title
    S->>M: GET /stream/{type}/{id}.json
    M->>T: GET /stream/{type}/{id}.json
    T-->>M: Returns stream candidates (infoHash, fileIdx, filename...)
    M-->>S: Returns stream list with /play?infoHash=... URLs
    U->>S: Starts playback for a chosen stream
    S->>M: GET /play?infoHash=...&filename=...&fileIndex=...
    M->>R: POST /torrents get/add; resolve file id by filename
    M-->>S: HTTP 302 to /stream/<name>?link=infoHash&index=<file id>&play
    S->>R: GET /stream/... (via LAN proxy)
    R-->>S: Starts video stream
```

## Licence

MIT; see [LICENSE](LICENSE). Original project:
[peronecode/moisa-addon](https://github.com/peronecode/moisa-addon).
