#!/usr/bin/env node
export { CodexRelayDispatcher, RelayDispatcher, normalizeTaskListInput } from '../../../lib/pipeline.js';
import { runDispatcherCli } from '../../../lib/pipeline.js';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode=await runDispatcherCli();
