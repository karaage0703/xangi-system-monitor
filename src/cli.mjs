#!/usr/bin/env node
import { resolve } from 'node:path';
import { loadConfig } from './config.mjs';
import { collect } from './collector.mjs';
import { readState } from './state.mjs';
import { startServer } from './server.mjs';
import { effectiveConfig } from './settings.mjs';

const [command, ...args] = process.argv.slice(2);
const usage = 'Usage: node src/cli.mjs <collect [--once]|status|serve> [--workspace PATH]';
try {
  let workspace = process.cwd();
  let once = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--workspace' && args[i + 1] && !args[i + 1].startsWith('--')) workspace = resolve(args[++i]);
    else if (args[i] === '--once' && command === 'collect') once = true;
    else throw new Error(usage);
  }
  if (!['collect', 'status', 'serve'].includes(command)) throw new Error(usage);
  const config = loadConfig(workspace);
  if (command === 'status') console.log(JSON.stringify(await readState((await effectiveConfig(config)).config)));
  else if (command === 'collect') {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
    try { const snapshot = await collect(config, { once, signal: controller.signal }); if (once && snapshot) console.log(JSON.stringify(snapshot)); }
    finally { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
  } else {
    const running = await startServer(config, process.env.XANGI_EXTENSION_AUTH_TOKEN, { workspace: resolve(workspace) });
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await running.close();
      process.stdin.destroy();
    };
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
    process.stdin.once('end', stop); process.stdin.resume();
    console.log(JSON.stringify({ schemaVersion: 2, event: 'ready', id: 'xangi-system-monitor', baseUrl: running.baseUrl, workspace: resolve(workspace) }));
  }
} catch (error) {
  console.error(`System monitor failed: ${error.code === 'EADDRINUSE' ? 'a collector is already running for this state directory' : error.message}`);
  process.exitCode = 1;
}
