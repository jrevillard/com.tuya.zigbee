'use strict';

/**
 * Runtime switches for the Apps SDK v3 leak workarounds.
 *
 * Both patches are behavioural changes on the Zigbee radio path, so they must be switchable to
 * run an A/B on the hub: with the patches off the app behaves exactly like the store build.
 *
 * The switch is read at runtime from the app setting `sdk_leak_patch_mode`, so it can be flipped
 * without reinstalling the app:
 *
 *   off      - no patch (store behaviour)
 *   stack    - only the stack-trace shrink (no traffic change)
 *   default  - only the default-response suppression (traffic change)
 *   all      - both (default)
 *
 * See PATCHES_SDK_LEAK.md.
 */

const MODES = {
  off: { stackCapture: false, defaultResponse: false },
  stack: { stackCapture: true, defaultResponse: false },
  default: { stackCapture: false, defaultResponse: true },
  all: { stackCapture: true, defaultResponse: true },
};

/**
 * @param {string} [mode] - One of off | stack | default | all.
 * @returns {{stackCapture: boolean, defaultResponse: boolean}}
 */
function resolve(mode) {
  return MODES[mode] || MODES.all;
}

module.exports = { resolve, MODES };
