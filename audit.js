require('dotenv').config({ override: true });
const { google } = require('googleapis');
const { authenticate } = require('./auth');

const FETCH_CONCURRENCY = 10; // parallel Gmail API calls when fetching per-thread metadata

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

async function fetchAllUnread(gmail) {
  const threads = [];
  let pageToken = undefined;
  do {
    const res = await gmail.users.threads.list({
      userId: 'me',
      q: 'is:unread in:inbox -label:CleanupQueue',
      maxResults: 500,
      ...(pageToken && { pageToken }),
    });
    threads.push(...(res.data.threads || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return threads;
}

async function main() {
  const auth = await authenticate();
  const gmail = google.gmail({ version: 'v1', auth });

  console.log('Fetching remaining unread threads...\n');
  const threads = await fetchAllUnread(gmail);
  console.log(`Found ${threads.length} threads.\n`);
  console.log('─'.repeat(80));

  const results = await mapWithConcurrency(threads, FETCH_CONCURRENCY, async thread => {
    const res = await gmail.users.threads.get({
      userId: 'me',
      id: thread.id,
      format: 'metadata',
      metadataHeaders: ['From', 'Subject'],
    });
    const msg = res.data.messages?.[0];
    if (!msg) return null;
    const get = name => (msg.payload.headers.find(h => h.name.toLowerCase() === name) || {}).value || '';
    return { from: get('from'), subject: get('subject') };
  });

  for (const r of results) {
    if (!r) continue;
    console.log(`From:    ${r.from}`);
    console.log(`Subject: ${r.subject}`);
    console.log('─'.repeat(80));
  }
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
