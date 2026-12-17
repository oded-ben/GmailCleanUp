// Core cleanup pipeline, shared by the CLI (main.js) and the web server (server.js).
// Exposed as an async generator that yields structured progress events, so either
// caller can render them however it likes (console lines vs. an SSE stream).

const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');
const { authenticate } = require('../auth');
const { ruleClassify, aiBatchClassify, aiAssignFolders } = require('../classify');
const { loadCorrections, buildOverrideMap, buildFolderOverrideMap, getOverrideResult, getFolderOverride } = require('./corrections');

const DECISIONS_LOG = path.join(__dirname, '..', 'decisions.log');
const BATCH_SIZE = 50; // size of each classify/apply batch (AI batch size)
const LIST_PAGE_SIZE = 500; // Gmail API max page size for threads.list — separate from BATCH_SIZE
const FETCH_CONCURRENCY = 10; // parallel Gmail API calls when fetching/applying per-thread

// Runs fn over items with at most `limit` calls in flight at once.
// Preserves input order in the returned results array.
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

// includeRead=false: unread inbox only (original behavior).
// includeRead=true: every inbox thread, read or unread.
function buildInboxQuery(includeRead) {
  const base = 'in:inbox -label:CleanupQueue';
  return includeRead ? base : `is:unread ${base}`;
}

async function fetchInboxThreads(gmail, includeRead = false) {
  const threads = [];
  let pageToken = undefined;

  do {
    const res = await gmail.users.threads.list({
      userId: 'me',
      q: buildInboxQuery(includeRead),
      maxResults: LIST_PAGE_SIZE,
      ...(pageToken && { pageToken }),
    });
    threads.push(...(res.data.threads || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return threads;
}

async function getThreadInfo(gmail, threadId) {
  const res = await gmail.users.threads.get({
    userId: 'me',
    id: threadId,
    format: 'metadata',
    metadataHeaders: ['From', 'Subject', 'Date', 'List-Unsubscribe', 'List-Id', 'Precedence'],
  });

  const messages = res.data.messages || [];
  if (!messages.length) return null;

  const msg = messages[0];
  const headers = msg.payload.headers || [];
  const get = name => (headers.find(h => h.name.toLowerCase() === name.toLowerCase()) || {}).value || '';
  const listUnsubscribe = get('list-unsubscribe').trim();

  return {
    id: threadId,
    from: get('from'),
    subject: get('subject'),
    date: get('date'),
    snippet: (msg.snippet || '').slice(0, 800),
    messageCount: messages.length,
    labelIds: res.data.labelIds || [],
    // Thread resources carry no labels of their own; a thread counts as
    // unread if any of its messages is.
    isUnread: messages.some(m => (m.labelIds || []).includes('UNREAD')),
    listUnsubscribe: !!listUnsubscribe,
    listId: get('list-id').trim(),
    precedence: get('precedence').trim(),
  };
}

function appendDecision(info, result) {
  const entry = {
    ts: new Date().toISOString(),
    id: info.id,
    from: info.from,
    subject: info.subject,
    date: info.date,
    decision: result.decision,
    reason: result.reason,
    method: result.method,
    confidence: result.confidence || 'high',
    label: result.label || null,
    messageCount: info.messageCount,
  };
  fs.appendFileSync(DECISIONS_LOG, JSON.stringify(entry) + '\n');
  return entry;
}

// Kept emails stay unread in the inbox, so without this every run would
// re-classify (and re-pay the AI for) the same threads forever. Returns a map
// of threadId -> messageCount for threads whose latest logged decision is
// "keep". A thread is skipped on later runs unless it has gained messages
// since. Older log entries have no messageCount; those are treated as
// triaged (null = skip regardless of count). Latest "delete" decisions are
// not included, so a delete that failed to apply gets retried.
function loadTriagedKeeps() {
  const triaged = new Map();
  let text;
  try {
    text = fs.readFileSync(DECISIONS_LOG, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return triaged;
    throw err;
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r.id) continue;
    if (r.decision === 'keep') triaged.set(r.id, typeof r.messageCount === 'number' ? r.messageCount : null);
    else triaged.delete(r.id);
  }
  return triaged;
}

function isAlreadyTriaged(info, triaged) {
  if (!triaged.has(info.id)) return false;
  const loggedCount = triaged.get(info.id);
  return loggedCount === null || info.messageCount <= loggedCount;
}

async function listLabels(gmail) {
  const res = await gmail.users.labels.list({ userId: 'me' });
  return res.data.labels || [];
}

async function getOrCreateCleanupLabel(gmail, allLabels, name) {
  const existing = allLabels.find(l => l.name === name);
  if (existing) return existing.id;

  const created = await gmail.users.labels.create({
    userId: 'me',
    requestBody: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
  });
  return created.data.id;
}

// User-created labels only (excludes Gmail's built-in system labels like
// INBOX, CATEGORY_*, IMPORTANT, etc.) — these are the candidates the AI can
// file a kept email into. CleanupQueue is our own bookkeeping label, not a
// content category, so it's excluded too.
function getUserLabels(allLabels, excludeNames = []) {
  const exclude = new Set(excludeNames.map(n => n.toLowerCase()));
  return allLabels
    .filter(l => l.type === 'user' && !exclude.has((l.name || '').toLowerCase()))
    .map(l => ({ id: l.id, name: l.name }));
}

// Unread deletes are labeled and archived. Read deletes are only labeled and
// stay in the inbox for review (matches the Apps Script behavior). Either way
// the CleanupQueue label keeps them out of future runs.
async function queueForCleanup(gmail, threadId, labelId, archive = true) {
  await gmail.users.threads.modify({
    userId: 'me',
    id: threadId,
    requestBody: {
      addLabelIds: [labelId],
      ...(archive && { removeLabelIds: ['INBOX'] }),
    },
  });
}

// Files a kept email under an existing label without touching INBOX —
// the email stays exactly where it is, just categorized for later review.
async function applyFolderLabel(gmail, threadId, labelId) {
  await gmail.users.threads.modify({
    userId: 'me',
    id: threadId,
    requestBody: { addLabelIds: [labelId] },
  });
}

function validateProvider() {
  const provider = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
  if (provider === 'gemini' && !process.env.GEMINI_API_KEY) {
    return { error: 'GEMINI_API_KEY is not set. Add it to your .env file. Get a key at https://aistudio.google.com/apikey' };
  }
  if (provider === 'anthropic' && !process.env.ANTHROPIC_API_KEY) {
    return { error: 'ANTHROPIC_API_KEY is not set. Add it to your .env file.' };
  }
  if (provider !== 'gemini' && provider !== 'anthropic') {
    return { error: `Unknown AI_PROVIDER "${provider}". Use "gemini" or "anthropic".` };
  }
  return { provider };
}

// Async generator — yields progress events:
//   {type:'provider', provider}
//   {type:'auth-start'} / {type:'auth-done'}
//   {type:'labels-loaded', count, names}
//   {type:'listing'} / {type:'listed', count}
//   {type:'empty'}
//   {type:'batch-start', batch, from, to, total}
//   {type:'pass1-done', batch, ruleCount, aiCount}
//   {type:'ai-error', batch, message}
//   {type:'folder-error', batch, message}
//   {type:'decision', info, result}  // result.confidence is 'high'|'medium'|'low'
//   {type:'fetch-error', threadId, message}
//   {type:'apply-error', threadId, message}
//   {type:'folder-apply-error', threadId, message}
//   {type:'batch-done', batch, kept, queued, errors, foldered}
//   {type:'done', totalKept, totalQueued, totalErrors, decisionsLog}
//   {type:'error', message}
async function* runCleanup({ gmail, force = false, includeRead = false } = {}) {
  const check = validateProvider();
  if (check.error) {
    yield { type: 'error', message: check.error };
    return;
  }
  yield { type: 'provider', provider: check.provider };

  if (!gmail) {
    yield { type: 'auth-start' };
    const auth = await authenticate();
    gmail = google.gmail({ version: 'v1', auth });
    yield { type: 'auth-done' };
  }

  const allLabels = await listLabels(gmail);
  const cleanupLabelId = await getOrCreateCleanupLabel(gmail, allLabels, 'CleanupQueue');
  const unsortedLabelId = await getOrCreateCleanupLabel(gmail, allLabels, 'Unsorted');
  const userLabels = getUserLabels(allLabels, ['CleanupQueue']);
  // Unsorted is the catch-all every kept email can fall back to, so it's always
  // a valid folder-assignment target even on a first run where it didn't exist yet.
  if (!userLabels.some(l => l.name.toLowerCase() === 'unsorted')) {
    userLabels.push({ id: unsortedLabelId, name: 'Unsorted' });
  }
  const userLabelIdByName = new Map(userLabels.map(l => [l.name.toLowerCase(), l.id]));
  yield { type: 'labels-loaded', count: userLabels.length, names: userLabels.map(l => l.name) };

  yield { type: 'listing', includeRead };
  const allThreads = await fetchInboxThreads(gmail, includeRead);
  yield { type: 'listed', count: allThreads.length };

  if (!allThreads.length) {
    yield { type: 'empty' };
    yield { type: 'done', totalKept: 0, totalQueued: 0, totalErrors: 0, decisionsLog: DECISIONS_LOG };
    return;
  }

  const corrections = loadCorrections();
  const overrideMap = buildOverrideMap(corrections);
  const folderOverrideMap = buildFolderOverrideMap(corrections);
  const triaged = force ? new Map() : loadTriagedKeeps();

  let totalKept = 0, totalQueued = 0, totalErrors = 0, totalSkipped = 0, batchNum = 1;

  for (let i = 0; i < allThreads.length; i += BATCH_SIZE) {
    const threads = allThreads.slice(i, i + BATCH_SIZE);
    yield { type: 'batch-start', batch: batchNum, from: i + 1, to: Math.min(i + BATCH_SIZE, allThreads.length), total: allThreads.length };

    // Pass 1: fetch metadata (in parallel), then corrections → rules
    const infos = [];
    const ruleResults = new Map();
    const unclassified = [];

    const fetched = await mapWithConcurrency(threads, FETCH_CONCURRENCY, async thread => {
      try {
        return await getThreadInfo(gmail, thread.id);
      } catch (err) {
        // Can't yield from inside this nested callback (it's not the generator function),
        // so surface the error as a sentinel value and yield it from the outer loop instead.
        return { __fetchError: thread.id, message: err.message };
      }
    });

    let skipped = 0;
    for (const info of fetched) {
      if (!info) continue;
      if (info.__fetchError) {
        yield { type: 'fetch-error', threadId: info.__fetchError, message: info.message };
        continue;
      }
      if (isAlreadyTriaged(info, triaged)) {
        skipped++;
        continue;
      }
      infos.push(info);

      const override = getOverrideResult(info, overrideMap);
      const rule = override || ruleClassify(info);
      if (rule) {
        ruleResults.set(info.id, rule);
      } else {
        unclassified.push(info);
      }
    }

    // Pass 2: batch AI for unclassified
    const aiResults = new Map();
    if (unclassified.length) {
      yield { type: 'pass1-done', batch: batchNum, ruleCount: ruleResults.size, aiCount: unclassified.length };
      try {
        const decisions = await aiBatchClassify(unclassified);
        for (const d of decisions) {
          const info = unclassified[d.index];
          if (info) aiResults.set(info.id, { decision: d.decision, reason: d.reason, method: 'ai', confidence: d.confidence });
        }
      } catch (err) {
        yield { type: 'ai-error', batch: batchNum, message: err.message };
        for (const info of unclassified) {
          // Not a real AI judgment — flag it "low" so it surfaces in the review queue.
          aiResults.set(info.id, { decision: 'keep', reason: 'AI error — defaulting to keep', method: 'ai', confidence: 'low' });
        }
      }
    }

    // Decide
    const decided = infos.map(info => ({
      info,
      result: ruleResults.get(info.id) || aiResults.get(info.id) || { decision: 'keep', reason: 'no result', method: 'ai' },
    }));

    // Folder assignment: every kept item (rule, AI, or correction — doesn't matter
    // how it got here) is offered up for filing into one of the user's existing
    // Gmail labels (or "Unsorted" as the guaranteed fallback). Nothing here
    // changes keep/delete; it only decides *where* a kept email shows up for
    // review.
    const keepItems = decided.filter(d => d.result.decision === 'keep').map(d => d.info);
    const folderByInfoId = new Map();

    // Senders with a standing folder correction skip the AI call entirely —
    // deterministic, and it's how the tool "learns": once you fix a sender's
    // folder once, every future email from them is filed correctly for free.
    const needsAiFolder = [];
    for (const info of keepItems) {
      const corrected = getFolderOverride(info, folderOverrideMap);
      if (corrected) {
        folderByInfoId.set(info.id, corrected);
      } else {
        needsAiFolder.push(info);
      }
    }

    if (userLabels.length && needsAiFolder.length) {
      try {
        const folderDecisions = await aiAssignFolders(needsAiFolder, userLabels.map(l => l.name));
        for (const fd of folderDecisions) {
          const info = needsAiFolder[fd.index];
          if (info && fd.label) folderByInfoId.set(info.id, fd.label);
        }
      } catch (err) {
        yield { type: 'folder-error', batch: batchNum, message: err.message };
      }
    }

    // Log (with the assigned folder, if any). Rule and correction decisions are
    // deterministic, so they're always "high" confidence unless already set;
    // AI decisions carry whatever confidence classify.js returned.
    for (const { info, result } of decided) {
      const label = result.decision === 'keep' ? folderByInfoId.get(info.id) || null : null;
      const loggedResult = { ...result, confidence: result.confidence || 'high', label };
      appendDecision(info, loggedResult);
      yield { type: 'decision', info, result: loggedResult };
    }

    // Apply deletes (in parallel)
    const toDelete = decided.filter(d => d.result.decision === 'delete');
    const kept = decided.length - toDelete.length;

    const applyOutcomes = await mapWithConcurrency(toDelete, FETCH_CONCURRENCY, async ({ info }) => {
      try {
        await queueForCleanup(gmail, info.id, cleanupLabelId, info.isUnread !== false);
        return true;
      } catch (err) {
        return { error: err.message, threadId: info.id };
      }
    });

    let queued = 0, errors = 0;
    for (const outcome of applyOutcomes) {
      if (outcome === true) {
        queued++;
      } else {
        errors++;
        yield { type: 'apply-error', threadId: outcome.threadId, message: outcome.error };
      }
    }

    // Apply folder labels (in parallel) — addLabelIds only, INBOX is never touched
    const toLabel = [...folderByInfoId.entries()].filter(([, name]) => userLabelIdByName.has(name.toLowerCase()));

    const labelOutcomes = await mapWithConcurrency(toLabel, FETCH_CONCURRENCY, async ([threadId, name]) => {
      try {
        await applyFolderLabel(gmail, threadId, userLabelIdByName.get(name.toLowerCase()));
        return true;
      } catch (err) {
        return { error: err.message, threadId };
      }
    });

    let foldered = 0;
    for (const outcome of labelOutcomes) {
      if (outcome === true) {
        foldered++;
      } else {
        errors++;
        yield { type: 'folder-apply-error', threadId: outcome.threadId, message: outcome.error };
      }
    }

    totalKept += kept;
    totalQueued += queued;
    totalErrors += errors;
    totalSkipped += skipped;
    yield { type: 'batch-done', batch: batchNum, kept, queued, errors, foldered, skipped };
    batchNum++;
  }

  yield { type: 'done', totalKept, totalQueued, totalErrors, totalSkipped, decisionsLog: DECISIONS_LOG };
}

module.exports = { runCleanup, DECISIONS_LOG, listLabels, getUserLabels };
