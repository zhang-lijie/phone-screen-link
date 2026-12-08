// Dev helper: copy web/shared assets into the engine's public dir on change.
// `npm start` copies them once at boot; this keeps the feedback loop short.
// Run it alongside a running `npm start`.
import { watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyWeb } from './start.mjs';
import { engineDir } from './setup.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const spec = {
  files: ['index.html', 'app.js', 'styles.css'],
  sharedFiles: ['keys.mjs', 'chat-commands.mjs', 'device-ui.mjs'],
  webDir: join(root, 'web'),
  sharedDir: join(root, 'shared'),
};
const targetDir = join(engineDir(), 'dist', 'public');

function sync(label) {
  try {
    copyWeb(spec, targetDir);
    console.log(`[watch] copied ${label} → ${targetDir}`);
  } catch (err) {
    console.error('[watch] copy failed:', err.message);
  }
}

sync('initial');
for (const dir of [spec.webDir, spec.sharedDir]) {
  watch(dir, { persistent: true }, (_event, filename) => {
    if (filename && /\.(?:js|mjs|css|html)$/.test(filename)) sync(filename);
  });
}
console.log(`[watch] waiting for changes in ${spec.webDir} and ${spec.sharedDir}`);
