# ShipNode examples

Small projects that deploy with a short `shipnode.config.ts`: one `server()`, then the apps. They deploy to the server at `SHIPNODE_HOST` (an IP), and each app gets an `sslip.io` hostname built from it. No example sets a port: shipnode picks a free one and passes it as `PORT`.

| Example | What it shows | URL |
|---|---|---|
| [express-api](./express-api/) | A backend with a health check | `express.<ip>.sslip.io` |
| [nestjs-api](./nestjs-api/) | A backend built on the server (`nest build`) | `nest.<ip>.sslip.io` |
| [nextjs-app](./nextjs-app/) | Next.js server rendering | `next.<ip>.sslip.io` |
| [react-router-app](./react-router-app/) | A static frontend built locally | `spa.<ip>.sslip.io` |
| [monorepo](./monorepo/) | A pnpm workspace: API, worker, static site, Postgres and Redis, joined with `.connect()` | `monorepo.<ip>.sslip.io` |

## Deploy one

```bash
cd examples/<name>
export SHIPNODE_HOST=203.0.113.10   # your server's IP
shipnode validate        # add --json for agents
shipnode plan            # what will happen, with no SSH
shipnode setup           # first time on a fresh server
shipnode deploy
```

The server user is `deploy`; `shipnode setup` creates it the first time.

## Notes

- `pnpm-workspace.yaml` in nestjs-api and react-router-app allows the build scripts that pnpm 10+ blocks by default (`@nestjs/core`, `esbuild`). Without it, `pnpm install` fails with `ERR_PNPM_IGNORED_BUILDS`, on your machine and on the server.
- The nextjs-app and nestjs-api tsconfigs leave `shipnode.config.ts` out. Otherwise Next.js type-checks it during `next build` and fails, and `nest build` moves its output to `dist/src/`.
- The monorepo builds each app with `pnpm --filter "<package>..." run build` and installs once at the workspace root. There is no database password to set: the server generates one on the first deploy. The site's build gets `API_URL` from `.connect(api)`.
