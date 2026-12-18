# Express API Example

Minimal Express.js API demonstrating ShipNode deployment.

## Features

- Health check endpoint (`/health`)
- JSON API responses
- Environment-based port configuration

## Local Development

```bash
pnpm install
pnpm dev
```

Server runs on `http://localhost:3000`

## Deployment with ShipNode

```bash
shipnode deploy
```

`shipnode.config.ts` deploys this as a backend; see the port and domain there.

## Endpoints

- `GET /` - Welcome message
- `GET /health` - Health check
