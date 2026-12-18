# Next.js SSR Example

Next.js application with server-side rendering for ShipNode deployment.

## Features

- Server-side rendering (SSR)
- React Server Components
- Standalone output for deployment
- App Router (Next.js 14+)

## Local Development

```bash
pnpm install
pnpm dev
```

Server runs on `http://localhost:3000`

## Build

```bash
pnpm build
```

This creates a standalone build optimized for deployment.

## Deployment with ShipNode

```bash
shipnode deploy
```

`shipnode.config.ts` deploys this as a backend (server rendering); see the port and domain there.

## Configuration

- `next.config.js` uses `output: 'standalone'` for optimized deployment
- SSR requires backend configuration in ShipNode
