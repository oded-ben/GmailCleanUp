# GmailCleanup

Automated Gmail triage for unread inbox mail. Uses rule-based filtering first, then AI for everything else.

**Delete** does not permanently remove mail — it adds a `CleanupQueue` label and archives the thread so you can review or bulk-delete later in Gmail.

## How it works

| Pass | What it does |
|------|----------------|
| **1 — Rules** | Matches known senders, domains, and subject keywords → queue or keep |
| **2 — AI** | Classifies remaining unread threads (Gemini by default) |

### Apps Script (recommended for scheduling)

- Pass 2 assigns **your existing Gmail labels**, or `Keep` / `Delete`
- Logs every decision to a **Google Sheet** dashboard

### Node.js (local CLI)

- Pass 2 returns **keep** or **delete** only
- Logs to `decisions.log` in the project folder

---

## Option A — Google Apps Script

Best if you want to run on a schedule from Google's servers with Sheet logging.

### Setup

1. Copy [`apps-script/Code.gs`](apps-script/Code.gs) into a project at [script.google.com](https://script.google.com) (or bind it to a Google Sheet via **Extensions → Apps Script**).

2. **Project settings → Script properties** — add:

   | Property | Required | Description |
   |----------|----------|-------------|
   | `GEMINI_API_KEY` | Yes | From [Google AI Studio](https://aistudio.google.com/apikey) |
   | `GEMINI_MODEL` | No | Default: `gemini-2.5-flash` |
   | `DASHBOARD_SPREADSHEET_ID` | No | Auto-created on first log if unset |

3. Authorize Gmail + external URL access when prompted.

### Run

| Function | Purpose |
|----------|---------|
| `runFullCleanup` | Rules → AI → dashboard log |
| `classifyInbox` | Rule pass only |
| `classifyUnclassified` | AI pass only (uses your Gmail labels) |
| `setupLabel` | Create `CleanupQueue` label |
| `listExistingLabels` | Show labels the AI can assign |
| `testGeminiKey` | Verify Gemini API key |
| `testLogToDashboard` | Write sample rows to the sheet (no Gmail changes) |
| `runSetupDashboardOnly` | Create/bind dashboard spreadsheet |

### Web App API

Deploy as a web app to trigger cleanup or fetch a digest via HTTP POST.

1. Run **`generateWebAppApiSecret`** once → copy the token to Script Properties as **`WEBAPP_API_SECRET`**
2. **Deploy → New deployment → Web app**
   - Execute as: **Me**
   - Who has access: **Anyone** (requests must still include the secret token)
3. POST JSON to the deployment URL:

```json
{ "action": "cleanup", "token": "YOUR_WEBAPP_API_SECRET" }
```

```json
{ "action": "digest", "token": "YOUR_WEBAPP_API_SECRET" }
```

Digest response:

```json
{ "ok": true, "action": "digest", "content": "Gmail Cleanup digest (last 24 hours)\n..." }
```

### HTML dashboard

1. In Apps Script, add an HTML file named **`dashboard`** (File → New → HTML) and paste [`apps-script/dashboard.html`](apps-script/dashboard.html).
2. Deploy as **Web app** (same deployment as `doPost`).
3. Open the deployment URL in a browser — use **Run Inbox Cleanup** and **Fetch Action Digest**.

When served from Apps Script, the page uses `google.script.run` (no token in the browser). For standalone use, expand **Connection settings** and enter the Web App URL + API token.

### Dashboard

- Tab: **Classification Log**
- Columns: `Timestamp`, `Source`, `Sender`, `Subject`, `Action`, `Reason`
- On first run, creates **Gmail Cleanup Dashboard** in Drive and saves its ID to Script Properties

---

## Option B — Node.js (local)

Run from your machine with OAuth to Gmail.

### Prerequisites

- Node.js 20+
- Google Cloud OAuth **Desktop** client → download as `credentials.json`
- Redirect URI: `http://localhost:3000`

### Setup

```bash
npm install
```

Create `.env` in the project root:

```env
GEMINI_API_KEY=your_key_here
AI_PROVIDER=gemini
GEMINI_MODEL=gemini-2.5-flash
```

Optional — use Anthropic instead:

```env
AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=your_key_here
```

On first run, a browser opens for Google sign-in. Token is saved to `token.json`.

If you see `invalid_grant`, delete `token.json` and run again.

### Run

```bash
node main.js
```

Also classify **read** inbox mail (read threads marked delete get the `CleanupQueue` label but stay in the inbox; unread ones are archived as before):

```bash
node main.js --include-read
```

In the web dashboard, tick **Include read emails** next to **Run cleanup**.

List remaining unread threads (read-only):

```bash
node audit.js
```

---

## Option C — Web dashboard (local)

A local web UI on top of the same Node.js pipeline as Option B — same `auth.js`, `credentials.json`, `token.json`, and `.env`. Nothing is deployed anywhere; it's a server you run on your own machine and open in your browser.

### Setup

Same prerequisites as Option B (`credentials.json`, `.env` with an AI provider key).

```bash
npm install
npm run web
```

Open **http://localhost:4000**. Set `WEB_PORT` to use a different port.

### What it does

- **Connect Gmail** — runs the same OAuth flow as the CLI (opens your browser, saves `token.json`)
- **Run cleanup** — triggers a full run and streams live progress (batches, per-email decisions, errors)
- **Decisions table** — searchable/filterable view over `decisions.log` (by keep/delete, rule/AI/correction, sender/subject/reason)
- **Corrections** — flag a decision as wrong directly in the table (**Keep instead** / **Delete instead**). The correction is saved to `corrections.json` and takes priority over the hardcoded rules and the AI for that sender on every future run. If the subject names an email address (like "Security alert for x@gmail.com"), the correction covers only that sender's emails naming that address
- **Stats** — totals, last 24h, and top senders queued for cleanup

Outlook support is not implemented yet — this dashboard and the CLI are Gmail-only for now.

---

## Project layout

```
GmailCleanup/
├── apps-script/Code.gs    # Google Apps Script version (multi-label + Sheet log)
├── main.js                # Local CLI entry point
├── server.js              # Local web dashboard entry point (npm run web)
├── public/                # Dashboard frontend (static HTML/CSS/JS)
├── lib/runCleanup.js      # Shared cleanup pipeline used by main.js and server.js
├── lib/corrections.js     # Correction/override store used by runCleanup.js
├── lib/decisionsStore.js  # Reads decisions.log for the dashboard (stats, filtering)
├── classify.js            # Rules + AI batch classification
├── auth.js                # Gmail OAuth (local)
├── audit.js               # Read-only inbox listing
├── package.json
└── .gitignore             # Excludes secrets and node_modules
```

---

## Security

**Never commit these files** (already in `.gitignore`):

- `.env`
- `credentials.json`
- `token.json`
- `decisions.log`
- `corrections.json`

---

## License

ISC
