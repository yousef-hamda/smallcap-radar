/** Source-by-source training permission checks. These declarations are
 * auditable claims; they do not independently authenticate a license or grant.
 */
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function validDate(value) {
  if (!nonempty(value) || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return false;
  const parsed = Date.parse(value), day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(parsed) && Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value.slice(0, 10);
}

function validSnapshotRef(value) {
  if (!nonempty(value) || value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  const segments = value.split('/');
  return segments.every(segment => segment && segment !== '.' && segment !== '..');
}

function validTermsEvidence(value, reviewedAt) {
  const evidence = value?.licenseEvidence;
  if (!nonempty(evidence?.url) || !validSnapshotRef(evidence?.snapshotRef)
    || !/^[a-f0-9]{64}$/i.test(evidence?.snapshotSha256 ?? '') || !validDate(evidence?.capturedAt)) return false;
  let url;
  try { url = new URL(evidence.url); }
  catch { return false; }
  return url.protocol === 'https:' && !url.username && !url.password
    && Date.parse(evidence.capturedAt) <= Date.parse(reviewedAt);
}

export function evidenceSourceReference(source) {
  const value = source?.source ?? source?.id ?? source?.url;
  return nonempty(value) ? value.trim() : null;
}

export function validateSourceRights(dataRights, references, context = 'source') {
  const errors = [];
  const required = [...new Set((Array.isArray(references) ? references : []).map(reference => typeof reference === 'string' ? reference.trim() : '').filter(Boolean))].sort();
  if (!Array.isArray(references) || references.length === 0 || references.some(reference => typeof reference !== 'string' || !reference.trim())) {
    errors.push(`${context}: every training input needs an explicit source reference`);
  }
  const reviews = dataRights?.sourceReviews;
  if (!Array.isArray(reviews)) return [...errors, `${context}: per-source machine-learning rights reviews are required`];
  const bySource = new Map();
  for (const review of reviews) {
    const source = typeof review?.source === 'string' ? review.source.trim() : '';
    if (!source) {
      errors.push(`${context}: source-rights record is missing its source identifier`);
      continue;
    }
    bySource.set(source, [...(bySource.get(source) ?? []), review]);
  }
  for (const source of required) {
    const matches = bySource.get(source) ?? [];
    if (matches.length !== 1) {
      errors.push(`${context}: source ${source} requires exactly one machine-learning source-rights review`);
      continue;
    }
    const record = matches[0], review = record.review;
    if (record.researchUse !== true || record.machineLearningTraining !== true
      || !nonempty(record.license) || !nonempty(record.evidence)
      || review?.status !== 'approved' || !nonempty(review.reviewer) || !validDate(review.reviewedAt)
      || !nonempty(review.scope) || !nonempty(review.evidence)
      || !validTermsEvidence(record, review.reviewedAt)) {
      errors.push(`${context}: source ${source} lacks an approved license, pinned terms snapshot, and scoped machine-learning training review`);
    }
  }
  for (const source of bySource.keys()) {
    if (!required.includes(source)) errors.push(`${context}: source-rights review ${source} is not linked to an input source`);
  }
  return errors;
}
