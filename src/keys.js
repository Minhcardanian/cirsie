// Circuit size from the verifier key that `compact compile` writes beside a circuit (without --skip-zk).
// The key records the halo2 size parameter k chosen during key generation, so this reads a fact rather
// than estimating one. Layout, from midnight-zk-stdlib 2.4.0 MidnightVK::write and midnight-proofs 0.8.2:
//   0   "midnight:verifier-key[v7]:"   26-byte tag
//   28  u32 LE 2                       ZKSTD_VERSION
//   46  u8 k                           stdlib copy of k
//   47  u32 LE                         number of public inputs
//   51  u8 3                           halo2 verifying-key version
//   52  u8 k                           halo2 copy of k, which must match byte 46

/**
 * @typedef {{status: 'read', k: number, publicInputs: number, format: string, keyBytes: number,
 *   source: string, proverKeyBytes?: number, stale?: boolean}
 *   | {status: 'missing'}
 *   | {status: 'unreadable', reason: string, source: string}} ProvingSize
 */

export const verifierFormats = ['v7'];
const tag = 'midnight:verifier-key[';
const layout = {stdlibVersion: 28, k: 46, publicInputs: 47, halo2Version: 51, halo2K: 52};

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
  if (!verifierFormats.includes(format)) return {reason: `verifier key format ${format} is not supported`};
  if (bytes.length <= layout.halo2K) return {reason: 'verifier key is truncated'};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(layout.stdlibVersion, true) !== 2) return {reason: 'unexpected standard library version'};
  if (bytes[layout.halo2Version] !== 3) return {reason: 'unexpected halo2 key version'};
  const k = bytes[layout.k];
  if (k !== bytes[layout.halo2K]) return {reason: 'the two copies of k disagree'};
  if (k < 1 || k > 32) return {reason: `k = ${k} is outside the valid range`};
  return {k, publicInputs: view.getUint32(layout.publicInputs, true), format};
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
