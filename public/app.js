(() => {
  const state = {
    limit: 25,
    offset: 0,
    decision: '',
    method: '',
    q: '',
    reviewOnly: false,
    unsortedOnly: false,
    running: false,
  };

  // Labels available for the folder picker on kept rows — populated by loadLabels().
  let availableLabels = [];

  const el = id => document.getElementById(id);

  const authBadge = el('authBadge');
  const connectBtn = el('connectBtn');
  const runBtn = el('runBtn');
  const setupBanner = el('setupBanner');
  const setupMessage = el('setupMessage');
  const runPanel = el('runPanel');
  const runLog = el('runLog');
  const runSummary = el('runSummary');
  const decisionsBody = el('decisionsBody');
  const pageInfo = el('pageInfo');
  const prevBtn = el('prevBtn');
  const nextBtn = el('nextBtn');
  const topSendersList = el('topSendersList');
  const topFoldersList = el('topFoldersList');
  const correctionsList = el('correctionsList');
  const needsReviewCard = el('needsReviewCard');
  const needsFolderingCard = el('needsFolderingCard');
  const quickFilterBanner = el('quickFilterBanner');
  const quickFilterText = el('quickFilterText');
  const clearQuickFilterBtn = el('clearQuickFilter');
  const decisionsPanel = el('decisionsPanel');

  // ── helpers ──────────────────────────────────────────────────────────────

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function timeAgo(iso) {
    if (!iso) return '—';
    const diffMs = Date.now() - new Date(iso).getTime();
    if (Number.isNaN(diffMs)) return '—';
    const mins = Math.round(diffMs / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.round(hrs / 24);
    return `${days}d ago`;
  }

  async function api(path, options) {
    const res = await fetch(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // ── config / auth ───────────────────────────────────────────────────────

  async function loadConfig() {
    const cfg = await api('/api/config');
    const missing = [];
    if (!cfg.hasCredentials) missing.push('credentials.json (Google OAuth client) is missing');
    if (cfg.provider === 'gemini' && !cfg.hasGeminiKey) missing.push('GEMINI_API_KEY is not set in .env');
    if (cfg.provider === 'anthropic' && !cfg.hasAnthropicKey) missing.push('ANTHROPIC_API_KEY is not set in .env');

    if (missing.length) {
      setupBanner.hidden = false;
      setupMessage.textContent = missing.join(' · ');
      runBtn.disabled = true;
    }
  }

  async function loadAuthStatus() {
    const { authenticated } = await api('/api/auth/status');
    authBadge.textContent = authenticated ? 'Gmail connected' : 'Not connected';
    authBadge.className = `badge ${authenticated ? 'badge-good' : 'badge-bad'}`;
    connectBtn.hidden = authenticated;
    return authenticated;
  }

  connectBtn.addEventListener('click', async () => {
    connectBtn.disabled = true;
    connectBtn.textContent = 'Opening browser…';
    try {
      await api('/api/auth/start', { method: 'POST' });
      await Promise.all([loadAuthStatus(), loadLabels()]);
    } catch (err) {
      alert(`Google sign-in failed: ${err.message}`);
    } finally {
      connectBtn.disabled = false;
      connectBtn.textContent = 'Connect Gmail';
    }
  });

  // ── stats ────────────────────────────────────────────────────────────────

  function setStat(id, text) {
    const node = el(id);
    node.textContent = text;
    node.classList.remove('skeleton');
  }

  function renderRatioBar(keep, del) {
    const total = keep + del;
    const keepPct = total ? Math.round((keep / total) * 100) : 0;
    const delPct = total ? 100 - keepPct : 0;

    el('ratioFill').style.width = `${keepPct}%`;
    el('ratioKeepLabel').textContent = `Keep ${keepPct}%`;
    el('ratioDeleteLabel').textContent = `Delete ${delPct}%`;
    el('ratioBar').setAttribute(
      'aria-label',
      total
        ? `${keepPct}% of decisions kept, ${delPct}% queued for cleanup, out of ${total.toLocaleString()} total`
        : 'No decisions yet'
    );
  }

  async function loadStats() {
    const stats = await api('/api/stats');
    setStat('statTotal', stats.total.toLocaleString());
    setStat('statKeep', stats.keep.toLocaleString());
    setStat('statDelete', stats.delete.toLocaleString());
    setStat('stat24h', `${stats.last24h.keep + stats.last24h.delete} (${stats.last24h.delete} deleted)`);
    setStat('statLastRun', timeAgo(stats.lastDecisionAt));
    setStat('statNeedsReview', stats.needsReview.toLocaleString());
    setStat('statNeedsFoldering', stats.needsFoldering.toLocaleString());
    renderRatioBar(stats.keep, stats.delete);

    // Surface the rule/AI/correction split right on the filter itself — the AI
    // bucket is the one worth a human skim, since rules and corrections are
    // deterministic by definition.
    el('optKeep').textContent = `Keep (${stats.keep.toLocaleString()})`;
    el('optDelete').textContent = `Delete (${stats.delete.toLocaleString()})`;
    el('optRule').textContent = `Rule (${stats.byMethod.rule.toLocaleString()})`;
    el('optAi').textContent = `AI (${stats.byMethod.ai.toLocaleString()})`;
    el('optCorrection').textContent = `Correction (${stats.byMethod.correction.toLocaleString()})`;

    topSendersList.innerHTML = '';
    if (!stats.topDeletedSenders.length) {
      topSendersList.innerHTML = '<li class="empty-row">Nothing queued yet.</li>';
    } else {
      for (const s of stats.topDeletedSenders) {
        const li = document.createElement('li');
        li.innerHTML = `<span class="list-primary" title="${escapeHtml(s.from)}">${escapeHtml(s.from)}</span><span class="list-count">${s.count}</span>`;
        topSendersList.appendChild(li);
      }
    }

    topFoldersList.innerHTML = '';
    if (!stats.topFolders.length) {
      topFoldersList.innerHTML = '<li class="empty-row">No kept mail foldered yet.</li>';
    } else {
      for (const f of stats.topFolders) {
        const li = document.createElement('li');
        li.innerHTML = `<span class="list-primary" title="${escapeHtml(f.label)}">${escapeHtml(f.label)}</span><span class="list-count">${f.count}</span>`;
        topFoldersList.appendChild(li);
      }
    }
  }

  // ── labels (folder-assignment candidates) ──────────────────────────────────

  async function loadLabels() {
    const labelsStatus = el('labelsStatus');
    try {
      const { authenticated, labels } = await api('/api/labels');

      if (!authenticated) {
        labelsStatus.innerHTML = '<span class="muted">Connect Gmail (above) to see which of your labels are available for folder assignment.</span>';
        return;
      }

      // "Unsorted" is auto-created on first run and is always a valid folder-fix
      // target even if this fetch happens to run before that label exists yet.
      availableLabels = labels.includes('Unsorted') ? labels : [...labels, 'Unsorted'];

      if (!labels.length) {
        labelsStatus.innerHTML = '<span class="muted">You don\'t have any custom Gmail labels yet, so kept emails will only get filed as "Unsorted". Create a label in Gmail (e.g. "Finance" or "Travel") and it\'ll show up here automatically.</span>';
        return;
      }

      labelsStatus.innerHTML = `
        <span class="muted">${labels.length} label${labels.length === 1 ? '' : 's'} available for the AI to file kept emails into:</span>
        <div class="label-chip-list">
          ${labels.map(l => `<span class="tag tag--muted">${escapeHtml(l)}</span>`).join('')}
        </div>
      `;
    } catch (err) {
      labelsStatus.innerHTML = `<span class="muted">Could not load labels: ${escapeHtml(err.message)}</span>`;
    }
  }

  // ── corrections ──────────────────────────────────────────────────────────

  async function loadCorrections() {
    const list = await api('/api/corrections');
    correctionsList.innerHTML = '';
    if (!list.length) {
      correctionsList.innerHTML = '<li class="empty-row">None yet — flag a wrong decision or folder below.</li>';
      return;
    }
    for (const c of list.slice().reverse()) {
      const hasDecision = c.decision === 'keep' || c.decision === 'delete';
      const hasLabel = !!c.label;
      let summary, removeType;
      if (hasDecision && hasLabel) {
        summary = `always ${escapeHtml(c.decision)} · file as ${escapeHtml(c.label)}`;
        removeType = ''; // mixed record — remove clears both, edge case the dashboard itself never creates
      } else if (hasLabel) {
        summary = `always file as ${escapeHtml(c.label)}`;
        removeType = 'label';
      } else {
        summary = `always ${escapeHtml(c.decision)}`;
        removeType = 'decision';
      }
      if (c.subjectContains) summary += ` · only if subject contains ${escapeHtml(c.subjectContains)}`;
      const li = document.createElement('li');
      li.innerHTML = `
        <span>
          <span class="list-primary">${escapeHtml(c.email)}</span>
          <div class="list-secondary">${summary}</div>
        </span>
        <button class="btn btn-ghost btn-small" data-remove="${escapeHtml(c.email)}" data-remove-type="${removeType}" data-remove-subject="${escapeHtml(c.subjectContains || '')}" aria-label="Remove correction for ${escapeHtml(c.email)}">Remove</button>
      `;
      correctionsList.appendChild(li);
    }
  }

  correctionsList.addEventListener('click', async e => {
    const btn = e.target.closest('[data-remove]');
    if (!btn) return;
    const email = btn.dataset.remove;
    const type = btn.dataset.removeType;
    btn.disabled = true;
    try {
      const qs = new URLSearchParams({ subjectContains: btn.dataset.removeSubject });
      if (type) qs.set('type', type);
      await api(`/api/corrections/${encodeURIComponent(email)}?${qs}`, { method: 'DELETE' });
      await loadCorrections();
    } catch (err) {
      alert(`Could not remove correction: ${err.message}`);
    }
  });

  async function submitCorrection(row) {
    const flipped = row.decision === 'delete' ? 'keep' : 'delete';
    try {
      await api('/api/corrections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: row.from,
          subject: row.subject,
          decision: flipped,
          originalDecision: row.decision,
          originalMethod: row.method,
          reason: 'flagged wrong from dashboard',
        }),
      });
      await Promise.all([loadCorrections(), loadStats()]);
    } catch (err) {
      alert(`Could not save correction: ${err.message}`);
    }
  }

  async function submitFolderCorrection(row, label) {
    try {
      await api('/api/corrections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: row.from,
          subject: row.subject,
          label,
          originalLabel: row.label || null,
          reason: 'folder fixed from dashboard',
        }),
      });
      await Promise.all([loadCorrections(), loadStats()]);
    } catch (err) {
      alert(`Could not save folder correction: ${err.message}`);
    }
  }

  // ── decisions table ──────────────────────────────────────────────────────

  function renderSkeletonRows(count = 6) {
    decisionsBody.innerHTML = Array.from({ length: count }, () => `
      <tr>
        <td><span class="skeleton" style="display:inline-block;width:56px;height:20px;">&nbsp;</span></td>
        <td><span class="skeleton" style="display:inline-block;width:70%;height:16px;">&nbsp;</span></td>
        <td><span class="skeleton" style="display:inline-block;width:85%;height:16px;">&nbsp;</span></td>
        <td><span class="skeleton" style="display:inline-block;width:60%;height:16px;">&nbsp;</span></td>
        <td><span class="skeleton" style="display:inline-block;width:60px;height:16px;">&nbsp;</span></td>
        <td><span class="skeleton" style="display:inline-block;width:50px;height:16px;">&nbsp;</span></td>
        <td><span class="skeleton" style="display:inline-block;width:50px;height:16px;">&nbsp;</span></td>
        <td></td>
      </tr>
    `).join('');
  }

  // Kept rows get a folder picker instead of a static pill, so a wrong or
  // missing folder can be fixed inline. Delete rows never had a folder to begin
  // with, so they stay a plain dash.
  function buildFolderCell(row) {
    if (row.decision !== 'keep') return '<span class="muted">—</span>';

    const options = new Set(availableLabels.length ? availableLabels : ['Unsorted']);
    if (row.label) options.add(row.label);
    const sorted = [...options].sort((a, b) => a.localeCompare(b));
    const current = row.label || '';

    // Without a real "nothing chosen" option, a <select> with no `selected`
    // attribute defaults to displaying its first item — which, alphabetically,
    // can be an actual label name. That falsely implies a folder was assigned
    // when none was. This blank option is the true default for an unfoldered row.
    const blankOption = `<option value=""${current ? '' : ' selected'}>— choose folder —</option>`;
    const optionTags = sorted.map(name =>
      `<option value="${escapeHtml(name)}"${name === current ? ' selected' : ''}>${escapeHtml(name)}</option>`
    ).join('');

    const needsFix = !current || current === 'Unsorted';
    const ariaLabel = `Folder for ${escapeHtml(row.subject || '(no subject)')} from ${escapeHtml(row.from)}`;
    return `<select class="folder-select${needsFix ? ' folder-select-warn' : ''}" data-folder-fix aria-label="${ariaLabel}">${blankOption}${optionTags}</select>`;
  }

  function renderDecisions(data) {
    decisionsBody.innerHTML = '';
    if (!data.items.length) {
      decisionsBody.innerHTML = '<tr><td colspan="8" class="empty-row">No decisions match these filters.</td></tr>';
    } else {
      for (const row of data.items) {
        const tr = document.createElement('tr');
        const verdictClass = row.decision === 'delete' ? 'tag--delete' : 'tag--keep';
        const flipLabel = row.decision === 'delete' ? 'Keep instead' : 'Delete instead';
        const flipAria = `${flipLabel}: ${row.subject || '(no subject)'} from ${row.from}`;
        const folderCell = buildFolderCell(row);
        // Only flag AI decisions the AI itself wasn't fully sure about — rule and
        // correction decisions are deterministic, and "high" confidence needs no callout.
        const confidenceFlag = (row.method === 'ai' && row.confidence && row.confidence !== 'high')
          ? `<span class="tag tag--warn">${escapeHtml(row.confidence)} confidence</span>`
          : '';

        tr.innerHTML = `
          <td><span class="tag tag--strong ${verdictClass}">${escapeHtml(row.decision)}</span></td>
          <td class="cell-from">${escapeHtml(row.from)}</td>
          <td>${escapeHtml(row.subject || '(no subject)')}</td>
          <td class="cell-reason">${escapeHtml(row.reason)}</td>
          <td>${folderCell}</td>
          <td><div class="method-cell"><span class="tag tag--muted">${escapeHtml(row.method)}</span>${confidenceFlag}</div></td>
          <td class="muted">${timeAgo(row.ts)}</td>
          <td><button class="btn btn-ghost btn-small" data-flip aria-label="${escapeHtml(flipAria)}">${flipLabel}</button></td>
        `;
        tr.querySelector('[data-flip]').addEventListener('click', e => {
          e.target.disabled = true;
          e.target.textContent = 'Saving…';
          submitCorrection(row);
        });
        const folderSelect = tr.querySelector('[data-folder-fix]');
        if (folderSelect) {
          folderSelect.addEventListener('change', e => {
            const newLabel = e.target.value;
            // Blank is a placeholder, not a real choice — re-selecting it saves nothing.
            if (!newLabel || newLabel === (row.label || '')) return;
            e.target.disabled = true;
            submitFolderCorrection(row, newLabel).finally(() => {
              e.target.disabled = false;
              e.target.classList.toggle('folder-select-warn', newLabel === 'Unsorted');
            });
          });
        }
        decisionsBody.appendChild(tr);
      }
    }

    const from = data.total === 0 ? 0 : state.offset + 1;
    const to = Math.min(state.offset + state.limit, data.total);
    pageInfo.textContent = `${from}–${to} of ${data.total.toLocaleString()}`;
    prevBtn.disabled = state.offset === 0;
    nextBtn.disabled = to >= data.total;
  }

  async function loadDecisions() {
    const params = new URLSearchParams({
      limit: state.limit,
      offset: state.offset,
      ...(state.decision && { decision: state.decision }),
      ...(state.method && { method: state.method }),
      ...(state.q && { q: state.q }),
      ...(state.reviewOnly && { reviewOnly: 'true' }),
      ...(state.unsortedOnly && { unsortedOnly: 'true' }),
    });
    renderSkeletonRows();
    const data = await api(`/api/decisions?${params}`);
    renderDecisions(data);
  }

  // Only one quick filter (review / foldering) is active at a time — picking
  // a manual filter, or the other quick filter, clears whichever was active.
  function exitQuickFilter() {
    if (!state.reviewOnly && !state.unsortedOnly) return;
    state.reviewOnly = false;
    state.unsortedOnly = false;
    quickFilterBanner.hidden = true;
  }

  function enterQuickFilter(text) {
    state.decision = '';
    state.method = '';
    state.q = '';
    state.offset = 0;
    el('decisionFilter').value = '';
    el('methodFilter').value = '';
    el('searchInput').value = '';
    quickFilterText.textContent = text;
    quickFilterBanner.hidden = false;
    decisionsPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    loadDecisions();
  }

  let searchDebounce;
  el('searchInput').addEventListener('input', e => {
    exitQuickFilter();
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      state.q = e.target.value.trim();
      state.offset = 0;
      loadDecisions();
    }, 300);
  });

  el('decisionFilter').addEventListener('change', e => {
    exitQuickFilter();
    state.decision = e.target.value;
    state.offset = 0;
    loadDecisions();
  });

  el('methodFilter').addEventListener('change', e => {
    exitQuickFilter();
    state.method = e.target.value;
    state.offset = 0;
    loadDecisions();
  });

  needsReviewCard.addEventListener('click', () => {
    state.reviewOnly = true;
    state.unsortedOnly = false;
    enterQuickFilter('Showing only AI decisions marked medium or low confidence.');
  });

  needsFolderingCard.addEventListener('click', () => {
    state.unsortedOnly = true;
    state.reviewOnly = false;
    enterQuickFilter('Showing only kept emails still marked Unsorted or missing a folder.');
  });

  clearQuickFilterBtn.addEventListener('click', () => {
    exitQuickFilter();
    state.offset = 0;
    loadDecisions();
  });

  prevBtn.addEventListener('click', () => {
    state.offset = Math.max(0, state.offset - state.limit);
    loadDecisions();
  });

  nextBtn.addEventListener('click', () => {
    state.offset += state.limit;
    loadDecisions();
  });

  // ── run cleanup (SSE) ───────────────────────────────────────────────────

  function logLine(text, cls) {
    const line = document.createElement('div');
    if (cls) line.className = cls;
    line.textContent = text;
    runLog.appendChild(line);
    runLog.scrollTop = runLog.scrollHeight;
  }

  function handleRunEvent(event) {
    switch (event.type) {
      case 'error':
        logLine(`Error: ${event.message}`, 'log-error');
        break;
      case 'provider':
        logLine(`AI provider: ${event.provider}`);
        break;
      case 'auth-start':
        logLine('Waiting for Google sign-in in your browser…');
        break;
      case 'labels-loaded':
        logLine(event.count
          ? `Found ${event.count} existing label(s) to file keeps into: ${event.names.join(', ')}`
          : 'No existing labels found — kept emails will stay in the inbox unlabeled.');
        break;
      case 'listing':
        logLine(event.includeRead ? 'Fetching inbox threads (read and unread)…' : 'Fetching unread inbox threads…');
        break;
      case 'listed':
        logLine(`Found ${event.count} threads.`);
        break;
      case 'empty':
        logLine('No matching threads found.');
        break;
      case 'batch-start':
        logLine(`\nBatch ${event.batch} (${event.from}–${event.to} of ${event.total})`);
        break;
      case 'pass1-done':
        logLine(`  ${event.ruleCount} rule-classified, ${event.aiCount} sent to AI`);
        break;
      case 'ai-error':
        logLine(`  AI batch failed: ${event.message} — defaulting to keep`, 'log-error');
        break;
      case 'folder-error':
        logLine(`  Folder assignment failed: ${event.message} — kept emails left unlabeled this batch`, 'log-error');
        break;
      case 'fetch-error':
        logLine(`  Error fetching thread ${event.threadId}: ${event.message}`, 'log-error');
        break;
      case 'apply-error':
        logLine(`  Error applying decision for ${event.threadId}: ${event.message}`, 'log-error');
        break;
      case 'folder-apply-error':
        logLine(`  Error applying folder label for ${event.threadId}: ${event.message}`, 'log-error');
        break;
      case 'decision': {
        const cls = event.result.decision === 'delete' ? 'log-decision-delete' : 'log-decision-keep';
        const folderSuffix = event.result.label ? `  →  ${event.result.label}` : '';
        const confidenceSuffix = (event.result.method === 'ai' && event.result.confidence && event.result.confidence !== 'high')
          ? `  [${event.result.confidence} confidence]`
          : '';
        logLine(`  ${event.result.decision.toUpperCase().padEnd(6)} ${event.info.subject || '(no subject)'}${folderSuffix}${confidenceSuffix}`, cls);
        break;
      }
      case 'batch-done':
        logLine(`  Batch summary — Keep: ${event.kept}, Delete: ${event.queued}, Foldered: ${event.foldered}${event.errors ? `, Errors: ${event.errors}` : ''}`);
        break;
      case 'done':
        logLine(`\nDone. Keep: ${event.totalKept}, Queued for cleanup: ${event.totalQueued}${event.totalErrors ? `, Errors: ${event.totalErrors}` : ''}`);
        runSummary.textContent = `Keep ${event.totalKept} · Delete ${event.totalQueued}${event.totalErrors ? ` · Errors ${event.totalErrors}` : ''}`;
        break;
    }
  }

  const runBtnDefaultLabel = runBtn.textContent;

  function setRunButtonRunning(running) {
    runBtn.disabled = running;
    if (running) {
      runBtn.innerHTML = '<span class="pulse-dot" aria-hidden="true"></span> Running…';
    } else {
      runBtn.textContent = runBtnDefaultLabel;
    }
  }

  runBtn.addEventListener('click', () => {
    if (state.running) return;
    state.running = true;
    setRunButtonRunning(true);
    runPanel.hidden = false;
    runPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    runLog.innerHTML = '';
    runSummary.textContent = 'Starting…';

    const includeReadBox = document.getElementById('includeReadToggle');
    const includeRead = !!(includeReadBox && includeReadBox.checked);
    const source = new EventSource(`/api/run/stream${includeRead ? '?includeRead=true' : ''}`);

    source.onmessage = e => {
      try {
        handleRunEvent(JSON.parse(e.data));
      } catch {
        // ignore malformed frame
      }
    };

    source.onerror = () => {
      source.close();
      state.running = false;
      setRunButtonRunning(false);
      loadLabels().then(() => loadDecisions());
      loadStats();
      loadCorrections();
    };
  });

  // ── init ─────────────────────────────────────────────────────────────────

  (async function init() {
    await Promise.all([loadConfig(), loadAuthStatus()]);
    // Labels first, so the folder picker has the full option list on first paint.
    await loadLabels();
    await Promise.all([loadStats(), loadDecisions(), loadCorrections()]);
  })();
})();
