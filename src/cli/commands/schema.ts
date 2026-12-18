import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { RESOURCE_CATALOG } from '../../compose/catalog.js';
import { ShipnodeConfigSchema } from '../../config/schema.js';

function readVersion(): string {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'package.json');
  const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (typeof parsed === 'object' && parsed !== null && 'version' in parsed && typeof parsed.version === 'string') {
    return parsed.version;
  }
  throw new Error('package.json has no version');
}

function printHuman(): void {
  const lines: string[] = [];
  for (const entry of RESOURCE_CATALOG) {
    lines.push(`${entry.factory} (${entry.kind}): ${entry.summary}`);
    for (const method of entry.methods) {
      lines.push(`  .${method.name}  ${method.signature}  ${method.summary}`);
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

export async function cmdSchema(options: { json?: boolean }): Promise<void> {
  if (options.json === true) {
    const payload = {
      version: readVersion(),
      resources: RESOURCE_CATALOG,
      config: zodToJsonSchema(ShipnodeConfigSchema),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  printHuman();
}
