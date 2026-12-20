# Composition is the only front door

## Context

ADR 0012 added the composition API next to the 3.x builder. The README, `shipnode init` and most of the docs kept teaching the builder, while the examples used composition. A new user learned one API and then met the other. Composition also lacked settings the builder had, so it could not replace it.

## Decision

`defineConfig([...resources], options)` is the one documented way to write a config.

- `shipnode init` and `shipnode up` generate a composition config.
- The README, the website docs and the examples show composition only.
- Composition gains every setting the builder had: `envFile`, `sharedDirs`, `sharedFiles`, `keepReleases`, `blueGreenRetention`, the blue-green alternate port with `.zeroDowntime(port)`, health check options and off, `maxMemory`, `plainHttp`, `caddy`, `beforeFleet`, `afterFleet`, extra processes inside a backend with `placement`, a custom Docker `accessory()`, and `installCommand`, `registry` and `aliases` in the options.
- The builder (`shipnode`, `app()`, `ShipnodeBuilder`, `ShipnodeAppBuilder`, `defineConfig(builder)`) is deprecated, not removed. Existing 3.x configs keep loading and deploying unchanged. It leaves the public API in the next major version.
- New settings land on composition only.

## Consequences

One API to learn, document and test against. Builder users get a deprecation notice in their editor and a migration page, with no forced change in 3.x.
