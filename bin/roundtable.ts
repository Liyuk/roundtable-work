#!/usr/bin/env node
import { fileURLToPath } from 'node:url';

import { main } from '../runtime/cli.ts';

const entryPath = fileURLToPath(import.meta.url);
process.exitCode = await main(process.argv.slice(2), { entryPath });