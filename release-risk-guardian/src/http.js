/**
 * @file Shared HTTP retry, timeout, and Retry-After utilities for Jira, Confluence, and Teamwork Graph calls.
 */

export const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
export const DEFAULT_HTTP_MAX_RETRIES = 2;
export const DEFAULT_HTTP_BASE_DELAY_MS = 200;
export const DEFAULT_HTTP_MAX_DELAY_MS = 4000;
export const DEFAULT_HTTP_TIMEOUT_MS = 8000;

/**
 * Sleeps for `ms` milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Races a promise against a timeout.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} label
 * @returns {Promise<T>}
 */
export function raceWithTimeout(promise, timeoutMs, label) {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  });
}

/**
 * Parses an HTTP `Retry-After` header into milliseconds, capped cleanly.
 *
 * @param {Response|Object} response
 * @param {number} [maxDelayMs]
 * @returns {number|null}
 */
export function parseRetryAfterMs(response, maxDelayMs = DEFAULT_HTTP_MAX_DELAY_MS) {
  const raw =
    typeof response?.headers?.get === 'function' ? response.headers.get('retry-after') : null;
  if (!raw || typeof raw !== 'string') {
    return null;
  }

  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), maxDelayMs);
  }

  const targetMs = Date.parse(trimmed);
  if (!Number.isNaN(targetMs)) {
    return Math.min(Math.max(0, targetMs - Date.now()), maxDelayMs);
  }

  return null;
}

/**
 * Computes exponential backoff delay with optional Retry-After override and bounded jitter.
 *
 * @param {number} attempt
 * @param {Object} [options]
 * @param {number|null} [options.retryAfterMs]
 * @param {number} [options.baseDelayMs]
 * @param {number} [options.maxDelayMs]
 * @returns {number}
 */
export function computeRetryDelayMs(
  attempt,
  {
    retryAfterMs = null,
    baseDelayMs = DEFAULT_HTTP_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_HTTP_MAX_DELAY_MS,
    jitterRatio = 0,
  } = {},
) {
  if (typeof retryAfterMs === 'number' && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, maxDelayMs);
  }
  const exp = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
  const jitter = jitterRatio > 0 ? Math.round(exp * jitterRatio * Math.random()) : 0;
  return Math.min(exp + jitter, maxDelayMs);
}

/**
 * Executes an HTTP request function with retry/backoff on 429 and transient 5xx/network failures.
 * Always returns the final Response if all retries fail on an HTTP status (or throws on transport error).
 *
 * @param {() => Promise<Response>} requestFn
 * @param {Object} [options]
 * @param {string} [options.label]
 * @param {number} [options.maxRetries]
 * @param {number} [options.baseDelayMs]
 * @param {number} [options.maxDelayMs]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.sleep]
 * @returns {Promise<Response>}
 */
export async function fetchWithRetry(
  requestFn,
  {
    label = 'HTTP request',
    maxRetries = DEFAULT_HTTP_MAX_RETRIES,
    baseDelayMs = DEFAULT_HTTP_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_HTTP_MAX_DELAY_MS,
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    sleep = defaultSleep,
  } = {},
) {
  let lastError;
  let lastResponse = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await raceWithTimeout(Promise.resolve().then(requestFn), timeoutMs, label);
      if (!response || typeof response !== 'object') {
        if (lastError) {
          throw lastError;
        }
        throw new Error(`${label} returned an empty response`);
      }
      if (response.ok || !RETRYABLE_HTTP_STATUSES.has(response.status)) {
        return response;
      }

      lastResponse = response;
      if (attempt >= maxRetries) {
        return response;
      }

      const retryAfterMs = parseRetryAfterMs(response, maxDelayMs);
      const delayMs = computeRetryDelayMs(attempt, {
        retryAfterMs,
        baseDelayMs,
        maxDelayMs,
      });
      await sleep(delayMs);
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries) {
        throw error;
      }
      const delayMs = computeRetryDelayMs(attempt, { baseDelayMs, maxDelayMs });
      await sleep(delayMs);
    }
  }

  if (lastResponse) {
    return lastResponse;
  }
  throw lastError;
}
