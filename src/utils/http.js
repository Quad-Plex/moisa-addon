'use strict';

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

class HttpError extends Error {
  constructor(message, { status, url, cause } = {}) {
    super(message);
    this.name = 'HttpError';
    if (status !== undefined) this.status = status;
    if (url !== undefined) this.url = url;
    if (cause !== undefined) this.cause = cause;
  }
}

async function discardBody(response) {
  const body = response && response.body;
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
      return;
    }
    if (typeof body.destroy === 'function') body.destroy();
  } catch {
    // best-effort cleanup only
  }
}

async function readLimitedText(response, maxBytes, url) {
  const contentLength =
    response.headers && response.headers.get
      ? response.headers.get('content-length')
      : null;
  if (contentLength !== null && contentLength !== undefined) {
    const length = Number(contentLength);
    if (Number.isFinite(length) && length > maxBytes) {
      await discardBody(response);
      throw new HttpError(`Response exceeds ${maxBytes} bytes`, { url });
    }
  }

  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk =
          typeof value === 'string'
            ? Buffer.from(value, 'utf8')
            : value instanceof Uint8Array
              ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
              : Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new HttpError(`Response exceeds ${maxBytes} bytes`, { url });
        }
        chunks.push(chunk);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }

  if (typeof response.text !== 'function') {
    throw new HttpError('Response has no readable body', { url });
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new HttpError(`Response exceeds ${maxBytes} bytes`, { url });
  }
  return text;
}

/**
 * Fetch JSON over HTTP(S) with a hard timeout, incrementally enforced byte
 * limit, and pooled native fetch connections. An optional tolerant mode lets
 * callers such as TorrServer treat empty/plain-text 2xx responses as null.
 */
async function fetchJson(
  url,
  {
    method = 'GET',
    body,
    headers = {},
    timeoutMs = 10000,
    fetchImpl = globalThis.fetch,
    maxBytes = DEFAULT_MAX_BYTES,
    tolerateInvalidJson = false
  } = {}
) {
  if (typeof fetchImpl !== 'function') {
    throw new HttpError('No fetch implementation available (Node 18+ required)', {
      url
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  const requestHeaders = { Accept: 'application/json', ...headers };
  const init = {
    method,
    headers: requestHeaders,
    signal: controller.signal
  };
  if (body !== undefined) {
    if (!requestHeaders['Content-Type'] && !requestHeaders['content-type']) {
      requestHeaders['Content-Type'] = 'application/json';
    }
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }

  try {
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
        throw new HttpError(`Request timed out after ${timeoutMs}ms`, { url });
      }
      throw new HttpError(`Request failed: ${err?.message || String(err)}`, {
        url,
        cause: err
      });
    }

    if (!response || typeof response.ok !== 'boolean') {
      await discardBody(response);
      throw new HttpError('Invalid HTTP response', { url });
    }
    if (!response.ok) {
      const status = response.status;
      await discardBody(response);
      throw new HttpError(`Upstream HTTP ${status}`, { status, url });
    }

    let text;
    try {
      text = await readLimitedText(response, maxBytes, url);
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.url === undefined) err.url = url;
        throw err;
      }
      if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
        throw new HttpError(`Request timed out after ${timeoutMs}ms`, { url });
      }
      throw new HttpError(`Failed to read response: ${err?.message || String(err)}`, {
        url,
        cause: err
      });
    }

    if (tolerateInvalidJson) {
      if (!text || !text.trim()) return null;
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    }

    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError('Upstream returned invalid JSON', { url });
    }
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  HttpError,
  fetchJson
};
