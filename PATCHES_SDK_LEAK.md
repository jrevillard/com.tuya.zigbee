# Patches for the V8 heap leak in `com.tuya.zigbee`

## The leak

`@athombv/homey-apps-sdk-v3/lib/HomeyClient.js` captures a stack trace on **every** request:

```js
async emit(uri, event, data) {
  const { stack = '' } = new Error();   // ~1 KB captured on EVERY request
  return new Promise((resolve, reject) => {
    this._socket.send({ type: 'request', uri, event, data: ... }, (error, result) => { ... });
  });
}
```

`stack` is released only when the promise settles. The platform's Zigbee manager answers a
`sendFrame` request only when the device cannot be reached -- a *successful* transmission is never
confirmed -- so the request stays open forever and the stack trace, the frame Buffer and the
promise are retained for the lifetime of the app.

Measured on a Homey Pro (Early 2019), Homey OS 13.6.0, `com.tuya.zigbee` 0.4.1, 33 devices:
the app grew from **25.5 MB to 83.0 MB over 9.75 hours** (+5.9 MB/h, strictly monotonic) and was
then killed with `SIGABRT` -- a V8 "JavaScript heap out of memory" -- because the platform caps an
app's V8 heap at 64 MB. Every device of the app goes offline with it.

Root cause and the SDK-side fix: https://github.com/athombv/homey-apps-sdk-issues/issues/503

## The two patches

The SDK is closed source and its files are not writable from the app sandbox, but it runs in the
app's own process, so its behaviour can be patched at runtime. Both patches are installed on
prototypes, so they survive a reinstall of the dependency.

### 1. `lib/patchSdkStackCapture.js` -- shrink the captured stack

A manager's client is a plain object whose `emit` is an own property, and the stack trace is
captured synchronously, before the call returns. Lowering `Error.stackTraceLimit` for the duration
of the call therefore shrinks the captured trace from ~1 KB to a few bytes.

Cost: the call site is lost from the error message of a rejected request (rare).

### 2. `lib/patchDefaultResponse.js` -- do not answer attribute reports

`zigbee-clusters` answers **every** incoming frame with a default response. On a hub with
reporting devices, most of those are answers to unsolicited attribute reports (global command
0x0A), so the app sends a frame for every report it receives -- and each of those frames is an
unanswered request that retains memory for good.

The patch sets the Disable Default Response bit on global attribute reports before handing them to
`zigbee-clusters`. The report is still delivered to the cluster; only the answer is dropped.

**This is a deliberate trade-off, not a bug fix.** ZCL R8 2.5.12.2 does require a default response
for a unicast command whose Disable Default Response bit is 0, and both ZHA (zigpy) and
Zigbee2MQTT (zigbee-herdsman) send one too.

## Measured, on the same hub, same period, same devices

Three runs, each with a forced GC before every reading, so only what is genuinely retained counts.

| run | unanswered requests | heap after forced GC | requests/min |
|---|---|---|---|
| A. no patch | 21 -> 427 | 8.42 -> 10.01 MB | 51 |
| B. SDK stack shrink only | 68 -> 1135 | 8.53 -> 11.73 MB | 97 |
| C. both patches | 23 -> 70 | 8.40 -> 8.58 MB | **7** |

* **B** alone: the retained bytes per unanswered request drop from **4.01 KB to 3.06 KB** (-24 %).
  The stack is only part of it: the serialized frame Buffer and the promise are retained by the
  socket's pending-request map, and only the platform can release those.
* **C**: the frame rate drops by **86 %** (51 -> 7 requests/min), because the default responses to
  attribute reports were the bulk of the outgoing traffic. The heap stays flat where the reference
  grew by 1.59 MB in 9 minutes.

No functional regression: the attribute reports are still delivered, the temperature and humidity
values keep updating, and all 33 devices stay ready (32 `ready: true`, `temperaturesensor_ths317`
untouched).

## Base version

Built on `develop-0.4.4` (branch `fix/heap-leak-sdk-patches` of `jrevillard/com.tuya.zigbee`).

0.4.4 is the first branch that carries the siren re-arm fix (`a724a90`, PR #1670), which removes
two of the three re-arm sites, and it also ships the native `temperature_probe_owon_ths317`
driver. `app.js`, the siren driver and `lib/TuyaSpecificCluster.js` are byte-identical between
0.4.1 and 0.4.4, so the patches apply unchanged.

## Status

Both patches are **not** upstreamable as they stand: patch 1 works around an SDK bug that Athom
should fix (issue #503), and patch 2 deviates from ZCL R8 2.5.12.2. They are a way to keep the hub
alive until the SDK acknowledges `sendFrame` requests.

The upstream fix remains the real one: https://github.com/athombv/homey-apps-sdk-issues/issues/503
