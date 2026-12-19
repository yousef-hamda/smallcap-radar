import {constants as fsConstants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

const DEFAULT_SNAPSHOT_ROOT = path.resolve('.local-data/research/source-rights');
const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function safeRelativeReference(value) {
  if (!nonempty(value) || value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  const segments = value.split('/');
  return segments.every(segment => segment && segment !== '.' && segment !== '..');
}

/** Verify retained terms bytes used by the human ML-rights reviews.
 * This verifies evidence integrity only; it does not interpret or authenticate
 * the license grant, its scope, or the reviewer's legal conclusion.
 */
export async function verifySourceRightsSnapshots(dataRightsRows, {snapshotRoot = DEFAULT_SNAPSHOT_ROOT, additionalEvidence = [], requirePrivateSnapshots = false} = {}) {
  const errors = [];
  const evidenceBySource = new Map();
  const registerEvidence = (sourceValue, evidence, license = '') => {
    const source = typeof sourceValue === 'string' ? sourceValue.trim() : '';
    if (!source) return;
    const signature = JSON.stringify({license, url:evidence?.url, snapshotRef:evidence?.snapshotRef, snapshotSha256:evidence?.snapshotSha256, capturedAt:evidence?.capturedAt});
    const prior = evidenceBySource.get(source);
    if (prior && prior.signature !== signature) {
      prior.conflicted = true;
      errors.push(`source ${source}: license evidence differs across rows in the training panel`);
    } else if (!prior) evidenceBySource.set(source, {signature, evidence, conflicted:false});
  };
  for (const dataRights of dataRightsRows ?? []) {
    for (const review of dataRights?.sourceReviews ?? []) {
      registerEvidence(review?.source, review?.licenseEvidence, review?.license ?? '');
    }
  }
  for (const record of additionalEvidence) {
    registerEvidence(record?.source, record, record?.source ?? '');
  }

  let root;
  try {
    const rootPath = path.resolve(snapshotRoot);
    const rootStat = await fs.lstat(rootPath);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('snapshot root must be a real directory, not a symlink');
    // Canonicalize parent aliases (for example macOS /var -> /private/var),
    // while still rejecting a root that is itself a symlink above.
    root = await fs.realpath(rootPath);
  } catch (error) {
    if (evidenceBySource.size) errors.push(`rights snapshot root is unavailable or unsafe: ${error instanceof Error ? error.message : String(error)}`);
    return {status:evidenceBySource.size ? 'INVALID' : 'NO_REFERENCES', verifiedSources:0, errors};
  }

  let verifiedSources = 0;
  for (const [source, entry] of evidenceBySource) {
    if (entry.conflicted) continue;
    const {snapshotRef, snapshotSha256} = entry.evidence ?? {};
    if (!safeRelativeReference(snapshotRef) || !/^[a-f0-9]{64}$/i.test(snapshotSha256 ?? '')) {
      errors.push(`source ${source}: snapshot reference or expected SHA-256 is invalid`);
      continue;
    }
    const filePath = path.resolve(root, ...snapshotRef.split('/'));
    const relative = path.relative(root, filePath);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      errors.push(`source ${source}: snapshot reference must name a file below the rights snapshot root`);
      continue;
    }
    try {
      let parent = root;
      const segments = snapshotRef.split('/');
      const assertSafeParents = async () => {
        parent = root;
        for (const segment of segments.slice(0, -1)) {
          parent = path.join(parent, segment);
          const stat = await fs.lstat(parent);
          if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('snapshot parent path contains a symlink or non-directory');
        }
      };
      await assertSafeParents();
      const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) throw new Error(`snapshot must be a regular file no larger than ${MAX_SNAPSHOT_BYTES} bytes`);
        if (requirePrivateSnapshots && (stat.mode & 0o077) !== 0) throw new Error('snapshot must be private (expected mode 0600)');
        // Re-check the path after opening and before reading. Node does not
        // expose openat-style traversal, so also ensure the opened inode still
        // matches the path and its parents remain ordinary directories.
        await assertSafeParents();
        const pathStat = await fs.stat(filePath);
        const resolvedPath = await fs.realpath(filePath);
        if (resolvedPath !== filePath || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) throw new Error('snapshot path changed during verification');
        const chunks = [];
        let total = 0;
        const buffer = Buffer.alloc(64 * 1024);
        for (;;) {
          const {bytesRead} = await handle.read(buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > MAX_SNAPSHOT_BYTES) throw new Error(`snapshot grew beyond ${MAX_SNAPSHOT_BYTES} bytes during verification`);
          chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
        }
        const bytes = Buffer.concat(chunks, total);
        if (sha256(bytes) !== snapshotSha256.toLowerCase()) throw new Error('snapshot bytes do not match the recorded SHA-256');
      } finally {
        await handle.close();
      }
      verifiedSources += 1;
    } catch (error) {
      errors.push(`source ${source}: cannot verify retained terms snapshot ${snapshotRef}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {status:errors.length ? 'INVALID' : evidenceBySource.size ? 'VERIFIED' : 'NO_REFERENCES', verifiedSources, errors};
}
