# 0028: Autoscale judges a Watt app by its event loop

Date: 2026-12-21. Status: accepted. Extends ADR 0023.

## Context

`autoscale` compares the 5-minute load per core with `load`. A Node.js worker is full when its event loop is, and one worker uses one core: with one worker on two cores the app can be full while the server shows about 50%. On real servers a Watt app reached 100% event loop use in about ten seconds while the 5-minute load stayed at or below 26% for the whole 45-second run (ADR 0009).

## Decision

- An app with `.watt()` and `.autoscale()` is judged by its event loop use. `load` is then the event loop use to keep, in percent. There is no new option. PM2 stays the default runtime, and PM2 apps are still judged by server load.
- The number is the mean over the app's workers on a server, then over the servers that gave one.
- Watt's gauge covers the time since anyone last read it. ShipNode reads it twice, 30 seconds apart, and uses the second value. A pass on a fleet with a Watt app takes about 30 seconds longer.
- If the number cannot be read on some servers, the fleet may grow but not shrink. If it cannot be read anywhere, that app holds the current size and the pass says so. ShipNode does not fall back to server load: a crashed app has a low load, and the fleet would shrink.
- With several autoscaled apps on a fleet, the highest wanted count still wins.
- Server load is still read. It tells whether the server answers, which `replaceAfter` needs.

## Consequences

- Watt apps with `.autoscale()` can get a different server count on the next pass with an unchanged config.
- Thirty seconds reacts fast, so a short burst during a pass can add servers. They go away one per pass, after the 10-minute cooldown.
- Work outside the event loop (worker threads, native code, another app on the same server) is not seen for a Watt app.
