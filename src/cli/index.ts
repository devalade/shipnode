#!/usr/bin/env node

import { program } from './program.js';

if (process.argv.length <= 2) {
  program.outputHelp();
  process.exit(0);
}

await program.parseAsync();
