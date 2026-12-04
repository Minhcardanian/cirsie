// Packages the VSIX, installs it into an isolated VS Code profile and runs tests/vscode-smoke.cjs.
// Usage: npm run test:vscode [-- <version>]   e.g. `npm run test:vscode -- 1.85.0`. Defaults to stable.
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests} from '@vscode/test-electron';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2] ?? process.env.CIRSIE_VSCODE_VERSION ?? 'stable';
const work = await mkdtemp(path.join(tmpdir(), 'cirsie-smoke-'));
const vsix = path.join(work, 'cirsie.vsix');
const userData = path.join(work, 'user-data'), extensions = path.join(work, 'extensions');
const workspace = path.join(work, 'workspace');
// An empty development extension hosts the test runner, so the installed VSIX is what gets exercised.
const runnerHost = path.join(work, 'cirsie-smoke-host');
const settingsDir = path.join(userData, 'User');
await Promise.all([mkdir(workspace), mkdir(runnerHost), mkdir(settingsDir, {recursive: true})]);
await writeFile(path.join(settingsDir, 'settings.json'), JSON.stringify({
  'workbench.startupEditor': 'none', 'chat.disableAIFeatures': true, 'telemetry.telemetryLevel': 'off',
}));
await writeFile(path.join(runnerHost, 'package.json'), JSON.stringify({
  name: 'cirsie-smoke-host', publisher: 'test', version: '0.0.0', engines: {vscode: '^1.85.0'},
}));

execFileSync('npx', ['vsce', 'package', '--no-dependencies', '--out', vsix], {cwd: root, stdio: 'inherit'});
const executable = await downloadAndUnzipVSCode(version);
// Only the CLI path is reused. The default profile flags it returns are replaced by the isolated profile.
const [cli] = resolveCliArgsFromVSCodeExecutablePath(executable);
const profile = ['--user-data-dir', userData, '--extensions-dir', extensions];
// The Linux build asks for confirmation under WSL. The smoke run deliberately uses it there.
const env = {...process.env, DONT_PROMPT_WSL_INSTALL: '1'};
execFileSync(cli, [...profile, '--install-extension', vsix, '--force'], {stdio: 'inherit', env});
process.env.DONT_PROMPT_WSL_INSTALL = '1';

await runTests({
  vscodeExecutablePath: executable,
  extensionDevelopmentPath: runnerHost,
  extensionTestsPath: path.join(root, 'tests', 'vscode-smoke.cjs'),
  launchArgs: [workspace, ...profile, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
});
console.log(`Smoke profile: ${work}`);
