'use strict';

const { validFilename, validInfoHash } = require('../utils/validation');

const DEFAULT_WARMUP_TIMEOUT_MS = 5000;
const MAX_WARMUP_BYTES = 16 * 1024 * 1024;

async function cancelBody(body) {
  if (!body) return;
  try {
    if (typeof body.cancel === 'function') {
      await body.cancel();
      return;
    }
    if (typeof body.getReader === 'function') {
      const reader = body.getReader();
      try {
        await reader.cancel();
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
      }
    }
  } catch {
    // best-effort cleanup only
  }
}

function boundedResponseCanBeDrained(response, cappedBytes) {
  if (!response || !response.headers || typeof response.headers.get !== 'function') {
    return false;
  }
  const status = Number(response.status);
  if (status === 206) {
    const contentRange = response.headers.get('content-range');
    if (typeof contentRange === 'string') {
      const match = /^bytes\s+0-(\d+)\/(?:\d+|\*)$/i.exec(contentRange.trim());
      if (match) {
        const end = Number(match[1]);
        if (Number.isSafeInteger(end) && end + 1 <= cappedBytes) return true;
      }
    }
  }
  if (status === 200 || status === 206) {
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null && contentLength !== undefined) {
      const length = Number(contentLength);
      if (Number.isFinite(length) && length >= 0 && length <= cappedBytes) {
        return true;
      }
    }
  }
  return false;
}

function createStreamWarmup({
  baseUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_WARMUP_TIMEOUT_MS,
  maxBytes = MAX_WARMUP_BYTES
}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_WARMUP_TIMEOUT_MS;
  const effectiveMaxBytes =
    Number.isSafeInteger(maxBytes) && maxBytes > 0
      ? Math.min(maxBytes, MAX_WARMUP_BYTES)
      : MAX_WARMUP_BYTES;

  /**
   * Ask TorrServer for the first bytes of a resolved stream so the initial
   * pieces are already in its cache when the player clicks the stream.
   * This only runs server-to-server inside the private TorrServer network.
   */
  async function warm({
    infoHash,
    filename,
    index,
    bytes,
    timeoutMs: callTimeoutMs,
    onFirstByte,
    onComplete,
    signal
  }) {
    const limit = Number(bytes);
    if (
      !base ||
      !validInfoHash(infoHash) ||
      (filename !== undefined &&
        filename !== null &&
        !validFilename(filename)) ||
      !Number.isSafeInteger(index) ||
      index <= 0 ||
      !Number.isSafeInteger(limit) ||
      limit <= 0
    ) {
      return false;
    }
    const cappedBytes = Math.min(limit, effectiveMaxBytes);
    const safeName = encodeURIComponent(
      typeof filename === 'string' && filename ? filename : 'video'
    );
    const url =
      `${base}/stream/${safeName}` +
      `?link=${encodeURIComponent(infoHash)}&index=${index}&play&warmup`;
    const requestedTimeoutMs = Number(callTimeoutMs);
    const effectiveCallTimeoutMs =
      Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
        ? Math.min(requestedTimeoutMs, effectiveTimeoutMs)
        : effectiveTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveCallTimeoutMs);
    const abortFromExternal = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', abortFromExternal, { once: true });
    }
    let firstByteNotified = false;
    let completeNotified = false;
    let totalBytes = null;
    const notifyFirstByte = (length) => {
      if (firstByteNotified || !(length > 0)) return;
      firstByteNotified = true;
      if (typeof onFirstByte === 'function') {
        try {
          onFirstByte();
        } catch {
          // readiness hooks must never break warmup
        }
      }
    };
    const notifyComplete = (received) => {
      if (completeNotified) return;
      completeNotified = true;
      if (typeof onComplete === 'function') {
        try {
          onComplete({ received, totalBytes });
        } catch {
          // readiness hooks must never break warmup
        }
      }
    };

    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Range: `bytes=0-${cappedBytes - 1}`,
          'Accept-Encoding': 'identity'
        },
        signal: controller.signal
      });
      if (!response || !response.ok) {
        await cancelBody(response && response.body);
        return false;
      }

      if (response.headers && typeof response.headers.get === 'function') {
        const contentRange = response.headers.get('content-range');
        const rangeMatch =
          typeof contentRange === 'string'
            ? /\/(\d+)\s*$/.exec(contentRange.trim())
            : null;
        if (rangeMatch) {
          const parsedTotal = Number(rangeMatch[1]);
          if (Number.isSafeInteger(parsedTotal) && parsedTotal > 0) {
            totalBytes = parsedTotal;
          }
        }
        if (totalBytes === null) {
          const contentLength = response.headers.get('content-length');
          if (contentLength !== null && contentLength !== undefined) {
            const parsedLength = Number(contentLength);
            if (
              Number.isSafeInteger(parsedLength) &&
              parsedLength > 0 &&
              Number(response.status) === 200
            ) {
              totalBytes = parsedLength;
            }
          }
        }
      }

      const body = response.body;
      if (!body || typeof body.getReader !== 'function') {
        if (typeof response.arrayBuffer === 'function') {
          const buffer = await response.arrayBuffer();
          if (buffer && buffer.byteLength > 0) {
            notifyFirstByte(buffer.byteLength);
            notifyComplete(buffer.byteLength);
            return true;
          }
          return false;
        }
        return false;
      }

      const drainToEnd = boundedResponseCanBeDrained(response, cappedBytes);
      const reader = body.getReader();
      let received = 0;
      let cancelled = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) {
            try {
              await reader.cancel();
            } catch {
              // already closed
            }
            return false;
          }
          if (done) break;
          const length =
            value && typeof value.byteLength === 'number'
              ? value.byteLength
              : value && typeof value.length === 'number'
                ? value.length
                : 0;
          received += length;
          if (received > 0) notifyFirstByte(received);
          if (received > cappedBytes) {
            try {
              await reader.cancel();
            } catch {
              // already closed
            }
            cancelled = true;
            break;
          }
          if (received >= cappedBytes && !drainToEnd) {
            try {
              await reader.cancel();
            } catch {
              // already closed
            }
            cancelled = true;
            break;
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
      }
      if (received > 0) notifyComplete(received);
      return received > 0;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', abortFromExternal);
      }
    }
  }

  return { warm };
}

module.exports = {
  createStreamWarmup
};
