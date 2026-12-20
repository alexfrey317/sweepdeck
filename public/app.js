// SweepDeck PWA controller: swipe physics, keyboard shortcuts, on-device PII,
// token auth, Chrome extension handoff, and native iOS WKWebView bridge.

const DEFAULT_PROFILE = {
  firstName: '', lastName: '', email: '', phone: '',
  address1: '', address2: '', city: '', state: 'WI', zip: '',
  dobMonth: '', dobDay: '', dobYear: '',
  igHandle: '', igFriends: '', commentTemplate: 'Would love to win this! Entering for a chance!',
};

const PROFILE_KEY = 'sweepdeck_profile_v1';
const TOKEN_KEY = 'sweepdeck_api_token_v1';
const REALM_KEY = 'sweepdeck_realm_v1';
const IG_PACE_KEY = 'sweepdeck_ig_pace_v1';
const IG_HOURLY_LIMIT = 15;
const IG_OPENERS = [
  'Would love to win this!',
  'Entering for a chance to win!',
  'Count me in for this giveaway!',
  'Fingers crossed for this one!',
  'Such an awesome giveaway!',
];

const savedRealm = localStorage.getItem(REALM_KEY) === 'instagram' ? 'instagram' : 'web';

const state = {
  realm: savedRealm,
  lastWebMode: 'easy',
  mode: savedRealm === 'instagram' ? 'instagram' : 'easy',
  category: 'all',
  items: [],
  history: [],
  pendingSweep: null,
  nativeReady: Boolean(window.__SWEEPDECK_NATIVE__),
  profile: loadLocalProfile(),
  apiToken: localStorage.getItem(TOKEN_KEY) || '',
  inFlight: new Set(),
  syncTimer: null,
};

const $ = id => document.getElementById(id);

function loadLocalProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    return raw ? { ...DEFAULT_PROFILE, ...JSON.parse(raw) } : { ...DEFAULT_PROFILE };
  } catch {
    return { ...DEFAULT_PROFILE };
  }
}

function saveLocalProfile(patch) {
  const next = { ...DEFAULT_PROFILE, ...state.profile };
  for (const k of Object.keys(DEFAULT_PROFILE)) {
    if (k in patch) next[k] = String(patch[k] ?? '').trim();
  }
  state.profile = next;
  localStorage.setItem(PROFILE_KEY, JSON.stringify(next));
  syncBridgeConfig();
  if (state.nativeReady) {
    window.webkit?.messageHandlers?.sweepdeck?.postMessage({ type: 'saveProfile', profile: next });
  }
  return next;
}

function syncBridgeConfig() {
  window.postMessage({
    type: 'SWEEPDECK_SYNC_CONFIG',
    apiToken: state.apiToken,
    profile: state.profile,
  }, location.origin);
}

function updateBridgeBadge() {
  const badge = $('extBadge');
  if (state.nativeReady) {
    badge.textContent = 'iOS Autofill active';
    badge.classList.add('ok');
  }
}

async function api(path, opts = {}) {
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  if (state.apiToken) headers.authorization = `Bearer ${state.apiToken}`;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    const dlg = $('authDialog');
    if (dlg && !dlg.open) dlg.showModal();
    throw new Error('Unauthorized');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function fmtArv(arv) {
  return arv ? `$${Number(arv).toLocaleString()}` : null;
}

function fmtEnds(ms) {
  if (!ms) return 'No end date';
  const diffH = Math.round((ms - Date.now()) / 3600e3);
  if (diffH < 0) return 'Ended';
  if (diffH < 24) return `${diffH}h left`;
  const days = Math.ceil(diffH / 24);
  const d = new Date(ms);
  return `${days}d left (${d.toLocaleDateString()})`;
}

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function summarizePrize(item) {
  const text = `${item.title || ''}\n${item.prize_summary || ''}`;
  // 1. Prefer an explicit "$amount + prize noun" (e.g. "$1,500 Amazon Gift Card", "$5,000 Cash").
  const dollarPrize = text.match(/\$\s?[\d,]+(?:\.\d{2})?k?\s+(?:[a-z0-9+&'-]+\s+){0,5}(?:e-?gift card|gift card|cash|trip|vacation|getaway|cruise|shopping spree|credit|check|bundle|package|prize|award|voucher|giveaway|sweepstakes)/i);
  let phrase = dollarPrize ? dollarPrize[0] : '';
  if (!phrase) {
    const m = text.match(/(?:grand prize|prize(?:\s+package)?|chance to win|enter to win|could win|win)\s*[:–-]?\s*([^.!?\n;|]{5,90})/i);
    phrase = m ? m[1] : (item.title || '');
  }
  // Drop sponsor prefix before a leading "$amount" if one survived.
  const dollarIdx = phrase.search(/\$\s?[\d,]/);
  if (dollarIdx > 0 && dollarIdx < 45) phrase = phrase.slice(dollarIdx);

  phrase = phrase
    .replace(/\b(?:sweepstakes|giveaway|contest|instant win game|promotion)\b.*$/i, '')
    .replace(/\s+(?:from|with|by|at|via|courtesy of)\s+[^,]{2,40}$/i, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:–-]+|[\s,:–-]+$/g, '');

  const arv = fmtArv(item.arv_usd);
  if (phrase.length < 4) {
    const cat = (item.categories || []).filter(c => c !== 'other')[0] || 'Prize';
    phrase = cat.charAt(0).toUpperCase() + cat.slice(1);
  }
  if (arv && !phrase.includes('$')) return `${arv} — ${phrase}`;
  return phrase;
}

function getIgHourlyCount() {
  const cutoff = Date.now() - 3600e3;
  try {
    const times = JSON.parse(localStorage.getItem(IG_PACE_KEY) || '[]').filter(t => t > cutoff);
    localStorage.setItem(IG_PACE_KEY, JSON.stringify(times));
    return times.length;
  } catch {
    return 0;
  }
}

function recordIgEntry() {
  const cutoff = Date.now() - 3600e3;
  try {
    const times = JSON.parse(localStorage.getItem(IG_PACE_KEY) || '[]').filter(t => t > cutoff);
    times.push(Date.now());
    localStorage.setItem(IG_PACE_KEY, JSON.stringify(times));
  } catch {}
}

function parseIgChecklist(item) {
  const text = `${item.title || ''}\n${item.prize_summary || ''}\n${item.instructions || ''}`;
  const steps = [];
  const handles = [...new Set((text.match(/@[a-z0-9._]{2,30}/gi) || []).map(h => h.toLowerCase()))]
    .filter(h => h !== '@sweepsplease')
    .slice(0, 3);
  if (handles.length) steps.push(`Follow ${handles.join(' ')}`);
  else if (/\bfollow\b/i.test(text)) steps.push('Follow host');

  if (/\blike\b/i.test(text) || !steps.length) steps.push('Like post');

  const tagMatch = text.match(/tag\s+(\d+|a|one|two|three)\s+friend/i);
  const tagWords = { a: 1, one: 1, two: 2, three: 3 };
  const tagCount = tagMatch
    ? Math.min(3, Number(tagMatch[1]) || tagWords[tagMatch[1].toLowerCase()] || 1)
    : (/\b(tag|comment)\b/i.test(text) ? 1 : 0);
  if (tagCount > 0) steps.push(`Tag ${tagCount} friend${tagCount > 1 ? 's' : ''}`);
  if (/\bstory|stories\b/i.test(text)) steps.push('Bonus: Story');
  if (/\blink in (?:our |their )?bio\b/i.test(text)) steps.push('Link in bio');
  return { steps, tagCount };
}

function buildIgComment(item, tagCount) {
  const custom = (state.profile.commentTemplate || '').trim();
  const base = custom && custom !== DEFAULT_PROFILE.commentTemplate
    ? custom
    : IG_OPENERS[Number(item.id || 0) % IG_OPENERS.length];
  const friends = String(state.profile.igFriends || '')
    .split(/[\s,;]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => (s.startsWith('@') ? s : `@${s}`));
  if (!friends.length || tagCount <= 0) return base;
  const start = Number(item.id || 0) % friends.length;
  const picked = [];
  for (let i = 0; i < Math.min(tagCount, friends.length); i++) {
    picked.push(friends[(start + i) % friends.length]);
  }
  return `${base} ${picked.join(' ')}`;
}

function applyRealmUI() {
  const isIg = state.realm === 'instagram';
  document.body.classList.toggle('ig-mode', isIg);
  document.querySelectorAll('.realm').forEach(b => b.classList.toggle('active', b.dataset.realm === state.realm));
  $('modeTabs').classList.toggle('hidden', isIg);
  $('btnMoveGroup').classList.toggle('hidden', isIg);
  $('btnEnter').innerHTML = isIg ? '📸<span>Open IG</span>' : '⚡<span>Open &amp; Fill</span>';
}

function renderDeck() {
  const deck = $('deck');
  deck.innerHTML = '';

  if (!state.items.length) {
    deck.innerHTML = `
      <div class="empty">
        <h3>Queue clear for ${esc(state.mode)}</h3>
        <p>Hit <strong>Sync</strong> to pull fresh sweepstakes or switch modes.</p>
      </div>`;
    return;
  }

  // Render top 2 cards so the next card peeks smoothly behind the active one.
  const visible = state.items.slice(0, 2).reverse();
  for (const item of visible) {
    const isTop = item.id === state.items[0].id;
    const card = document.createElement('article');
    card.className = isTop ? 'card' : 'card behind';
    card.dataset.id = item.id;

    const arv = fmtArv(item.arv_usd);
    const cats = (item.categories || []).map(c => `<span class="badge cat">${esc(c)}</span>`).join('');
    const host = (() => { try { return new URL(item.url).hostname.replace(/^www\./, ''); } catch { return item.source; } })();

    const isIg = item.platform === 'instagram' || state.realm === 'instagram';
    const igInfo = isIg ? parseIgChecklist(item) : null;
    const igComment = isIg ? buildIgComment(item, igInfo.tagCount) : '';

    card.innerHTML = `
      <div class="stamp enter">${isIg ? 'OPEN IG' : 'OPEN &amp; FILL'}</div>
      <div class="stamp skip">SKIP</div>
      <div class="stamp save">SAVE</div>
      <div>
        <div class="card-badges">
          <span class="badge ${esc(item.difficulty)}">${isIg ? 'instagram' : esc(item.difficulty)}</span>
          ${arv ? `<span class="badge arv">${esc(arv)}</span>` : ''}
          ${item.frequency !== 'once' ? `<span class="badge freq">${esc(item.frequency)}</span>` : ''}
          ${cats}
        </div>
        <h2>${esc(item.title)}</h2>
        <div class="prize-line" title="${esc(summarizePrize(item))}"><span class="prize-tag">WIN</span><span class="prize-text">${esc(summarizePrize(item))}</span></div>
        ${isIg ? `<div class="ig-checklist">${igInfo.steps.map(s => `<span class="ig-step">✓ ${esc(s)}</span>`).join('')}</div>` : ''}
        <p class="card-summary">${esc(item.prize_summary || item.instructions || 'Swipe right to open & prefill.')}</p>
        ${isIg ? `<div class="ig-comment-box"><span class="ig-comment-text" title="${esc(igComment)}">${esc(igComment)}</span><button type="button" class="copy-btn" data-copy>Copy</button></div>` : ''}
      </div>
      <div>
        <div class="card-meta">
          <div><span>Platform / Host</span><strong>${esc(item.platform)} · ${esc(host)}</strong></div>
          <div><span>Closes</span><strong>${esc(fmtEnds(item.ends_at))}</strong></div>
          <div><span>Source</span><strong>${esc(item.source)}</strong></div>
          <div><span>Entries Logged</span><strong>${item.entered_count || 0}</strong></div>
        </div>
        <div class="card-links">
          <a href="${esc(item.url)}" target="_blank" rel="noopener">Direct Link ↗</a>
          ${item.rules_url ? `<a href="${esc(item.rules_url)}" target="_blank" rel="noopener">Official Rules ↗</a>` : ''}
          ${!isIg && item.difficulty === 'hard' ? `<button type="button" class="copy-btn" data-copy>Copy Comment Snippet</button>` : ''}
        </div>
      </div>
    `;

    if (isTop) {
      attachDrag(card, item);
      card.querySelector('[data-copy]')?.addEventListener('click', async e => {
        e.stopPropagation();
        const snippet = isIg ? igComment : (state.profile.commentTemplate || 'Entering for a chance to win!');
        await navigator.clipboard.writeText(snippet).catch(() => {});
        const orig = e.target.textContent;
        e.target.textContent = 'Copied!';
        setTimeout(() => { e.target.textContent = orig; }, 1200);
      });
    }
    deck.appendChild(card);
  }
}

function attachDrag(card, item) {
  let startX = 0, startY = 0, dx = 0, dy = 0, active = false;
  const enterStamp = card.querySelector('.stamp.enter');
  const skipStamp = card.querySelector('.stamp.skip');
  const saveStamp = card.querySelector('.stamp.save');

  card.addEventListener('pointerdown', e => {
    if (e.target.closest('a, button')) return;
    active = true;
    startX = e.clientX;
    startY = e.clientY;
    card.classList.add('dragging');
    card.setPointerCapture(e.pointerId);
  });

  card.addEventListener('pointermove', e => {
    if (!active) return;
    dx = e.clientX - startX;
    dy = e.clientY - startY;
    card.style.transform = `translate(${dx}px, ${dy}px) rotate(${dx * 0.04}deg)`;
    enterStamp.style.opacity = Math.max(0, Math.min(1, dx / 100));
    skipStamp.style.opacity = Math.max(0, Math.min(1, -dx / 100));
    saveStamp.style.opacity = Math.max(0, Math.min(1, -dy / 100));
  });

  const end = () => {
    if (!active) return;
    active = false;
    card.classList.remove('dragging');
    const id = item.id;
    if (dx > 105) {
      openAndPrefill(item);
      card.style.transform = '';
      enterStamp.style.opacity = 0;
    } else if (dx < -105) {
      card.style.transform = 'translate(-480px, 20px) rotate(-18deg)';
      card.style.opacity = '0';
      setTimeout(() => actOnTop('skip', id), 160);
    } else if (dy < -105) {
      card.style.transform = 'translate(0, -420px)';
      card.style.opacity = '0';
      setTimeout(() => actOnTop('save', id), 160);
    } else {
      card.style.transform = '';
      enterStamp.style.opacity = 0;
      skipStamp.style.opacity = 0;
      saveStamp.style.opacity = 0;
    }
    dx = 0; dy = 0;
  };

  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);
}

function setPending(item) {
  state.pendingSweep = item;
  const bar = $('pendingBar');
  if (!item) {
    bar.classList.add('hidden');
    return;
  }
  $('pendingLabel').textContent = state.nativeReady
    ? `Autofilling "${item.title.slice(0, 38)}" — click Submit there or confirm here:`
    : `Opened "${item.title.slice(0, 38)}" — submit in browser, then confirm:`;
  bar.classList.remove('hidden');
}

function openAndPrefill(item) {
  if (!item) return;
  if (item.difficulty === 'difficult') {
    actOnTop('save');
    return;
  }
  const isIg = item.platform === 'instagram' || state.realm === 'instagram';
  const igComment = isIg ? buildIgComment(item, parseIgChecklist(item).tagCount) : '';
  if (isIg && igComment) navigator.clipboard?.writeText(igComment).catch(() => {});
  setPending(item);
  const sweep = { id: item.id, url: item.url, platform: item.platform, title: item.title };
  const profilePayload = isIg ? { ...state.profile, igComment } : state.profile;
  if (state.nativeReady && window.webkit?.messageHandlers?.sweepdeck?.postMessage) {
    window.webkit.messageHandlers.sweepdeck.postMessage({ type: 'open', sweep, profile: profilePayload });
  } else {
    window.open(item.url, 'sweepdeck_entry', 'noopener');
  }
}

async function removeCardAndRefresh(id) {
  const removed = state.items.find(x => x.id === id) || null;
  state.history.push({ id, item: removed, mode: state.mode });
  $('btnUndo').disabled = false;
  state.items = state.items.filter(x => x.id !== id);
  if (state.pendingSweep?.id === id) setPending(null);
  renderDeck();
  await refreshStats();
  if (state.items.length < 5) await loadQueue();
}

async function actOnTop(action, explicitId = null, extra = {}) {
  const targetId = explicitId ? Number(explicitId) : state.items[0]?.id;
  if (!targetId || state.inFlight.has(targetId)) return;
  state.inFlight.add(targetId);
  try {
    await api(`/api/sweeps/${targetId}/action`, {
      method: 'POST',
      body: JSON.stringify({ action, ...extra }),
    });
    if (action === 'enter' && state.realm === 'instagram') recordIgEntry();
  } finally {
    state.inFlight.delete(targetId);
  }
  await removeCardAndRefresh(targetId);
}

function openMoveSheet() {
  const top = state.items[0];
  if (!top) return;
  $('groupPicker').querySelectorAll('[data-reclassify]').forEach(btn => {
    btn.classList.toggle('hidden', btn.dataset.reclassify === state.mode);
  });
  $('skipDialog').showModal();
}

async function undoLast() {
  const peek = state.history[state.history.length - 1];
  if (!peek || state.inFlight.has(peek.id)) return;
  const last = state.history.pop();
  $('btnUndo').disabled = state.history.length === 0;
  const optimistic = Boolean(last.item && last.mode === state.mode && !state.items.some(x => x.id === last.id));
  if (optimistic) {
    state.items.unshift(last.item);
    renderDeck();
  }
  state.inFlight.add(last.id);
  try {
    await api(`/api/sweeps/${last.id}/action`, { method: 'POST', body: JSON.stringify({ action: 'undo' }) });
  } catch (err) {
    await Promise.all([loadQueue(), refreshStats()]);
    throw err;
  } finally {
    state.inFlight.delete(last.id);
  }
  await (optimistic ? refreshStats() : Promise.all([loadQueue(), refreshStats()]));
}

async function loadQueue() {
  const data = await api(`/api/queue?mode=${encodeURIComponent(state.mode)}&category=${encodeURIComponent(state.category)}&limit=50`);
  state.items = data.items || [];
  renderDeck();
}

async function refreshStats() {
  const s = await api('/api/stats');
  const pill = $('todayStat');
  if (state.realm === 'instagram') {
    const hr = getIgHourlyCount();
    pill.textContent = `${hr}/${IG_HOURLY_LIMIT} hr · ${s.enteredToday}d`;
    pill.classList.toggle('warn', hr >= 12);
  } else {
    pill.textContent = `${s.enteredToday} today`;
    pill.classList.remove('warn');
  }
  for (const key of ['easy', 'hard', 'difficult', 'daily', 'instagram', 'saved']) {
    const el = document.querySelector(`[data-cnt="${key}"]`);
    if (el) el.textContent = s[key] ?? 0;
  }
  renderSources(s.sources || [], s.sync);
}

function renderSources(sources, sync) {
  const statusEl = $('syncStatus');
  if (sync?.managedBy === 'github-actions') {
    statusEl.textContent = 'Scheduled polite scraping runs automatically via GitHub Actions every 6 hours.';
  } else if (sync?.running) {
    statusEl.textContent = 'Sync running politely in background...';
  } else if (sync?.finishedAt) {
    const added = Object.values(sync.lastReport || {}).reduce((acc, r) => acc + (r?.added || 0), 0);
    statusEl.textContent = `Last sync finished ${new Date(sync.finishedAt).toLocaleTimeString()} (+${added} new)`;
  }

  const list = $('sourcesList');
  if (!sources.length) {
    list.innerHTML = '<div class="muted">No sources synced yet. Click a sync button above.</div>';
    return;
  }
  list.innerHTML = sources.map(s => {
    const backedOff = s.backoff_until > Date.now();
    const badge = backedOff
      ? `<span class="err">Backoff (${esc(s.last_error)})</span>`
      : s.last_error
        ? `<span class="err">${esc(s.last_error)}</span>`
        : `<span class="ok">OK (+${s.items_added})</span>`;
    return `<div class="src-row"><strong>${esc(s.source)}</strong>${badge}</div>`;
  }).join('');
}

async function triggerSync(groups) {
  $('syncStatus').textContent = 'Starting polite delta sync...';
  await api('/api/sync', { method: 'POST', body: JSON.stringify({ groups }) });
  if (state.syncTimer) clearInterval(state.syncTimer);
  state.syncTimer = setInterval(async () => {
    try {
      const st = await api('/api/sync/status');
      await refreshStats();
      if (!st.running) {
        clearInterval(state.syncTimer);
        state.syncTimer = null;
        await loadQueue();
      }
    } catch {
      clearInterval(state.syncTimer);
      state.syncTimer = null;
    }
  }, 1500);
}

function switchRealm(nextRealm, reload = true) {
  const clean = nextRealm === 'instagram' ? 'instagram' : 'web';
  if (clean === state.realm && reload) return;
  if (state.realm === 'web' && clean === 'instagram') state.lastWebMode = state.mode;
  state.realm = clean;
  localStorage.setItem(REALM_KEY, state.realm);
  state.mode = state.realm === 'instagram' ? 'instagram' : state.lastWebMode;
  document.querySelectorAll('.mode').forEach(b => b.classList.toggle('active', b.dataset.mode === state.mode));
  applyRealmUI();
  setPending(null);
  if (reload) Promise.all([loadQueue(), refreshStats()]).catch(() => {});
}

// Extension & native iOS bridge messages.
window.__sweepdeckNativeReceive = msg => {
  if (!msg) return;
  if (msg.type === 'ready') {
    state.nativeReady = true;
    if (msg.apiToken) {
      state.apiToken = msg.apiToken;
      localStorage.setItem(TOKEN_KEY, msg.apiToken);
    }
    if (msg.profile && typeof msg.profile === 'object') {
      state.profile = { ...DEFAULT_PROFILE, ...msg.profile };
      localStorage.setItem(PROFILE_KEY, JSON.stringify(state.profile));
    }
    if (msg.nativeRealmSwitcher) {
      $('realmSwitch')?.classList.add('hidden');
      if (msg.realm) switchRealm(msg.realm, false);
    }
    const dlg = $('authDialog');
    if (dlg?.open) dlg.close();
    updateBridgeBadge();
    Promise.all([loadQueue(), refreshStats()]).catch(() => {});
  } else if (msg.type === 'setRealm' && msg.realm) {
    switchRealm(msg.realm, true);
  } else if (msg.type === 'entered' && msg.sweepId) {
    actOnTop('enter', Number(msg.sweepId)).catch(err => {
      console.error('Failed to persist entry:', err);
    });
  }
};

// UI Wiring
$('realmSwitch').addEventListener('click', e => {
  const btn = e.target.closest('.realm');
  if (!btn) return;
  switchRealm(btn.dataset.realm, true);
});

$('modeTabs').addEventListener('click', e => {
  const btn = e.target.closest('.mode');
  if (!btn) return;
  state.mode = btn.dataset.mode;
  state.lastWebMode = state.mode;
  document.querySelectorAll('.mode').forEach(b => b.classList.toggle('active', b === btn));
  setPending(null);
  loadQueue();
});

$('catPills').addEventListener('click', e => {
  const btn = e.target.closest('.cat');
  if (!btn) return;
  state.category = btn.dataset.cat;
  document.querySelectorAll('.cat').forEach(b => b.classList.toggle('active', b === btn));
  loadQueue();
});

$('btnSkip').addEventListener('click', () => actOnTop('skip', null, { reason: 'not_interested' }));
$('quickSkipRow').addEventListener('click', e => {
  const reasonBtn = e.target.closest('[data-skip-reason]');
  if (reasonBtn) {
    actOnTop('skip', null, { reason: reasonBtn.dataset.skipReason });
    return;
  }
  if (e.target.closest('#btnMoveGroup')) openMoveSheet();
});
$('skipDialog').addEventListener('click', e => {
  const reasonBtn = e.target.closest('[data-skip-reason]');
  if (reasonBtn) {
    $('skipDialog').close();
    actOnTop('skip', null, { reason: reasonBtn.dataset.skipReason });
    return;
  }
  const moveBtn = e.target.closest('[data-reclassify]');
  if (moveBtn) {
    $('skipDialog').close();
    actOnTop('reclassify', null, { target: moveBtn.dataset.reclassify });
  }
});
$('btnSave').addEventListener('click', () => actOnTop('save'));
$('btnUndo').addEventListener('click', undoLast);
$('btnEnter').addEventListener('click', () => openAndPrefill(state.items[0]));
$('btnPendingBroken').addEventListener('click', () => {
  if (state.pendingSweep) actOnTop('skip', state.pendingSweep.id, { reason: 'broken' });
});
$('btnConfirmEntered').addEventListener('click', () => {
  if (state.pendingSweep) actOnTop('enter', state.pendingSweep.id);
});

document.addEventListener('keydown', e => {
  if (e.target.closest('input, textarea, select') || document.querySelector('dialog[open]')) return;
  if (e.key === 'ArrowLeft') actOnTop('skip');
  else if (e.key === 'ArrowRight' || e.key === 'Enter') openAndPrefill(state.items[0]);
  else if (e.key === 'ArrowUp') actOnTop('save');
  else if (e.key === ' ') {
    e.preventDefault();
    if (state.pendingSweep) actOnTop('enter', state.pendingSweep.id);
    else if (state.items[0]) actOnTop('enter', state.items[0].id);
  } else if (e.key.toLowerCase() === 'z') undoLast();
});

for (const btn of document.querySelectorAll('[data-close]')) {
  btn.addEventListener('click', () => btn.closest('dialog').close());
}

$('btnProfile').addEventListener('click', () => {
  const form = $('profileForm');
  for (const [k, v] of Object.entries(state.profile)) {
    if (form.elements[k]) form.elements[k].value = v || '';
  }
  $('profileDialog').showModal();
});

$('profileForm').addEventListener('submit', e => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target).entries());
  saveLocalProfile(data);
  $('profileDialog').close();
});

$('authForm').addEventListener('submit', async e => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target).entries());
  state.apiToken = String(data.token || '').trim();
  localStorage.setItem(TOKEN_KEY, state.apiToken);
  syncBridgeConfig();
  $('authDialog').close();
  await Promise.all([loadQueue(), refreshStats()]).catch(() => {});
});

$('btnSources').addEventListener('click', async () => {
  await refreshStats();
  $('sourcesDialog').showModal();
});

for (const btn of document.querySelectorAll('[data-sync]')) {
  btn.addEventListener('click', () => triggerSync(btn.dataset.sync.split(',')));
}

$('btnAdd').addEventListener('click', () => $('addDialog').showModal());
$('addForm').addEventListener('submit', async e => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target).entries());
  await api('/api/sweeps', { method: 'POST', body: JSON.stringify(body) });
  e.target.reset();
  $('addDialog').close();
  await Promise.all([loadQueue(), refreshStats()]);
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// Initial boot: in iOS WKWebView, wait for Keychain token delivery via __sweepdeckNativeReceive('ready').
applyRealmUI();
updateBridgeBadge();
window.postMessage({ type: 'SWEEPDECK_PING' }, location.origin);
if (!state.nativeReady || state.apiToken) {
  if (!state.nativeReady && !Object.values(state.profile).some(v => v && v !== 'WI' && !String(v).startsWith('Would love'))) {
    api('/api/profile').then(p => {
      if (p && !p.onDeviceOnly && (p.firstName || p.email)) saveLocalProfile(p);
    }).catch(() => {});
  }
  Promise.all([loadQueue(), refreshStats()]).catch(() => {});
}
