// Keep the installed entry point, process identity and native dependency paths.
// A release only becomes active once it owns the local control API.
import path from 'node:path';
import { aiomneHome } from './config.js';
import { launchInstalled } from './update-launcher.js';

const entry = process.argv[1];
if (!entry || process.argv.includes('--help') || process.argv.includes('-h') ||
    !launchInstalled(path.join(aiomneHome(), 'updates'), path.resolve(entry))) {
  void import('./daemon.js').then(agent => agent.start(() => {})).catch(() => {
    console.error('[agent] failed to load the built-in client');
    process.exit(2);
  });
}
