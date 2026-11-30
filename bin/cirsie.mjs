#!/usr/bin/env node
// Cirsie command line. See `cirsie --help`.
import {createRequire} from 'node:module';
import {runCli} from '../src/cli.js';
import {serveMcp} from '../src/mcp.js';

const {version} = createRequire(import.meta.url)('../package.json');
process.exitCode = await runCli(process.argv.slice(2), {
  stdout: process.stdout, stderr: process.stderr, version,
  serve: () => serveMcp({version}),
});
