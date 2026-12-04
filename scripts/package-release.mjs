import {execFileSync} from 'node:child_process';
import {constants} from 'node:fs';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import extension from '../package.json' with {type: 'json'};
import cli from '../packages/cli/package.json' with {type: 'json'};

const root = fileURLToPath(new URL('../', import.meta.url));
const usage = 'npm run package:release -- --out <directory> --graph <capture.png> --comparison <capture.png>';
const images = {graph: 'cirsie-graph.png', comparison: 'cirsie-comparison.png'};

async function readScreenshot(option, filename) {
  let bytes;
  try {
    bytes = await readFile(filename);
  } catch (error) {
    throw new Error(`Could not read the --${option} capture "${filename}" (${error.code}).`);
  }
  const signature = '89504e470d0a1a0a';
  const trailer = '0000000049454e44ae426082';
  if (bytes.subarray(0, 8).toString('hex') !== signature || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes.subarray(-12).toString('hex') !== trailer) {
    throw new Error(`The --${option} capture "${filename}" must be a complete PNG.`);
  }
  return bytes;
}

// npm sets npm_execpath for package scripts. A direct Node invocation also works.
export function runNpm(args, options) {
  const npmCli = process.env.npm_execpath || (process.platform === 'win32' &&
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  return npmCli ? execFileSync(process.execPath, [npmCli, ...args], options) : execFileSync('npm', args, options);
}

async function assemble() {
  const {values} = parseArgs({options: {
    out: {type: 'string'}, graph: {type: 'string'}, comparison: {type: 'string'}, help: {type: 'boolean', short: 'h'},
  }});
  if (values.help) { console.log(usage); return; }
  for (const option of ['out', ...Object.keys(images)]) {
    if (!values[option]) throw new Error(`Missing --${option}.\n${usage}`);
  }
  const captures = new Map();
  for (const [option, name] of Object.entries(images)) captures.set(name, await readScreenshot(option, values[option]));
  const releaseUrl = extension.repository.url.replace(/\.git$/, '') + '/releases/download/v' + extension.version;
  if (extension.vsce.baseImagesUrl !== releaseUrl || cli.version !== extension.version) {
    throw new Error(`Align the CLI version and VSIX image URL with extension version ${extension.version}.`);
  }
  const markdown = await readFile(path.join(root, extension.vsce.readmePath), 'utf8');
  const {marked} = await import('marked');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cirsie · Marketplace preview</title>
<style>body{font:1rem/1.6 system-ui,sans-serif;max-width:54rem;margin:2rem auto;padding:0 1rem}img{max-width:100%;height:auto}code{overflow-wrap:anywhere}</style>
</head><body><main>${marked.parse(markdown)}</main></body></html>\n`;

  const stage = await mkdtemp(path.join(tmpdir(), 'cirsie-release-'));
  const output = path.resolve(values.out);
  const copied = [];
  try {
    const vsix = `${extension.name}-${extension.version}.vsix`;
    const {createVSIX} = await import('@vscode/vsce');
    await createVSIX({cwd: root, packagePath: path.join(stage, vsix), dependencies: false});
    runNpm(['pack', './packages/cli', '--offline', '--pack-destination', stage], {cwd: root, stdio: 'inherit'});
    const tarball = `${cli.name}-${cli.version}.tgz`;
    for (const [name, data] of captures) await writeFile(path.join(stage, name), data);
    await writeFile(path.join(stage, 'marketplace-preview.html'), html);
    await mkdir(output, {recursive: true});
    for (const name of [vsix, tarball, ...captures.keys(), 'marketplace-preview.html']) {
      const target = path.join(output, name);
      try {
        await copyFile(path.join(stage, name), target, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code === 'EEXIST') throw new Error(`"${target}" already exists. Choose a fresh output directory.`);
        throw error;
      }
      copied.push(target);
    }
    console.log(`Release files: ${output}\nOffline preview: ${path.join(output, 'marketplace-preview.html')}`);
  } catch (error) {
    for (const file of copied) await rm(file, {force: true});
    throw error;
  } finally {
    await rm(stage, {recursive: true, force: true});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await assemble(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
