import {runCli} from '../../src/cli.js';

/** Runs the CLI in process and returns its exit code and output. */
export async function cli(argv, options = {}) {
  let stdout = '', stderr = '';
  const code = await runCli(argv, {...options, stdout: {write: text => { stdout += text; }}, stderr: {write: text => { stderr += text; }}});
  return {code, stdout, stderr};
}
