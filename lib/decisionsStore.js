// Reads decisions.log and serves it as stats / filterable pages for the dashboard.
// Cached in memory, invalidated by mtime+size so repeated requests don't reparse
// a multi-thousand-line file on every poll.

const fs = require('fs');
const { DECISIONS_LOG } = require('./runCleanup');

let cache = { mtimeMs: -1, size: -1, records: [] };

// An AI decision "needs review" when the AI itself wasn't confident. Rule and
// correction decisions are deterministic and never appear here. Older log
// entries written before confidence tracking existed have no `confidence`
// field at all — they're excluded rather than guessed at.
function needsReview(r) {
  return r.method === 'ai' && (r.confidence === 'low' || r.confidence === 'medium');
}

// A kept email "needs foldering" when it landed in the Unsorted catch-all, or
// (for log entries written before Unsorted existed) has no label at all.
// Deleted decisions never need foldering — they're not staying in the inbox.
function needsFoldering(r) {
  return r.decision === 'keep' && (!r.label || r.label === 'Unsorted');
}

function loadAll() {
  let stat;
  try {
    stat = fs.statSync(DECISIONS_LOG);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  if (stat.mtimeMs === cache.mtimeMs && stat.size === cache.size) {
    return cache.records;
  }

  const raw = fs.readFileSync(DECISIONS_LOG, 'utf8');
  const records = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // skip a malformed line rather than fail the whole read
    }
  }

  cache = { mtimeMs: stat.mtimeMs, size: stat.size, records };
  return records;
}

function getStats() {
  const records = loadAll();
  const stats = {
    total: records.length,
    keep: 0,
    delete: 0,
    byMethod: { rule: 0, ai: 0, correction: 0 },
    last24h: { keep: 0, delete: 0 },
    lastDecisionAt: null,
    topDeletedSenders: [],
    topFolders: [],
    needsReview: 0,
    needsReviewDeletes: 0,
    needsFoldering: 0,
  };

  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const deletedSenderCounts = new Map();
  const folderCounts = new Map();

  for (const r of records) {
    if (r.decision === 'keep') stats.keep++;
    else if (r.decision === 'delete') stats.delete++;

    if (r.method && stats.byMethod[r.method] !== undefined) stats.byMethod[r.method]++;

    const ts = r.ts ? Date.parse(r.ts) : NaN;
    if (!Number.isNaN(ts)) {
      if (ts > dayAgo) {
        if (r.decision === 'keep') stats.last24h.keep++;
        else if (r.decision === 'delete') stats.last24h.delete++;
      }
      if (!stats.lastDecisionAt || ts > Date.parse(stats.lastDecisionAt)) {
        stats.lastDecisionAt = r.ts;
      }
    }

    if (r.decision === 'delete' && r.from) {
      deletedSenderCounts.set(r.from, (deletedSenderCounts.get(r.from) || 0) + 1);
    }

    if (r.decision === 'keep' && r.label) {
      folderCounts.set(r.label, (folderCounts.get(r.label) || 0) + 1);
    }

    if (needsReview(r)) {
      stats.needsReview++;
      if (r.decision === 'delete') stats.needsReviewDeletes++;
    }

    if (needsFoldering(r)) stats.needsFoldering++;
  }

  stats.topDeletedSenders = [...deletedSenderCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([from, count]) => ({ from, count }));

  stats.topFolders = [...folderCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([label, count]) => ({ label, count }));

  return stats;
}

function getDecisions({ limit = 50, offset = 0, decision, method, confidence, reviewOnly, unsortedOnly, q } = {}) {
  let records = loadAll().slice().reverse(); // newest first

  if (decision) records = records.filter(r => r.decision === decision);
  if (method) records = records.filter(r => r.method === method);
  if (confidence) records = records.filter(r => r.confidence === confidence);
  if (reviewOnly) records = records.filter(needsReview);
  if (unsortedOnly) records = records.filter(needsFoldering);
  if (q) {
    const needle = q.toLowerCase();
    records = records.filter(r =>
      (r.from || '').toLowerCase().includes(needle) ||
      (r.subject || '').toLowerCase().includes(needle) ||
      (r.reason || '').toLowerCase().includes(needle)
    );
  }

  const total = records.length;
  const items = records.slice(offset, offset + limit);
  return { total, items };
}

module.exports = { loadAll, getStats, getDecisions };
