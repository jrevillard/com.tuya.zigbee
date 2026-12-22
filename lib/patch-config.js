'use strict';

/**
 * Runtime switches for the Apps SDK v3 leak workarounds.
 *
 * Both patches are behavioural changes on the Zigbee radio path, so they must be switchable to
 * run an A/B on the hub: with the patches off the app behaves exactly like the store build.
 *
 *   stackCapture   - shrink the stack trace the SDK captures on every request
 *   defaultResponse- stop answering global attribute reports with a default response
 *
 * See PATCHES_SDK_LEAK.md.
 */
module.exports = {
  stackCapture: true,
  defaultResponse: true,
};
