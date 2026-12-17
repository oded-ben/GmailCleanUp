// Stores user corrections (from the dashboard) keyed by sender email.
// A correction always outranks the hardcoded rules and the AI for that sender
// on future runs, so the tool improves from feedback instead of repeating mistakes.
//
// Two independent kinds of correction share the same file: a "decision"
// correction overrides keep/delete for a sender; a "label" correction overrides
// which folder a kept email from that sender gets filed into. A sender can have
// either, both, or neither — they're recorded as separate entries so fixing one
// never disturbs the other.

const fs = require('fs');
const path = require('path');
const { extractEmailAddress } = require('../classify');

const CORRECTIONS_PATH = path.join(__dirname, '..', 'corrections.json');

function loadCorrections() {
  try {
    const raw = fs.readFileSync(CORRECTIONS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    console.error(`Warning: could not read corrections.json (${err.message}) — ignoring overrides.`);
    return [];
  }
}

function saveCorrections(list) {
  fs.writeFileSync(CORRECTIONS_PATH, JSON.stringify(list, null, 2));
}

function isDecisionRecord(c) {
  return c.decision === 'keep' || c.decision === 'delete';
}

function isLabelRecord(c) {
  return typeof c.label === 'string' && c.label.length > 0;
}

// Returns a Map<email, correctionRecord> using the most recent decision correction per sender.
function buildOverrideMap(corrections) {
  const map = new Map();
  for (const c of corrections) {
    if (!c.email || !isDecisionRecord(c)) continue;
    const existing = map.get(c.email);
    if (!existing || new Date(c.correctedAt) >= new Date(existing.correctedAt)) {
      map.set(c.email, c);
    }
  }
  return map;
}

// Returns a Map<email, correctionRecord> using the most recent folder correction per sender.
function buildFolderOverrideMap(corrections) {
  const map = new Map();
  for (const c of corrections) {
    if (!c.email || !isLabelRecord(c)) continue;
    const existing = map.get(c.email);
    if (!existing || new Date(c.correctedAt) >= new Date(existing.correctedAt)) {
      map.set(c.email, c);
    }
  }
  return map;
}

function addCorrection({ from, subject, decision, label, originalDecision, originalMethod, originalLabel, reason }) {
  const hasDecision = decision === 'keep' || decision === 'delete';
  const hasLabel = typeof label === 'string' && label.trim().length > 0;

  if (decision !== undefined && decision !== null && decision !== '' && !hasDecision) {
    throw new Error(`Invalid correction decision "${decision}" — must be "keep" or "delete".`);
  }
  if (!hasDecision && !hasLabel) {
    throw new Error('A correction must set a decision ("keep"/"delete"), a label, or both.');
  }

  const email = extractEmailAddress(from || '');
  if (!email) throw new Error('Could not extract a sender email to correct.');

  const list = loadCorrections();
  const record = {
    email,
    from: from || '',
    subject: subject || '',
    decision: hasDecision ? decision : null,
    originalDecision: originalDecision || null,
    originalMethod: originalMethod || null,
    label: hasLabel ? label.trim() : null,
    originalLabel: originalLabel || null,
    reason: reason || 'user correction',
    correctedAt: new Date().toISOString(),
  };
  list.push(record);
  saveCorrections(list);
  return record;
}

// type: 'decision' | 'label' | undefined. Undefined removes every correction
// (of either kind) for that sender — kept for backward compatibility with
// callers that predate label corrections.
function removeCorrection(email, type) {
  const lower = (email || '').toLowerCase();
  const list = loadCorrections();
  const next = list.filter(c => {
    if (c.email !== lower) return true;
    if (type === 'decision') return !isDecisionRecord(c);
    if (type === 'label') return !isLabelRecord(c);
    return false;
  });
  saveCorrections(next);
  return list.length - next.length;
}

// Looks up whether a thread's sender has a standing decision correction.
// Returns a classify-style result ({decision, reason, method}) or null.
function getOverrideResult(info, overrideMap) {
  const email = extractEmailAddress(info.from || '');
  const override = overrideMap.get(email);
  if (!override) return null;
  return {
    decision: override.decision,
    reason: `corrected: ${override.reason}`,
    method: 'correction',
  };
}

// Looks up whether a thread's sender has a standing folder correction.
// Returns the label string, or null.
function getFolderOverride(info, folderOverrideMap) {
  const email = extractEmailAddress(info.from || '');
  const override = folderOverrideMap.get(email);
  return override ? override.label : null;
}

module.exports = {
  CORRECTIONS_PATH,
  loadCorrections,
  saveCorrections,
  buildOverrideMap,
  buildFolderOverrideMap,
  addCorrection,
  removeCorrection,
  getOverrideResult,
  getFolderOverride,
};
