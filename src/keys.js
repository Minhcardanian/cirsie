// Circuit size from the verifier key that `compact compile` writes beside a circuit (without --skip-zk).
// The key records the halo2 size parameter k chosen during key generation, so this reads a fact rather
// than estimating one. Both layouts start with the tag, a 2-byte length (ignored), the standard-library
// version as a u32 at byte 28 and a fixed-size architecture record, then the stdlib fields and the halo2 key.
//
// v7, Compact 0.36 and later (midnight-zk-stdlib 2.4.0 MidnightVK::write, midnight-proofs 0.8.2):
//   46 u8 k (stdlib copy) · 47 u32 LE public inputs · 51 u8 halo2 version 3 · 52 u8 k (halo2 copy, must match)
// v6, Compact 0.30 and 0.31 (midnight-zk-stdlib 1.x, 12-byte architecture, then max_bit_len at 44):
//   45 u32 LE public inputs · 49 u8 halo2 version 3 · 50 u8 k (the only copy)

/**
 * @typedef {{status: 'read', k: number, publicInputs: number, format: string, keyBytes: number,
 *   source: string, proverKeyBytes?: number, stale?: boolean}
 *   | {status: 'missing'}
 *   | {status: 'unreadable', reason: string, source: string}} ProvingSize
 */

const layouts = {
  v7: {stdlibVersion: 2, stdlibK: 46, publicInputs: 47, halo2Version: 51, halo2K: 52},
  v6: {stdlibVersion: 1, publicInputs: 45, halo2Version: 49, halo2K: 50},
};
const tag = 'midnight:verifier-key[';

/**
 * Reads k and the public-input count from verifier key bytes.
 * @param {Uint8Array} bytes
 * @returns {{k: number, publicInputs: number, format: string} | {reason: string}}
 */
export function readVerifierKey(bytes) {
  const header = new TextDecoder('latin1').decode(bytes.subarray(0, 32));
  if (!header.startsWith(tag)) return {reason: 'not a Midnight verifier key'};
  const format = /^\[(v\d{1,3})\]:/.exec(header.slice(tag.length - 1))?.[1];
  if (!format) return {reason: 'unrecognized verifier key header'};
  if (!Object.hasOwn(layouts, format)) return {reason: `verifier key format ${format} is not supported`};
  const layout = layouts[format];
  if (bytes.length <= layout.halo2K) return {reason: 'verifier key is truncated'};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(28, true) !== layout.stdlibVersion) return {reason: 'unexpected standard library version'};
  if (bytes[layout.halo2Version] !== 3) return {reason: 'unexpected halo2 key version'};
  const k = bytes[layout.halo2K];
  if (layout.stdlibK !== undefined && k !== bytes[layout.stdlibK]) return {reason: 'the two copies of k disagree'};
  if (k < 1 || k > 32) return {reason: `k = ${k} is outside the valid range`};
  return {k, publicInputs: view.getUint32(layout.publicInputs, true), format};
}

/** Bytes readVerifierKey reads, and the largest file accepted as a key. */
export const keyHeaderBytes = 64;
export const maxKeyBytes = 1024 * 1024;

/** The key `compact compile` writes for build/zkir/<name>.zkir is build/keys/<name>.verifier. */
export function verifierKeyName(folderName, artifactName) {
  return folderName === 'zkir' ? artifactName.replace(/\.zkir$/, '') + '.verifier' : null;
}

export const proverKeyName = keyName => keyName.replace(/\.verifier$/, '.prover');

/** @returns {ProvingSize} for what a file reader found; a null `key` or `prover` means that file does not exist. */
export function provingSizeFrom({keyName, key, header, artifactMtime, prover}) {
  if (!key) return {status: 'missing'};
  const source = `keys/${keyName}`;
  if (!key.isFile) return {status: 'unreadable', reason: 'not a regular file', source};
  if (key.size > maxKeyBytes) return {status: 'unreadable', reason: 'the file is larger than a verifier key', source};
  const read = readVerifierKey(header ?? new Uint8Array());
  if ('reason' in read) return {status: 'unreadable', reason: read.reason, source};
  return {status: 'read', ...read, keyBytes: key.size, source,
    ...(prover?.isFile ? {proverKeyBytes: prover.size} : {}),
    ...(key.mtime < artifactMtime ? {stale: true} : {})};
}

/** Text for a ProvingSize, or undefined when no key was found. */
export function describeProvingSize(size) {
  if (!size || size.status === 'missing') return undefined;
  if (size.status === 'unreadable') return `circuit size unknown: ${size.reason} (${size.source})`;
  const prover = size.proverKeyBytes === undefined ? '' : `, prover key ${formatBytes(size.proverKeyBytes)}`;
  return `k = ${size.k} (a domain of ${(2 ** size.k).toLocaleString('en-US')} rows) from ${size.source}, ${size.publicInputs} public inputs${prover}` +
    (size.stale ? '. The key is older than the artifact; recompile without --skip-zk to refresh it' : '');
}

/** Why a size cannot be compared, or undefined when it can. A stale key may describe an older circuit. */
export function sizeProblem(size) {
  if (!size || size.status === 'missing') return 'no verifier key; compile without --skip-zk to write keys/<circuit>.verifier';
  if (size.status === 'unreadable') return `unreadable verifier key: ${size.reason} (${size.source})`;
  if (size.stale) return `verifier key older than the artifact (${size.source}); recompile without --skip-zk`;
  return undefined;
}

/** Compares two current sizes. Each +1 in k doubles the proving domain. */
export function compareProvingSize(before, after) {
  if (sizeProblem(before) || sizeProblem(after)) return null;
  const delta = after.k - before.k;
  return {before: before.k, after: after.k, delta, domainFactor: 2 ** delta};
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}
