# Short config: defaults for everything ShipNode can work out

## Context

A one-server project still wrote a named server with `.ssh()`, `.on()` on every resource, a database name, a port and `remotePath`. The owner asked for the whole config to be simpler. Most of those values can be derived.

## Decision

The smallest complete config is:

```ts
export default defineConfig([
  server('1.2.3.4'),
  backend('shop').domain('api.example.com').connect(postgres()),
]);
```

- **`server(address)`.** When `.ssh()` is not called and the name is an IP address or contains a dot, the name is the SSH host (user `deploy`). A plain name such as `server('production')` without `.ssh()` is still the "has no address" error. IPv6 addresses are accepted as server addresses; rsync targets and URLs bracket them. Reaching a database on another server still needs IPv4 addresses (the deploy-time firewall rules are IPv4 only), and that is reported as a config error with a hint to set `.privateAddress()`.
- **`postgres()` and `redis()`** default their names to `database` and `cache`.
- **`remotePath`** defaults to `/var/www/<project name>`, where the project name is the `name` in the `package.json` next to the config (scope removed, unsafe characters replaced), and to `/var/www/app` when there is none. It is tied to the project, not to the app list, so adding a second app never moves the first.
- **Frontend variables.** Every URL a frontend receives from `.connect()` is also set with the prefixes build tools require: `VITE_`, `NEXT_PUBLIC_` and `PUBLIC_`. `.env()` still wins.
- **Already true, now the documented default:** `.on()` is optional with one server, `.port()` is optional, resources can be written inline.
- **Kept explicit:** the app name (it is the process name and release folder; deriving it from `package.json` would turn a package rename into a second app) and `backend` versus `frontend`.
- `shipnode init`, the README and the docs lead with the short form. The long form is shown for several servers, fleets and monorepos.

## Consequences

A composition config that relied on the old `remotePath` default now resolves to `/var/www/<project name>` instead of `/var/www/app`. Setting `remotePath: '/var/www/app'` keeps the old location. Composition was labelled preview until ADR 0014 and every example set `remotePath`, so this is accepted and called out in the changelog.
