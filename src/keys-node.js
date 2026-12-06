import {open, stat} from 'node:fs/promises';
import path from 'node:path';
import {readVerifierKey} from './keys.js';

/** Header bytes needed by readVerifierKey. */
export const keyHeaderBytes = 64;

/**
 * Where `compact compile` puts the verifier key for build/zkir/<name>.zkir: build/keys/<name>.verifier.
 * Returns null for an artifact outside a compiler output folder.
 */
export function verifierKeyPath(artifactPath) {
  const folder = path.dirname(artifactPath);
  if (path.basename(folder) !== 'zkir') return null;
  const name = path.basename(artifactPath).replace(/\.zkir$/, '');
  return path.join(path.dirname(folder), 'keys', name + '.verifier');
}

/** @returns {Promise<import('./keys.js').ProvingSize>} */
export async function readProvingSize(artifactPath) {
  const keyPath = verifierKeyPath(artifactPath);
  if (!keyPath) return {status: 'missing'};
  const source = path.join('keys', path.basename(keyPath));
  let handle;
  try {
    handle = await open(keyPath);
    const info = await handle.stat();
    if (!info.isFile()) return {status: 'unreadable', reason: 'not a regular file', source};
    const {buffer, bytesRead} = await handle.read(new Uint8Array(keyHeaderBytes), 0, keyHeaderBytes, 0);
    const key = readVerifierKey(buffer.subarray(0, bytesRead));
    if ('reason' in key) return {status: 'unreadable', reason: key.reason, source};
    const [artifact, prover] = await Promise.all([stat(artifactPath),
      stat(keyPath.replace(/\.verifier$/, '.prover')).catch(() => null)]);
    return {status: 'read', ...key, keyBytes: info.size, source,
      ...(prover?.isFile() ? {proverKeyBytes: prover.size} : {}),
      ...(info.mtimeMs < artifact.mtimeMs ? {stale: true} : {})};
  } catch (error) {
    if (error.code === 'ENOENT') return {status: 'missing'};
    return {status: 'unreadable', reason: error.message, source};
  } finally { await handle?.close(); }
}
