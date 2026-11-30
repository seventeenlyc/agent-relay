export * from './codex-package/lib/index.js';
import { startMcpStdioServer } from './codex-package/lib/index.js';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) startMcpStdioServer();
