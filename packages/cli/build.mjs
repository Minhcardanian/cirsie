import {chmod, copyFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import extension from '../../package.json' with {type: 'json'};
import cli from './package.json' with {type: 'json'};

if (cli.version !== extension.version) throw new Error('Use the same version for the CLI and extension.');
const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = new URL('./dist/', import.meta.url);
await build({
  root, configFile: false, publicDir: false, logLevel: 'warn',
  build: {
    ssr: 'bin/cirsie.mjs', outDir: fileURLToPath(dist), emptyOutDir: false,
    rollupOptions: {output: {format: 'es', entryFileNames: 'cirsie.mjs', inlineDynamicImports: true}},
  },
});
await chmod(new URL('cirsie.mjs', dist), 0o755);
await copyFile(new URL('../../LICENSE', import.meta.url), new URL('./LICENSE', import.meta.url));
