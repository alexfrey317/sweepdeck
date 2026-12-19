// Manifest V3 service worker: opens sweepstakes in a reusable tab, persists session state
// across idle worker restarts, guards autofill by origin, and owns 'enter' persistence.

const DEFAULT_API_BASE = 'http://127.0.0.1:3195';

const WIDGET_HOST_SUFFIXES = [
  'viralsweep.com', 'gleam.io', 'woobox.com', 'shortstack.com', 'secondstreetapp.com',
  'promosimple.com', 'wyng.com', 'rafflecopter.com', 'airbaton.net', 'dja.com',
  'eprize.com', 'mardenkane.com', 'fooji.com', 'typeform.com', 'jotform.com',
];

function cleanHost(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); }
  catch { return ''; }
}

function isSameSiteOrWidget(url, expectedHost) {
  const host = cleanHost(url);
  if (!host) return false;
  if (host === expectedHost || host.endsWith(`.${expectedHost}`)) return true;
  return WIDGET_HOST_SUFFIXES.some(s => host === s || host.endsWith(`.${s}`));
}

function isHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function senderOrigin(sender) {
  try {
    const u = new URL(sender?.url || sender?.tab?.url || '');
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.origin : '';
  } catch {
    return '';
  }
}

async function readState() {
  return chrome.storage.session.get({ entryTabId: null, deckTabId: null, tabSweeps: {} });
}

async function writeState(patch) {
  await chrome.storage.session.set(patch);
}

async function readConfig() {
  return chrome.storage.local.get({ apiBase: DEFAULT_API_BASE, apiToken: '', profile: null });
}

async function saveConfig({ apiBase, apiToken, profile }) {
  const patch = {};
  if (apiBase && isHttpUrl(apiBase)) patch.apiBase = apiBase.replace(/\/+$/, '');
  if (typeof apiToken === 'string') patch.apiToken = apiToken;
  if (profile && typeof profile === 'object') patch.profile = profile;
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
}

async function fetchJson(path, opts = {}) {
  const cfg = await readConfig();
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  if (cfg.apiToken) headers.authorization = `Bearer ${cfg.apiToken}`;
  const res = await fetch(`${cfg.apiBase}${path}`, { ...opts, headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function runAutofillOnTab(tabId, entry, { manual = false } = {}) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return; }
  const currentHost = cleanHost(tab.url);
  if (!currentHost) return;

  // Guard against leaking PII if the user manually browsed away to an unrelated site.
  if (!manual && entry?.expectedHost && !isSameSiteOrWidget(tab.url, entry.expectedHost)) {
    if (entry.filledOnce) {
      const st = await readState();
      delete st.tabSweeps[String(tabId)];
      await writeState({ tabSweeps: st.tabSweeps });
      return;
    }
    entry.expectedHost = currentHost;
  }

  const cfg = await readConfig();
  let profile = cfg.profile || {};
  let recipes = {};
  try {
    const recRes = await fetchJson('/api/recipes');
    recipes = recRes.recipes || {};
    // Fallback to local SQLite profile only if on-device profile is empty and server is localhost.
    if (!Object.values(profile).some(Boolean) && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(cfg.apiBase)) {
      const localProf = await fetchJson('/api/profile').catch(() => null);
      if (localProf && !localProf.onDeviceOnly) profile = localProf;
    }
  } catch {
    // Still autofill with on-device profile even if recipes fetch fails transiently.
  }

  const payload = {
    sweep: entry?.sweep || null,
    allowedHost: entry?.expectedHost || currentHost,
    widgetHosts: WIDGET_HOST_SUFFIXES,
    profile,
    recipe: recipes[currentHost] || null,
  };

  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['autofill.js'] });
    await chrome.tabs.sendMessage(tabId, { type: 'SWEEPDECK_FILL', payload });
    if (entry) {
      entry.filledOnce = true;
      const st = await readState();
      st.tabSweeps[String(tabId)] = entry;
      await writeState({ tabSweeps: st.tabSweeps });
    }
  } catch {
    // Disallowed frames/URLs fail silently while allowed frames still run.
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'SWEEPDECK_SYNC_CONFIG') {
    const origin = senderOrigin(sender);
    if (!origin) { sendResponse({ ok: false }); return false; }
    saveConfig({ apiBase: origin, apiToken: msg.apiToken, profile: msg.profile }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg?.type === 'SWEEPDECK_OPEN' && msg.sweep?.url) {
    const origin = senderOrigin(sender);
    if (!origin || !isHttpUrl(msg.sweep.url)) {
      sendResponse({ ok: false, error: 'Invalid URL or sender' });
      return false;
    }
    (async () => {
      await saveConfig({ apiBase: origin, apiToken: msg.apiToken, profile: msg.profile });
      const st = await readState();
      const deckTabId = sender.tab?.id ?? st.deckTabId;
      let tab = null;
      let entryTabId = st.entryTabId;
      if (entryTabId !== null) {
        try { tab = await chrome.tabs.update(entryTabId, { url: msg.sweep.url, active: true }); }
        catch { entryTabId = null; }
      }
      if (!tab) {
        tab = await chrome.tabs.create({ url: msg.sweep.url, active: true });
        entryTabId = tab.id;
      }
      st.tabSweeps[String(tab.id)] = {
        sweep: msg.sweep,
        expectedHost: cleanHost(msg.sweep.url),
        filledOnce: false,
      };
      await writeState({ entryTabId, deckTabId, tabSweeps: st.tabSweeps });
      sendResponse({ ok: true, tabId: tab.id });
    })();
    return true;
  }

  if (msg?.type === 'SWEEPDECK_SUBMITTED') {
    (async () => {
      const st = await readState();
      const tabId = sender.tab?.id;
      const entry = tabId ? st.tabSweeps[String(tabId)] : null;
      const sweep = msg.sweep || entry?.sweep;
      if (!sweep?.id) {
        sendResponse({ ok: false });
        return;
      }
      try {
        await fetchJson(`/api/sweeps/${sweep.id}/action`, {
          method: 'POST',
          body: JSON.stringify({ action: 'enter' }),
        });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
        return;
      }
      if (st.deckTabId !== null) {
        chrome.tabs.sendMessage(st.deckTabId, { type: 'SWEEPDECK_ENTERED', sweepId: sweep.id }).catch(() => {});
      }
      if (tabId) {
        delete st.tabSweeps[String(tabId)];
        await writeState({ tabSweeps: st.tabSweeps });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'SWEEPDECK_REFILL' && sender.tab?.id) {
    readState()
      .then(st => runAutofillOnTab(sender.tab.id, st.tabSweeps[String(sender.tab.id)] || null, { manual: true }))
      .then(() => sendResponse({ ok: true }));
    return true;
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete') return;
  readState().then(st => {
    const entry = st.tabSweeps[String(tabId)];
    if (entry) setTimeout(() => runAutofillOnTab(tabId, entry), 900);
  });
});

chrome.tabs.onRemoved.addListener(tabId => {
  readState().then(st => {
    const patch = {};
    if (tabId === st.entryTabId) patch.entryTabId = null;
    if (tabId === st.deckTabId) patch.deckTabId = null;
    if (st.tabSweeps[String(tabId)]) {
      delete st.tabSweeps[String(tabId)];
      patch.tabSweeps = st.tabSweeps;
    }
    if (Object.keys(patch).length) writeState(patch);
  });
});

chrome.action.onClicked.addListener(tab => {
  if (!tab?.id) return;
  readState().then(st => runAutofillOnTab(tab.id, st.tabSweeps[String(tab.id)] || null, { manual: true }));
});
