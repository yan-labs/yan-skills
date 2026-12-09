// Read-only fast path: avoid loading the executor command graph for queries.
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadRuntimeEnv } from './env.mjs';
import { pendingRows } from './requests.mjs';
loadRuntimeEnv(fileURLToPath(new URL('../', import.meta.url)), homedir());
console.log(JSON.stringify(pendingRows(), null, 2));
