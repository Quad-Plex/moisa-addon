'use strict';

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

function createStreamWarmup({
  baseUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_WARMUP_TIMEOUT_MS,
  maxBytes = MAX_WARMUP_BYTES
}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');

  /**
   * Ask TorrServer for the first bytes of a resolved stream so the initial
   * pieces are already in its cache when the player clicks the stream.
   * This only runs server-to-server inside the private TorrServer network.
   */
  async function warm({ infoHash, filename, index, bytes }) {
    const limit = Number(bytes);
    if (
      !base ||
      !infoHash ||
      !Number.isSafeInteger(index) ||
      index <= 0 ||
      !Number.isSafeInteger(limit) ||
      limit <= 0
    ) {
      return false;
    }
    const cappedBytes = Math.min(limit, maxBytes);
    const safeName = encodeURIComponent(filename || 'video');
    const url =
      `${base}/stream/${safeName}` +
      `?link=${encodeURIComponent(infoHash)}&index=${index}&play`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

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

      const body = response.body;
      if (!body || typeof body.getReader !== 'function') {
        if (typeof response.arrayBuffer === 'function') {
          await response.arrayBuffer();
          return true;
        }
        return false;
      }

      const reader = body.getReader();
      let received = 0;
      try {
        while (received < cappedBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          const length =
            value && typeof value.byteLength === 'number'
              ? value.byteLength
              : value && typeof value.length === 'number'
                ? value.length
                : 0;
          received += length;
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // already closed
        }
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
      }
      return received > 0;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return { warm };
}

module.exports = {
  createStreamWarmup
};
