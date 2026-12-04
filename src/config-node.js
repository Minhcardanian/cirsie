import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';
import {maxConfigBytes, parseConfigBytes} from './config.js';

export async function readProjectConfig(cwd) {
  let handle;
  try {
    handle = await open(path.join(cwd, '.cirsie.json'), constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error('.cirsie.json must be a regular file.');
    if (stat.size > maxConfigBytes) throw Error('.cirsie.json exceeds 256 KiB.');
    return parseConfigBytes(await handle.readFile());
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { await handle?.close(); }
}
