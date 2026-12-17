require('dotenv').config({ override: true });
const express = require('express');
const path = require('path');
const fs = require('fs');
const { google } = require('googleapis');
const { authenticate } = require('./auth');
const { runCleanup, listLabels, getUserLabels } = require('./lib/runCleanup');
const { getStats, getDecisions } = require('./lib/decisionsStore');
const { loadCorrections, addCorrection, removeCorrection } = require('./lib/corrections');

const PORT = process.env.WEB_PORT || 4000;
const TOKEN_PATH = path.join(__dirname, 'token.json');
const CREDENTIALS_PATH = path.join(__dirname, 'credentials.json');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let running = false;

app.get('/api/config', (req, res) => {
  const provider = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
  res.json({
    provider,
    hasGeminiKey: !!process.env.GEMINI_API_KEY,
    hasAnthropicKey: !!process.env.ANTHROPIC_API_KEY,
    hasCredentials: fs.existsSync(CREDENTIALS_PATH),
  });
});

app.get('/api/auth/status', (req, res) => {
  res.json({ authenticated: fs.existsSync(TOKEN_PATH) });
});

app.post('/api/auth/start', async (req, res) => {
  if (!fs.existsSync(CREDENTIALS_PATH)) {
    res.status(400).json({ error: 'credentials.json is missing. Add your Google OAuth Desktop client credentials first.' });
    return;
  }
  try {
    await authenticate(); // opens the system browser; blocks until the OAuth round-trip completes
    res.json({ authenticated: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Existing Gmail labels that "keep" emails can be filed into. Cached briefly
// so opening the dashboard doesn't hit the Gmail API on every load.
let labelsCache = { at: 0, data: null };
const LABELS_CACHE_MS = 60_000;

app.get('/api/labels', async (req, res) => {
  if (!fs.existsSync(TOKEN_PATH)) {
    res.json({ authenticated: false, labels: [] });
    return;
  }

  if (labelsCache.data && Date.now() - labelsCache.at < LABELS_CACHE_MS) {
    res.json(labelsCache.data);
    return;
  }

  try {
    const auth = await authenticate(); // token already exists, so this just refreshes silently
    const gmail = google.gmail({ version: 'v1', auth });
    const allLabels = await listLabels(gmail);
    const userLabels = getUserLabels(allLabels, ['CleanupQueue']);
    const payload = { authenticated: true, labels: userLabels.map(l => l.name).sort((a, b) => a.localeCompare(b)) };
    labelsCache = { at: Date.now(), data: payload };
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stats', (req, res) => {
  res.json(getStats());
});

app.get('/api/decisions', (req, res) => {
  const { limit, offset, decision, method, confidence, reviewOnly, unsortedOnly, q } = req.query;
  res.json(getDecisions({
    limit: Math.min(parseInt(limit, 10) || 50, 500),
    offset: parseInt(offset, 10) || 0,
    decision: decision || undefined,
    method: method || undefined,
    confidence: confidence || undefined,
    reviewOnly: reviewOnly === 'true',
    unsortedOnly: unsortedOnly === 'true',
    q: q || undefined,
  }));
});

app.get('/api/corrections', (req, res) => {
  res.json(loadCorrections());
});

app.post('/api/corrections', (req, res) => {
  try {
    const record = addCorrection(req.body || {});
    res.json(record);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ?type=decision or ?type=label removes only that kind of correction for the
// sender; omitting it removes both (legacy behavior, from before label
// corrections existed).
app.delete('/api/corrections/:email', (req, res) => {
  const removed = removeCorrection(req.params.email, req.query.type || undefined, req.query.subjectContains);
  res.json({ removed });
});

app.get('/api/run/status', (req, res) => {
  res.json({ running });
});

// SSE stream of live progress — EventSource only supports GET, so the run is
// triggered by opening this connection.
app.get('/api/run/stream', async (req, res) => {
  if (running) {
    res.status(409).json({ error: 'A cleanup run is already in progress.' });
    return;
  }
  running = true;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders?.();

  const send = event => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    const includeRead = req.query.includeRead === 'true';
    for await (const event of runCleanup({ includeRead })) {
      send(event);
    }
  } catch (err) {
    send({ type: 'error', message: err.message });
  } finally {
    running = false;
    if (!res.writableEnded) res.end();
  }
});

app.listen(PORT, () => {
  console.log(`GmailCleanup dashboard running at http://localhost:${PORT}`);
});
