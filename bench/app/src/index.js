// The app every ShipNode benchmark deploys. Three routes, three kinds of work:
//   /      a small JSON answer             (how fast is the path to the app?)
//   /work  a few ms of CPU                 (what a busy route costs)
//   /db    one indexed read from Postgres  (app and database together)
//   /write one insert into Postgres        (used by the failover test)
const http = require('node:http');
const os = require('node:os');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const HOST = os.hostname();
const ROWS = 100000;
const WORK_ROUNDS = Number(process.env.WORK_ROUNDS || 2000);

let pool;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  // Without these a query sent to a server that lost power waits for minutes.
  pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 2000, query_timeout: 3000, keepAlive: true });
  pool.on('error', (error) => console.error('postgres:', error.message));
}

let writable;
let seeded;
function seed() {
  seeded ??= (async () => {
    await pool.query('CREATE TABLE IF NOT EXISTS items (id int PRIMARY KEY, name text NOT NULL, price int NOT NULL)');
    // One instance seeds; the others wait on the same lock and find the rows there.
    await pool.query('SELECT pg_advisory_lock(4794)');
    try {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM items');
      if (rows[0].n < ROWS) {
        await pool.query(
          "INSERT INTO items SELECT i, 'item ' || i, (i * 37) % 1000 FROM generate_series(1, $1) AS i ON CONFLICT DO NOTHING",
          [ROWS],
        );
      }
    } finally {
      await pool.query('SELECT pg_advisory_unlock(4794)');
    }
  })().catch((error) => {
    seeded = undefined;
    throw error;
  });
  return seeded;
}

function work() {
  // Rounds of SHA-256 over 4 KB. The default takes a few milliseconds of one vCPU.
  let block = Buffer.alloc(4096, 1);
  let digest;
  for (let i = 0; i < WORK_ROUNDS; i += 1) {
    digest = crypto.createHash('sha256').update(block).digest();
    block[i % 4096] = digest[0];
  }
  return digest.toString('hex').slice(0, 16);
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    if (path === '/' || path === '/health') {
      return send(res, 200, { ok: true, host: HOST });
    }
    if (path === '/work') {
      return send(res, 200, { ok: true, host: HOST, digest: work() });
    }
    if (path === '/db') {
      if (!pool) {
        return send(res, 503, { ok: false, error: 'no DATABASE_URL' });
      }
      await seed();
      const id = 1 + Math.floor(Math.random() * ROWS);
      const { rows } = await pool.query('SELECT id, name, price FROM items WHERE id = $1', [id]);
      return send(res, 200, { ok: true, host: HOST, item: rows[0] });
    }
    if (path === '/write') {
      if (!pool) {
        return send(res, 503, { ok: false, error: 'no DATABASE_URL' });
      }
      writable ??= pool.query('CREATE TABLE IF NOT EXISTS writes (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())')
        .catch((error) => { writable = undefined; throw error; });
      await writable;
      const { rows } = await pool.query('INSERT INTO writes DEFAULT VALUES RETURNING id');
      return send(res, 200, { ok: true, host: HOST, id: Number(rows[0].id) });
    }
    return send(res, 404, { ok: false });
  } catch (error) {
    return send(res, 500, { ok: false, error: error.message });
  }
});

server.keepAliveTimeout = 65000;
server.listen(PORT, () => console.log(`bench app on ${PORT}`));

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
