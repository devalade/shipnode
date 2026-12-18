import http from 'node:http';
import pg from 'pg';
import { createClient } from 'redis';

// Both URLs come from .connect() in shipnode.config.ts.
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const cache = createClient({ url: process.env.REDIS_URL });
cache.on('error', (error) => console.error('redis', error.message));
await cache.connect();

async function visits() {
  await db.query('create table if not exists visits (id serial primary key, at timestamptz default now())');
  await db.query('insert into visits default values');
  const { rows } = await db.query('select count(*)::int as n from visits');
  return rows[0].n;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/health') {
      await db.query('select 1');
      await cache.ping();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.url === '/api/stats') {
      const total = await visits();
      const jobs = Number(await cache.get('jobs:ticks')) || 0;
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ visits: total, workerTicks: jobs }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: error.message }));
  }
});

server.listen(Number(process.env.PORT ?? 3010), () => {
  console.log(`api listening on ${process.env.PORT ?? 3010}`);
});
