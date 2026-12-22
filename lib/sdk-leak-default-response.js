'use strict';

/**
 * `zigbee-clusters` answers EVERY incoming frame with a default response:
 *
 *   // zigbee-clusters/lib/Endpoint.js
 *   const response = (frame.frameControl.disableDefaultResponse
 *     || (meta && meta.groupId)
 *     || frame.cmdId === 11) ? null : this._makeErrorResponse(frame);
 *
 * On a hub with reporting devices, most of those responses are answers to unsolicited attribute
 * reports (global command 0x0A), so the app sends a frame for every report it receives. Each of
 * those frames is a request the platform never acknowledges, and every unanswered request retains
 * memory for the lifetime of the app -- see
 * https://github.com/athombv/homey-apps-sdk-issues/issues/503
 *
 * ZCL R8 2.5.12.2 does require a default response for a unicast command whose Disable Default
 * Response bit is 0, and both ZHA (zigpy) and Zigbee2MQTT (zigbee-herdsman) send one too. So this
 * is a deliberate trade-off, not a bug fix: it drops a standard-mandated frame in exchange for the
 * memory it retains. It is applied only to *global attribute reports*, which no device waits for.
 *
 * The frame is still delivered to the cluster; only the answer is suppressed. The patch replaces
 * `Endpoint.prototype.handleFrame` and is installed on the prototype, so it survives a reinstall of
 * the dependency.
 */

/** The global command identifier of Report Attributes. */
const REPORT_ATTRIBUTES = 0x0a;

/** Frame control bits. */
const FRAME_TYPE_MASK = 0x03;
const MANUFACTURER_SPECIFIC = 0x04;
const DIRECTION_TO_CLIENT = 0x08;
const DISABLE_DEFAULT_RESPONSE = 0x10;

/**
 * Stops `zigbee-clusters` from answering global attribute reports with a default response.
 *
 * @param {object} [options]
 * @param {boolean} [options.enabled=true] - Set to false to measure the unpatched behaviour.
 * @returns {number} The number of patched prototypes.
 */
function patchDefaultResponse(options = {}) {
  const { enabled = true } = options;

  let patched = 0;

  for (const path of ['zigbee-clusters/lib/Endpoint', 'zigbee-clusters']) {
    let Endpoint;
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      Endpoint = require(path);
    } catch (err) {
      continue;
    }
    if (
      typeof Endpoint !== 'function' ||
      !Endpoint.prototype ||
      typeof Endpoint.prototype.handleFrame !== 'function' ||
      Endpoint.prototype.__defaultResponsePatched
    ) {
      continue;
    }

    const prototype = Endpoint.prototype;
    const original = prototype.handleFrame;

    prototype.handleFrame = async function (clusterId, frame, meta) {
      if (!enabled || !Buffer.isBuffer(frame)) {
        return original.call(this, clusterId, frame, meta);
      }

      const isGlobalReport =
        (frame[0] & FRAME_TYPE_MASK) === 0 && // global command
        (frame[0] & MANUFACTURER_SPECIFIC) === 0 && // not manufacturer specific
        (frame[0] & DIRECTION_TO_CLIENT) !== 0 && // device -> gateway
        frame[2] === REPORT_ATTRIBUTES; // command identifier

      if (!isGlobalReport) return original.call(this, clusterId, frame, meta);

      // The frame is still delivered to the cluster, but it is not answered: a default response
      // here is a frame the platform never acknowledges, and every unacknowledged frame retains
      // memory for good. Setting the Disable Default Response bit tells `zigbee-clusters` not to
      // answer it.
      const marked = Buffer.from(frame);
      marked[0] |= DISABLE_DEFAULT_RESPONSE;

      return original.call(this, clusterId, marked, meta);
    };

    prototype.__defaultResponsePatched = true;
    patched += 1;
    break;
  }

  return patched;
}

module.exports = { patchDefaultResponse };
