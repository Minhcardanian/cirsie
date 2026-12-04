// The server retains raw analysis only. Each tool call applies the current project policy.
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open, stat} from 'node:fs/promises';
import path from 'node:path';
import {analyzeArtifact} from './analysis.js';
import {checkArtifactSize, limits} from './parser.js';

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function readSnapshot(file) {
  for (let attempt = 0; attempt < 2; attempt++) {
    // Nonblocking open also lets us inspect and reject a FIFO without waiting for a writer.
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const before = await handle.stat({bigint: true});
      if (!before.isFile()) throw Error('The artifact must be a regular file.');
      const size = Number(before.size);
      checkArtifactSize(size);
      const buffer = Buffer.allocUnsafe(size + 1);
      let used = 0;
      while (used < buffer.length) {
        const {bytesRead} = await handle.read(buffer, used, buffer.length - used, null);
        if (!bytesRead) break;
        used += bytesRead;
      }
      // Detect both in-place edits and builds that atomically replace the path during the read.
      const current = await stat(file, {bigint: true});
      if (used === size && sameFile(before, current)) {
        return {bytes: buffer.subarray(0, size), mtime: before.mtimeNs};
      }
    } finally { await handle.close(); }
  }
  throw Error('The artifact changed while it was being read. Retry after the build finishes.');
}

export function createAnalysisCache({cwd, version, analyze = analyzeArtifact}) {
  const entries = new Map();
  const reading = new Map();
  let retainedBytes = 0;
  function remove(file) {
    const entry = entries.get(file);
    if (entry) retainedBytes -= entry.bytes;
    entries.delete(file);
  }

  async function lookup(file) {
    const {bytes, mtime} = await readSnapshot(file);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const hit = entries.get(file);
    if (hit && hit.mtime === mtime && hit.sha256 === sha256) {
      entries.delete(file);
      entries.set(file, hit);
      return hit;
    }
    remove(file);
    const entry = {mtime, sha256, bytes: bytes.length, analysis: undefined};
    entry.analysis = Promise.resolve().then(() => analyze(bytes, path.basename(file), version)).catch(error => {
      if (entries.get(file) === entry) remove(file);
      throw error;
    });
    entries.set(file, entry);
    retainedBytes += bytes.length;
    while (entries.size > 8 || retainedBytes > 2 * limits.artifactBytes) remove(entries.keys().next().value);
    return entry;
  }

  return async file => {
    const absolute = path.resolve(cwd, file);
    // Order snapshot reads for a path, but let a rebuilt artifact be analyzed while its predecessor is still in flight.
    const previous = reading.get(absolute) ?? Promise.resolve();
    const read = previous.catch(() => {}).then(() => lookup(absolute));
    reading.set(absolute, read);
    try { return (await read).analysis; }
    finally { if (reading.get(absolute) === read) reading.delete(absolute); }
  };
}
