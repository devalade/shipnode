# ShipNode examples

Small projects that deploy with `shipnode.config.ts` and the composition API. They all deploy to one shared example server, and each app gets its own `sslip.io` hostname.

| Example | What it shows | URL |
|---|---|---|
| [express-api](./express-api/) | A backend with a health check | `express.95.217.10.236.sslip.io` |
| [nestjs-api](./nestjs-api/) | A backend built on the server (`nest build`) | `nest.95.217.10.236.sslip.io` |
| [nextjs-app](./nextjs-app/) | Next.js server rendering | `next.95.217.10.236.sslip.io` |
| [react-router-app](./react-router-app/) | A static frontend built locally | `spa.95.217.10.236.sslip.io` |
| [monorepo](./monorepo/) | A pnpm workspace: API, worker, static site, Postgres and Redis, joined with `.connect()` | `monorepo.95.217.10.236.sslip.io` |

## Deploy one

```bash
cd examples/<name>
shipnode validate        # add --json for agents
shipnode plan            # what will happen, with no SSH
shipnode setup           # first time on a fresh server
shipnode deploy
```

`SHIPNODE_HOST=<ip or host>` points an example at your own server. The URLs above only work on the shared server.

## Notes

- `pnpm-workspace.yaml` in nestjs-api and react-router-app allows the build scripts that pnpm 10+ blocks by default (`@nestjs/core`, `esbuild`). Without it, `pnpm install` fails with `ERR_PNPM_IGNORED_BUILDS`, on your machine and on the server.
- The nextjs-app and nestjs-api tsconfigs leave `shipnode.config.ts` out. Otherwise Next.js type-checks it during `next build` and fails, and `nest build` moves its output to `dist/src/`.
- The monorepo builds each app with `pnpm --filter "<package>..." run build` and installs once at the workspace root. Its Postgres password falls back to a placeholder; set `DB_PASSWORD` for anything real.
