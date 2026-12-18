import { createClient } from 'redis';

// REDIS_URL comes from .connect(cache) in shipnode.config.ts.
const cache = createClient({ url: process.env.REDIS_URL });
cache.on('error', (error) => console.error('redis', error.message));
await cache.connect();

setInterval(async () => {
  const ticks = await cache.incr('jobs:ticks');
  console.log(`tick ${ticks}`);
}, 5000);
