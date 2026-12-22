# Homey SDK v3: every unanswered Zigbee frame permanently retains ~1 KB of heap

**Severity:** memory exhaustion / app crash. Affects any SDK v3 app that sends Zigbee frames at
a non-trivial rate.

## Summary

`HomeyClient.emit()` captures a stack trace on every websocket request and only releases it when
the request settles. On the Zigbee channel, the platform confirms a `sendFrame` request **only
when the device cannot be reached** -- a successful transmission is never confirmed -- so every
successfully sent frame permanently retains a stack trace, a Buffer and the associated
promise/closure objects.

On a Homey Pro (Early 2019), Homey OS 13.6.0, the app `com.tuya.zigbee` (Tuya Zigbee) grew from
25.5 MB to 83.0 MB over 9.75 hours (+5.9 MB/h, strictly monotonic) and then crashed with
`SIGABRT` (V8 "JavaScript heap out of memory"), because the platform caps an app's V8 heap at
64 MB (`--max-old-space-size=64`).

## Where the memory goes

Two V8 heap snapshots of the running app (4.5 min apart, each taken after a forced
`global.gc()`), diffed per `(type, name)`:

```
dMB     dCount      A        B   type
0.180     224    15192   204248  string:HomeyClient.emit (/opt/.../homey-apps-sdk-v3/lib/HomeyClient.js:...)
0.062    1348      8400    73104  object:Buffer
0.057     230    26089    85977  native:system / JSArrayBufferData
0.050    2171    14008    66112  object:Promise
0.045    1945      7944    54624  hidden:system / PromiseReaction
```

The retained `HomeyClient.emit` strings grew 15 KB -> 204 KB. They survive a forced GC, so they
are genuinely retained.

## Mechanism

`@athombv/homey-apps-sdk-v3/lib/HomeyClient.js`:

```js
async emit(uri, event, data) {
  const { stack = '' } = new Error();     // ~1 KB captured on EVERY request

  return new Promise((resolve, reject) => {
    this._socket.send({ type: 'request', uri, event, data }, (error, result) => {
      ...
    });
  });
}
```

`stack` is captured unconditionally and is only released when the promise settles.

The platform does answer, but only on failure. Instrumenting the rejections shows the daemon
replying with an error after the Zigbee read timeout:

```
sendFrame: "L'appareil est injoignable." (device unreachable)
  at Remote Process
  at HomeyClient.emit (/opt/.../homey-apps-sdk-v3/lib/HomeyClient.js:82:28)
  at Object.emit (/opt/.../homey-apps-sdk-v3/manager/zigbee.js:170:30)
```

so the behaviour is:

* the target device is **unreachable** -> the daemon replies with an error after ~25 s -> the
  promise settles -> nothing is retained;
* the target device **answers** -> the daemon sends **no reply at all** -> the promise stays
  pending forever -> the stack trace, the Buffer and the closure are retained.

The Zigbee manager of the SDK (`manager/zigbee.js`) forwards outgoing frames like this:

```js
const client = {
  emit: async (event, data) => {
    return this.__client.emit(event, { ...data, token });
  },
};
```

but its `_onEvent()` only handles `handleFrame`; every other event falls through to:

```js
default: {
  node.emit(`${event}`);      // broadcast, no reply
}
```

So the app sends a *request* for `sendFrame`, the platform never replies, the socket callback is
never invoked, and the promise stays pending forever -- keeping the stack trace alive.

Measured on the running app:

```
sendFrame : n=20  resolved=0  rejected=12  pending=8
capValue  : n=5   resolved=5  rejected=0   -> the websocket itself works fine
raw.byEvent = { sendFrame: 20 }             -> 100 % of the Zigbee emits
```

`resolved=0` over twenty sends: a successful frame transmission is never confirmed.

The pending count grows monotonically (20 -> 57 -> 60 over three minutes on an otherwise idle
hub). The retained stacks all originate from:

```
HomeyClient.emit
  <- Object.emit (SDK manager/zigbee.js:170)
  <- ZigBeeNode.sendFrame
  <- Node.sendFrame (zigbee-clusters/lib/Node.js:55)
  <- Endpoint.sendFrame (zigbee-clusters/lib/Endpoint.js:94)
```

`Endpoint.handleFrame` sends a `defaultResponse` for every incoming frame, so each frame the app
receives produces one more unanswered `sendFrame`.

## Reproduction

1. Homey Pro (Early 2019), Homey OS 13.6.0.
2. Install `com.tuya.zigbee` 0.4.1 (any SDK v3 Zigbee app works).
3. With at least one Zigbee device reporting periodically, observe the app's memory through
   Insights (`homey:manager:apps:<app id>-memusage`): it grows linearly.
4. Instrument `ZigBeeNode.sendFrame` to count how many of its promises settle:
   `resolved=0`, `rejected` grows only as the Zigbee read timeout (25 s) expires.

## Suggested fixes

**1. Don't capture a stack trace for every request.**
`HomeyClient.emit` only needs it to enrich an error message. Building it lazily (on the error
path) or capturing it only for the error branch removes the per-request retention entirely.

**2. Answer `sendFrame` requests.**
The platform's Zigbee manager should reply to a `sendFrame` request (as it does for other
request events) instead of treating it as a broadcast. This makes the promise settle and releases
the frame, the Buffer and the closure immediately.

**3. Add a timeout / cleanup for unanswered requests.**
A request that is never answered should not keep its payload alive indefinitely.

## Impact

The leak is proportional to the frame rate of the app, so it is only visible in apps that send a
lot of Zigbee frames -- but it is unbounded and always ends in an app crash (and with it, all
the devices of that app going offline).

## Related public reports

* `JohanBendz/com.tuya.zigbee#301` -- "Memory leak?" (same symptom: app paused/killed by Homey
  as memory grows; cause identified as described above).
* `athombv/node-homey-zigbeedriver#201` -- the app-side amplifier (a driver re-arm loop that
  raises the frame rate).
