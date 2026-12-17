require('./lib/proxy-fetch')

require('dotenv').config({ override: true });
const { runCleanup, DECISIONS_LOG } = require('./lib/runCleanup');

async function main() {
  // --force re-triages every unread thread, including ones already kept on a
  // previous run (e.g. after adding corrections you want applied retroactively).
  const force = process.argv.includes('--force');
  // --include-read also classifies read inbox threads. Read ones marked delete
  // get the CleanupQueue label but stay in the inbox for review.
  const includeRead = process.argv.includes('--include-read');
  for await (const event of runCleanup({ force, includeRead })) {
    switch (event.type) {
      case 'error':
        console.error(`Error: ${event.message}`);
        process.exit(1);
        break;

      case 'provider':
        console.log(`AI provider: ${event.provider}\n`);
        break;

      case 'auth-start':
        // auth.js prints its own "Opening browser..." messages
        break;

      case 'labels-loaded':
        console.log(event.count
          ? `Found ${event.count} existing label(s) to file keeps into: ${event.names.join(', ')}\n`
          : 'No existing labels found — kept emails will stay in the inbox unlabeled.\n');
        break;

      case 'listing':
        console.log(event.includeRead ? 'Fetching all inbox threads (read and unread)...' : 'Fetching all unread inbox threads...');
        break;

      case 'listed':
        console.log(`Found ${event.count} threads total. Processing in batches of 50...\n`);
        break;

      case 'empty':
        console.log('No matching threads found.');
        break;

      case 'batch-start':
        console.log(`\n── Batch ${event.batch} (${event.from}–${event.to} of ${event.total}) ──────────────────`);
        console.log(`Found ${event.to - event.from + 1} threads. Classifying...\n`);
        break;

      case 'fetch-error':
        console.error(`Error fetching thread ${event.threadId}: ${event.message}`);
        break;

      case 'pass1-done':
        console.log(`Pass 1: ${event.ruleCount} rule-classified, ${event.aiCount} sent to AI...\n`);
        break;

      case 'ai-error':
        console.error(`AI batch failed: ${event.message} — defaulting unclassified to keep`);
        break;

      case 'folder-error':
        console.error(`Folder assignment failed: ${event.message} — kept emails left unlabeled this batch`);
        break;

      case 'decision': {
        const { info, result } = event;
        const tag = result.method === 'rule' ? '[rule]' : result.method === 'correction' ? '[fix] ' : '[ai]  ';
        const verdict = result.decision === 'delete' ? 'DELETE' : 'KEEP  ';
        console.log(`${verdict} ${tag} ${info.subject || '(no subject)'}`);
        console.log(`         From: ${info.from}`);
        console.log(`         Why:  ${result.reason}`);
        if (result.method === 'ai' && result.confidence && result.confidence !== 'high') {
          console.log(`         Confidence: ${result.confidence} — worth a skim in the dashboard`);
        }
        if (result.label) console.log(`         Folder: ${result.label}`);
        break;
      }

      case 'apply-error':
        console.error(`Error applying decision for ${event.threadId}: ${event.message}`);
        break;

      case 'folder-apply-error':
        console.error(`Error applying folder label for ${event.threadId}: ${event.message}`);
        break;

      case 'batch-done':
        console.log(`\nBatch summary — Keep: ${event.kept}, CleanupQueue: ${event.queued}, Foldered: ${event.foldered}, Skipped (already triaged): ${event.skipped || 0}${event.errors ? `, Errors: ${event.errors}` : ''}`);
        break;

      case 'done':
        console.log('\n══ Final Summary ═════════════');
        console.log(`Keep:          ${event.totalKept}`);
        console.log(`CleanupQueue:  ${event.totalQueued}`);
        console.log(`Skipped:       ${event.totalSkipped || 0} (already triaged; use --force to redo)`);
        if (event.totalErrors) console.log(`Errors:        ${event.totalErrors}`);
        console.log(`\nDecisions logged to: ${DECISIONS_LOG}`);
        break;
    }
  }
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
