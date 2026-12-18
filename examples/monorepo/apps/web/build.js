import { mkdir, readFile, writeFile } from 'node:fs/promises';

// A dependency-free static build: copies the page and stamps the API URL in.
// `shipnode deploy` sets API_URL from `.connect(api)`; set it yourself to build by hand.
const api = process.env.API_URL;
if (!api) {
  throw new Error('API_URL is not set. Deploy with shipnode, or run: API_URL=http://localhost:3010 pnpm build');
}
const html = await readFile(new URL('./src/index.html', import.meta.url), 'utf8');
await mkdir(new URL('./dist/', import.meta.url), { recursive: true });
await writeFile(new URL('./dist/index.html', import.meta.url), html.replaceAll('__API_URL__', api));
console.log('built dist/index.html');
