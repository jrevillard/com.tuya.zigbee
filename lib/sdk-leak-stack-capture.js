'use strict';

/**
 * The Apps SDK v3 captures a full stack trace on EVERY request it sends:
 *
 *   // @athombv/homey-apps-sdk-v3/lib/HomeyClient.js
 *   async emit(uri, event, data) {
 *     const { stack = '' } = new Error();   // ~1 KB, retained until the promise settles
 *     return new Promise((resolve, reject) => { this._socket.send({...}, (error, result) => {...}) });
 *   }
 *
 * The platform never confirms a successful Zigbee `sendFrame`, so that promise never settles and
 * the stack trace is retained for the lifetime of the app -- ~1 KB per frame sent, until the app
 * hits the platform's 64 MB V8 heap cap and is killed.
 *
 * The SDK is closed source and its files are not writable from the app sandbox, but it runs in the
 * app's own process, so its behaviour can be patched at runtime: a manager's client is a plain
 * object whose `emit` is an own property, and the stack trace is captured synchronously, before
 * the call returns. Lowering `Error.stackTraceLimit` for the duration of the call therefore shrinks
 * the captured trace to a few bytes instead of ~1 KB, at the cost of the call site in the (rare)
 * error message of a rejected request.
 *
 * The proper fix is in the SDK: capture the stack lazily, on the error path only, and confirm
 * successful `sendFrame` requests so the promise settles.
 * See https://github.com/athombv/homey-apps-sdk-issues/issues/503
 */

/** Managers whose client sends requests the platform may leave unanswered. */
const MANAGERS = ['zigbee', 'api', 'app'];

/** Counters, for the measurement build. */
const stats = { requests: 0, settled: 0, pending: 0, stackBytes: 0, patched: 0 };

/**
 * Patches the SDK so that a request it never answers does not retain a full stack trace.
 *
 * @param {object} homey - The app's Homey instance.
 * @param {boolean} [shrink=true] - When false, the SDK's own capture is left untouched (used to
 * measure the unpatched behaviour).
 * @returns {number} The number of patched client methods.
 */
function patchSdkStackCapture(homey, shrink = true) {
  let patched = 0;

  const patchClient = client => {
    if (!client || typeof client !== 'object') return;

    for (const method of ['emit', 'emitApp']) {
      const original = client[method];
      if (typeof original !== 'function' || original.__stackCapturePatched) continue;

      const wrapped = function (...args) {
        // What the SDK captures, at the same call depth: the same size.
        const { stack = '' } = new Error();
        stats.stackBytes += stack.length;

        const promise = shrink
          ? (() => {
            // The SDK captures the stack synchronously, before it returns, so limiting the stack
            // for the duration of the call is enough to shrink what it retains.
            const limit = Error.stackTraceLimit;
            Error.stackTraceLimit = 0;
            try {
              return original.apply(this, args);
            } finally {
              Error.stackTraceLimit = limit;
            }
          })()
          : original.apply(this, args);

        if (!promise || typeof promise.then !== 'function') return promise;

        stats.requests += 1;
        stats.pending += 1;
        promise.then(
          () => {
            stats.settled += 1;
            stats.pending -= 1;
          },
          () => {
            stats.settled += 1;
            stats.pending -= 1;
          },
        );
        return promise;
      };
      wrapped.__stackCapturePatched = true;
      client[method] = wrapped;
      patched += 1;
      stats.patched += 1;
    }
  };

  for (const name of MANAGERS) {
    const manager = homey && homey[name];
    if (!manager) continue;
    patchClient(manager.__client);
  }

  return patched;
}

/**
 * @returns {object} A copy of the counters.
 */
function patchStats() {
  return { ...stats };
}

module.exports = { patchSdkStackCapture, patchStats };
