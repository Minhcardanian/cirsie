// Reads the verifier key beside an artifact from the file system. src/keys.js decides what the bytes mean.
import {open, stat} from 'node:fs/promises';
import path from 'node:path';
import {keyHeaderBytes, provingSizeFrom, proverKeyName, verifierKeyName} from './keys.js';

/** Where `compact compile` puts the verifier key for an artifact, or null outside a compiler output folder. */
export function verifierKeyPath(artifactPath) {
  const folder = path.dirname(artifactPath);
  const keyName = verifierKeyName(path.basename(folder), path.basename(artifactPath));
  return keyName && path.join(path.dirname(folder), 'keys', keyName);
}

/** @returns {Promise<import('./keys.js').ProvingSize>} */
export async function readProvingSize(artifactPath) {
  const keyPath = verifierKeyPath(artifactPath);
  if (!keyPath) return {status: 'missing'};
  const keyName = path.basename(keyPath);
  let handle;
  try {
    handle = await open(keyPath);
    const info = await handle.stat();
    const key = {isFile: info.isFile(), size: info.size, mtime: info.mtimeMs};
    if (!key.isFile) return provingSizeFrom({keyName, key, artifactMtime: 0});
    const {buffer, bytesRead} = await handle.read(new Uint8Array(keyHeaderBytes), 0, keyHeaderBytes, 0);
    const [artifact, prover] = await Promise.all([stat(artifactPath),
      stat(path.join(path.dirname(keyPath), proverKeyName(keyName))).catch(() => null)]);
    return provingSizeFrom({keyName, key, header: buffer.subarray(0, bytesRead), artifactMtime: artifact.mtimeMs,
      prover: prover && {isFile: prover.isFile(), size: prover.size}});
  } catch (error) {
    if (error.code === 'ENOENT') return {status: 'missing'};
    return {status: 'unreadable', reason: error.message, source: `keys/${keyName}`};
  } finally { await handle?.close(); }
}
