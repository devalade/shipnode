// Put tui inside dist, so the published CLI does not depend on it (ADR 0042).
import { copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));

await build({
  entryPoints: [path('../src/vendor/tui.ts')],
  outfile: path('../dist/vendor/tui.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  // The CLI's own floor, below the Node 24 tui asks for.
  target: 'node18',
  sourcemap: false,
});
await copyFile(path('../node_modules/tui/LICENSE'), path('../dist/vendor/tui.LICENSE'));
