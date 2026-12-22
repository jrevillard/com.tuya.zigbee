'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Endpoint = require('zigbee-clusters/lib/Endpoint');
const OnOffCluster = require('zigbee-clusters/lib/clusters/onOff');
const { patchDefaultResponse } = require('../lib/sdk-leak-default-response');
const { patchSdkStackCapture } = require('../lib/sdk-leak-stack-capture');

/** An endpoint that records the frames it sends instead of putting them on the air. */
function recordingEndpoint() {
  const sent = [];
  const endpoint = new Endpoint(
    { sendFrame: async (endpointId, clusterId, data) => { sent.push(Buffer.from(data).toString('hex')); } },
    { endpointId: 1, inputClusters: [OnOffCluster.ID] },
  );
  return { endpoint, sent };
}

// Frame control: bit 3 = direction to client (device -> gateway), bit 4 = disable default response.
const GLOBAL_REPORT = Buffer.from([0x08, 0x2a, 0x0a, 0x00, 0x00, 0x10, 0x01]);
const CLUSTER_SPECIFIC_FRAME = Buffer.from([0x0c, 0x2a, 0x01, 0x00, 0x00, 0x10, 0x01]);

test('a global attribute report is not answered with a default response', async () => {
  patchDefaultResponse();

  const { endpoint, sent } = recordingEndpoint();
  await endpoint.handleFrame(OnOffCluster.ID, GLOBAL_REPORT, { dstEndpoint: 1 });

  assert.deepEqual(sent, [], 'no frame may be sent for a global attribute report');
});

test('a default response is still sent for a frame that is not an attribute report', async () => {
  patchDefaultResponse();

  const { endpoint, sent } = recordingEndpoint();
  await endpoint.handleFrame(OnOffCluster.ID, CLUSTER_SPECIFIC_FRAME, { dstEndpoint: 1 });

  assert.equal(sent.length, 1, 'the answer to a cluster specific frame must be kept');
});

test('the SDK captures a stack trace of a few bytes instead of ~1 KB', async () => {
  const homey = {
    zigbee: {
      __client: {
        emit() {
          const { stack = '' } = new Error();
          return Promise.resolve(stack.length);
        },
      },
    },
  };

  assert.equal(patchSdkStackCapture(homey), 1, 'the SDK client must be patched');

  const stackLength = await homey.zigbee.__client.emit();
  assert.ok(stackLength < 100, `the captured stack must be tiny, got ${stackLength} bytes`);
});

test('the SDK stack capture is restored after the call', async () => {
  const limit = Error.stackTraceLimit;
  const homey = {
    zigbee: {
      __client: {
        emit() {
          const { stack = '' } = new Error();
          return Promise.resolve(stack.length);
        },
      },
    },
  };

  patchSdkStackCapture(homey);
  await homey.zigbee.__client.emit();

  assert.equal(Error.stackTraceLimit, limit, 'Error.stackTraceLimit must be left as it was');
});
