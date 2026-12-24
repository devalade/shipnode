# `autoscale` grows on the 1-minute load and shrinks on the 5-minute load

## Context

ADR 0023 measured a fleet by the 5-minute load average of its servers. That number is slow by design. In a benchmark on real Hetzner servers (2026-12-23), a steady 400 requests per second started on a fleet of two, and the measured load only passed the limit on the pass 4 minutes later. The third server took traffic 6 and a half minutes after the load began.

## Decision

- Each server now reports its 1-minute and its 5-minute load average. Its load is the higher of the two, divided by its cores. Everything after that is unchanged: the mean over the servers, the 10% band, `ceil(current × measured ÷ target)`, one server down per pass, the 10 minute cooldown.
- Taking the higher one gives two different speeds from one number:
  - **Up is fast.** A fleet that gets busy shows it in the 1-minute load after about a minute.
  - **Down is slow.** A fleet that goes quiet is seen as quiet only when the 5-minute load has come down too. One calm minute removes nothing.
- A short burst of about a minute can now add a server that the 5-minute load would have ignored. That server is removed again after the cooldown. We accept the cost of a server for a few minutes over slow answers for several.
- Watt apps are not changed. They are judged by event loop use over 30 seconds (ADR 0028).

## Measured on real Hetzner servers, 2026-12-23

Fleet of two CPX22 (2 vCPU, 4 GB) behind the balancer, `autoscale({ min: 2, max: 3, load: 60 })`, one pass per minute, 400 requests per second on a route that costs about 8 ms of CPU. Raw output in `bench/results/autoscale-*`.

| | 5-minute load (before) | Higher of 1 and 5 minutes (now) |
|---|---|---|
| Pass that decided to grow | 4 min 00 s after the load began | 1 min 00 s |
| Third server serving | 6 min 27 s | 4 min 03 s |
| Third server removed after the load stopped | 4 min 26 s | 5 min 03 s |
| Requests answered in 24 minutes | 575,933 | 575,919 |

No request got an error status in either run. A few (5 and 3) were lost on a connection the balancer closed while it reloaded to add the server.

## Status

Accepted. Replaces the measurement of ADR 0023; the rest of ADR 0023 stands.
