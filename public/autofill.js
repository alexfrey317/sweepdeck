// Deterministic 3-layer sweepstakes autofill engine (zero LLM calls, NEVER auto-submits).
// Exported onto globalThis.__sweepdeckAutofill for direct Node unit testing.
(function () {
  const STATE_NAMES = {
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
    CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia',
    HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas',
    KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts',
    MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
    NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico',
    NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma',
    OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
    TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington',
    WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  };

  // Layer 1: Deterministic platform adapters (override selectors for top sweepstakes engines).
  const PLATFORM_ADAPTERS = {
    airbaton: {
      dobMonth: 'input[name*="month" i], select[name*="month" i], input[placeholder*="MM" i]',
      dobDay: 'input[name*="day" i], select[name*="day" i], input[placeholder*="DD" i]',
      dobYear: 'input[name*="year" i], select[name*="year" i], input[placeholder*="YYYY" i]',
    },
    viralsweep: {
      firstName: 'input[name="first_name"]',
      lastName: 'input[name="last_name"]',
      email: 'input[name="email"]',
      phone: 'input[name="phone"]',
      zip: 'input[name="zip"]',
    },
    dja: {
      firstName: 'input[name*="FirstName" i], input[id*="FirstName" i]',
      lastName: 'input[name*="LastName" i], input[id*="LastName" i]',
      email: 'input[name*="Email" i], input[id*="Email" i]',
    },
    secondstreet: {
      firstName: 'input[name*="firstName" i]',
      lastName: 'input[name*="lastName" i]',
      email: 'input[name*="email" i]',
      zip: 'input[name*="postal" i], input[name*="zip" i]',
    },
  };

  // Standard HTML autocomplete tokens take priority over free-text heuristics so
  // tokens like "address-level2" (city) never collide with "address" (street).
  const AUTOCOMPLETE_MAP = {
    'given-name': 'firstName',
    'family-name': 'lastName',
    'name': 'fullName',
    'email': 'email',
    'tel': 'phone',
    'tel-national': 'phone',
    'street-address': 'address1',
    'address-line1': 'address1',
    'address-line2': 'address2',
    'address-level2': 'city',
    'address-level1': 'state',
    'postal-code': 'zip',
    'bday': 'dob',
    'bday-month': 'dobMonth',
    'bday-day': 'dobDay',
    'bday-year': 'dobYear',
  };

  // Layer 3: Deterministic field heuristics ordered from most specific to broadest.
  const FIELD_RULES = [
    ['confirmEmail', /\b(confirm|verify|re-?enter|repeat)\b.*\bemail\b|\bemail.*(confirm|verify)/i],
    ['firstName', /\b(first|given|fname)[ _-]?name\b|\bfname\b/i],
    ['lastName', /\b(last|family|sur|lname)[ _-]?name\b|\blname\b/i],
    ['fullName', /\b(full[ _-]?name|your[ _-]?name|^name$)\b/i],
    ['email', /\be-?mail\b/i],
    ['phone', /\b(phone|mobile|cell|telephone|tel)\b/i],
    ['address2', /\b(apt|apartment|suite|unit|address[ _-]?2|addr2|line[ _-]?2)\b/i],
    ['address1', /\b(street|address|addr1|address[ _-]?1|line[ _-]?1)\b/i],
    ['city', /\b(city|town|locality)\b/i],
    ['state', /\b(state|province|region)\b/i],
    ['zip', /\b(zip|postal|postcode)\b/i],
    ['dobMonth', /\b(birth|dob)[ _-]+(month|mm)\b|\b(month|mm)[ _-]+(birth|dob)\b|^month$/i],
    ['dobDay', /\b(birth|dob)[ _-]+(day|dd)\b|\b(day|dd)[ _-]+(birth|dob)\b|^day$/i],
    ['dobYear', /\b(birth|dob)[ _-]+(year|yyyy)\b|\b(year|yyyy)[ _-]+(birth|dob)\b|^year$/i],
    ['dob', /\b(dob|date of birth|birth ?date|birthday)\b/i],
    ['igHandle', /\b(instagram|ig[ _-]?(handle|user|name))\b/i],
  ];

  const RULES_CHECKBOX_RE = /\b(official rules|terms|conditions|privacy|agree|accept|acknowledge|eligible|eligibility|18\+|21\+|years of age|read and accept)\b/i;
  const MARKETING_CHECKBOX_RE = /\b(newsletter|marketing|promotional|special offers|receive emails|receive updates|partners?|sponsors? offers|sms|text messages|opt[- ]?in to|subscribe|mailing list)\b/i;

  function resolveAutocomplete(el) {
    const raw = String(el.getAttribute?.('autocomplete') || '').trim().toLowerCase();
    if (!raw) return null;
    const token = raw.split(/\s+/).pop();
    return AUTOCOMPLETE_MAP[token] || null;
  }

  function setNativeValue(el, value) {
    const proto = el.tagName === 'SELECT'
      ? (typeof HTMLSelectElement !== 'undefined' ? HTMLSelectElement.prototype : null)
      : el.tagName === 'TEXTAREA'
        ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
        : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
    const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    if (typeof Event !== 'undefined' && el.dispatchEvent) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    }
  }

  function setSelectValue(selectEl, rawVal, fieldKey) {
    const target = String(rawVal || '').trim().toLowerCase();
    if (!target || !selectEl.options) return false;
    const alt = fieldKey === 'state' ? (STATE_NAMES[target.toUpperCase()] || '').toLowerCase() : '';
    const numVal = String(Number(target));

    for (const opt of Array.from(selectEl.options)) {
      const v = String(opt.value || '').trim().toLowerCase();
      const t = String(opt.textContent || opt.text || '').trim().toLowerCase();
      if (v === target || t === target || (alt && (v === alt || t === alt))
          || ((fieldKey === 'dobMonth' || fieldKey === 'dobDay') && (v === numVal || t === numVal))) {
        setNativeValue(selectEl, opt.value);
        return true;
      }
    }
    return false;
  }

  function getFieldLabel(doc, el) {
    const parts = [
      el.getAttribute?.('aria-label'),
      el.getAttribute?.('name'),
      el.getAttribute?.('id'),
      el.getAttribute?.('placeholder'),
    ];
    if (el.id && doc.querySelector) {
      try {
        const lbl = doc.querySelector(`label[for="${el.id.replace(/"/g, '\\"')}"]`);
        if (lbl) parts.push(lbl.textContent);
      } catch {}
    }
    const parentLabel = el.closest?.('label');
    if (parentLabel) {
      parts.push(parentLabel.textContent);
    } else if (el.parentElement?.textContent && el.parentElement.textContent.length <= 400) {
      parts.push(el.parentElement.textContent);
    }
    return parts.filter(Boolean).join(' ').trim();
  }

  function buildProfileValues(profile) {
    const fullName = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim();
    const mm = (profile.dobMonth || '').padStart(2, '0');
    const dd = (profile.dobDay || '').padStart(2, '0');
    const yyyy = profile.dobYear || '';
    const hasDob = Boolean(profile.dobMonth && profile.dobDay && profile.dobYear);
    return {
      firstName: profile.firstName || '',
      lastName: profile.lastName || '',
      fullName,
      email: profile.email || '',
      confirmEmail: profile.email || '',
      phone: profile.phone || '',
      address1: profile.address1 || '',
      address2: profile.address2 || '',
      city: profile.city || '',
      state: (profile.state || '').toUpperCase(),
      zip: profile.zip || '',
      dobMonth: profile.dobMonth ? mm : '',
      dobDay: profile.dobDay ? dd : '',
      dobYear: yyyy,
      dob: hasDob ? `${mm}/${dd}/${yyyy}` : '',
      dobIso: hasDob ? `${yyyy}-${mm}-${dd}` : '',
      igHandle: profile.igHandle || '',
    };
  }

  const HONEYPOT_RE = /(?:^|[_-])(hp|honeypot|bot[_-]?trap|trap)(?:$|[_-])/i;

  function isDomVisible(el) {
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    if (typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    }
    if (typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) return false;
    }
    return true;
  }

  function isVisible(el) {
    if (el.disabled || el.readOnly) return false;
    const type = (el.getAttribute?.('type') || el.type || '').toLowerCase();
    if (['hidden', 'submit', 'button', 'reset', 'image', 'file', 'password'].includes(type)) return false;
    const idName = `${el.getAttribute?.('name') || ''} ${el.id || ''}`.trim();
    if (HONEYPOT_RE.test(idName)) return false;
    return isDomVisible(el);
  }

  function fillControl(el, fieldKey, values) {
    const type = (el.getAttribute?.('type') || el.type || '').toLowerCase();
    let val = values[fieldKey];
    if (fieldKey === 'dob' && type === 'date') val = values.dobIso;
    if (!val) return false;
    if (el.tagName === 'SELECT') return setSelectValue(el, val, fieldKey);
    if (el.value && String(el.value).trim().length > 0) return false;
    setNativeValue(el, val);
    return true;
  }

  function fillDocument(doc, { profile = {}, platform = 'generic', recipe = null } = {}) {
    const values = buildProfileValues(profile);
    const filled = [];
    const touched = new Set();

    // Layers 1 & 2: explicit host recipe overrides platform adapter selectors.
    const selectorMap = { ...(PLATFORM_ADAPTERS[platform] || {}), ...(recipe?.fields || {}) };
    for (const [fieldKey, selector] of Object.entries(selectorMap)) {
      if (!selector || !doc.querySelector) continue;
      let el = null;
      try { el = doc.querySelector(selector); } catch {}
      if (el && isVisible(el) && !touched.has(el) && fillControl(el, fieldKey, values)) {
        touched.add(el);
        filled.push(fieldKey);
      }
    }

    // Layer 3: deterministic DOM heuristics for remaining inputs & selects.
    const controls = Array.from(doc.querySelectorAll?.('input, select, textarea') || []);
    for (const el of controls) {
      if (touched.has(el) || !isVisible(el)) continue;
      const type = (el.getAttribute?.('type') || el.type || '').toLowerCase();

      if (type === 'checkbox') {
        const label = getFieldLabel(doc, el);
        const reqAttr = el.getAttribute?.('required');
        const isRequired = Boolean(
          el.required
          || (reqAttr !== null && reqAttr !== undefined)
          || el.getAttribute?.('aria-required') === 'true'
          || /\(\s*required\s*\)|\*\s*$/i.test(label)
        );
        const isRules = RULES_CHECKBOX_RE.test(label);
        const isMarketing = MARKETING_CHECKBOX_RE.test(label);
        const isOptional = /\boptional\b/i.test(label);
        if (!el.checked && isRules && !isOptional && (!isMarketing || isRequired)) {
          el.checked = true;
          if (typeof Event !== 'undefined' && el.dispatchEvent) {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          filled.push('rulesCheckbox');
          touched.add(el);
        }
        continue;
      }

      if (type === 'radio') continue;

      const label = getFieldLabel(doc, el);
      const rawName = String(el.getAttribute?.('name') || '').trim().toLowerCase();
      const rawId = String(el.id || '').trim().toLowerCase();
      let matchedKey = resolveAutocomplete(el);
      if (!matchedKey) {
        if (type === 'date') {
          // Only fill type="date" when label explicitly indicates birth date.
          if (/\b(dob|date of birth|birth ?date|birthday)\b/i.test(label)) matchedKey = 'dob';
        } else {
          matchedKey = type === 'email' ? 'email' : type === 'tel' ? 'phone' : null;
          for (const [key, re] of FIELD_RULES) {
            if (re.test(label)) {
              matchedKey = key;
              break;
            }
          }
          if (!matchedKey && (rawName === 'name' || rawId === 'name')) matchedKey = 'fullName';
        }
      }
      if (matchedKey && fillControl(el, matchedKey, values)) {
        touched.add(el);
        filled.push(matchedKey);
      }
    }

    // Find the primary form containing filled controls so we never outline unrelated nav buttons.
    const formCounts = new Map();
    for (const el of touched) {
      const f = el.form || el.closest?.('form') || null;
      if (f) formCounts.set(f, (formCounts.get(f) || 0) + 1);
    }
    const targetForm = [...formCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    const buttonScope = targetForm || (filled.length > 0 ? doc : null);

    // Locate the real visible Submit button inside the filled form (NEVER click it automatically).
    const submitBtn = buttonScope
      ? Array.from(buttonScope.querySelectorAll?.('button, input[type="submit"], input[type="button"]') || [])
        .find(b => {
          if (b.disabled || !isDomVisible(b)) return false;
          const explicitType = (b.getAttribute?.('type') || '').toLowerCase();
          const txt = (b.textContent || b.value || '').trim();
          const isExplicitSubmit = explicitType === 'submit' || (b.tagName === 'BUTTON' && !explicitType && targetForm !== null);
          const isSubmitText = /^(enter( now| to win)?|submit( entry)?)$/i.test(txt);
          return (targetForm && isExplicitSubmit) || isSubmitText;
        }) || null
      : null;

    return { filled, count: filled.length, submitBtn, targetForm };
  }

  function notifyHost(msg) {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage(msg);
      return;
    }
    if (typeof window !== 'undefined' && window.webkit?.messageHandlers?.sweepdeck?.postMessage) {
      window.webkit.messageHandlers.sweepdeck.postMessage(msg);
    }
  }

  const AD_HIDE_CSS = [
    'ins.adsbygoogle',
    '[id^="google_ads_iframe"]',
    '[id^="div-gpt-ad"]',
    '[data-ad-slot]',
    '[data-google-query-id]',
    'iframe[src*="doubleclick.net"]',
    'iframe[src*="googlesyndication.com"]',
    'iframe[src*="amazon-adsystem.com"]',
    'iframe[src*="adnxs.com"]',
    'iframe[src*="rubiconproject.com"]',
    'iframe[src*="pubmatic.com"]',
    'iframe[src*="taboola.com"]',
    'iframe[src*="outbrain.com"]',
    '.OUTBRAIN',
    '[id^="taboola-"]',
    '[class*="taboola"]',
    '[class*="adthrive"]',
    '[class*="raptive-"]',
    '[class*="mv-ad-"]',
    '[id^="mediavine-"]',
    '[id^="ezoic-pub-ad"]',
    '.ezoic-ad',
    '.ez-video-wrap',
    '[class*="sticky-ad"]',
    '[id*="sticky-ad"]',
    '[class*="ad-sticky"]',
    '[id^="adhesion"]',
  ].join(',');

  function injectAdBlockerCss(doc) {
    if (!doc?.head && !doc?.documentElement) return;
    if (doc.getElementById?.('sweepdeck-adblock-css')) return;
    const style = doc.createElement?.('style');
    if (!style) return;
    style.id = 'sweepdeck-adblock-css';
    style.textContent = `${AD_HIDE_CSS}{display:none!important;visibility:hidden!important;height:0!important;min-height:0!important;overflow:hidden!important;pointer-events:none!important;}`;
    (doc.head || doc.documentElement).appendChild?.(style);
  }

  const COOKIE_ACCEPT_SELECTORS = [
    '#onetrust-accept-btn-handler',
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
    '#CybotCookiebotDialogBodyButtonAccept',
    '#truste-consent-button',
    '#didomi-notice-agree-button',
    'button[data-testid="uc-accept-all-button"]',
    '.qc-cmp2-summary-buttons button[mode="primary"]',
    '.osano-cm-accept-all',
    '.cmplz-accept',
    '.cky-btn-accept',
    '.cm-btn-accept-all',
    'button[data-tid="banner-accept"]',
    '#cn-accept-cookie',
    '#shopify-pc__banner__btn-accept',
    '[data-cookiebanner="accept_button"]',
    'button[aria-label="Accept all cookies" i]',
    'button[aria-label="Accept cookies" i]',
  ];

  const COOKIE_CONTAINER_RE = /cookie|consent|gdpr|ccpa|onetrust|cookiebot|didomi|osano|privacy[-_ ]?(banner|modal|dialog|notice)/i;
  const COOKIE_ACCEPT_TEXT_RE = /^(accept( all)?( cookies)?|allow all( cookies)?|i accept|agree( & close| and close)?|got it|ok(ay)?)$/i;

  function autoAcceptCookies(doc) {
    if (!doc || doc.__sweepdeckCookieAccepted) return false;
    for (const sel of COOKIE_ACCEPT_SELECTORS) {
      let btn = null;
      try { btn = doc.querySelector?.(sel); } catch {}
      if (btn && !btn.disabled && isDomVisible(btn) && !btn.closest?.('form')) {
        doc.__sweepdeckCookieAccepted = true;
        btn.click?.();
        return true;
      }
    }
    const candidates = Array.from(doc.querySelectorAll?.('button, a[role="button"], input[type="button"]') || []);
    for (const btn of candidates) {
      if (btn.disabled || !isDomVisible(btn) || btn.closest?.('form')) continue;
      const txt = (btn.textContent || btn.value || '').trim();
      if (!txt || txt.length > 32 || !COOKIE_ACCEPT_TEXT_RE.test(txt)) continue;
      let cur = btn.parentElement;
      let inBanner = false;
      for (let i = 0; i < 6 && cur; i++, cur = cur.parentElement) {
        const meta = `${cur.id || ''} ${cur.className || ''} ${cur.getAttribute?.('aria-label') || ''}`;
        if (COOKIE_CONTAINER_RE.test(meta)) { inBanner = true; break; }
      }
      if (inBanner) {
        doc.__sweepdeckCookieAccepted = true;
        btn.click?.();
        return true;
      }
    }
    return false;
  }

  function slimInstagramPage(doc) {
    if (!doc) return;
    if ((doc.head || doc.documentElement) && !doc.getElementById?.('sweepdeck-ig-slim-css')) {
      const style = doc.createElement?.('style');
      if (style) {
        style.id = 'sweepdeck-ig-slim-css';
        style.textContent = [
          'a[href*="applink.instagram.com"],a[href*="itunes.apple.com"],a[href*="apps.apple.com"]{display:none!important;}',
          '*,*::before,*::after{scroll-behavior:auto!important;}',
        ].join('');
        (doc.head || doc.documentElement).appendChild?.(style);
      }
    }
    for (const v of Array.from(doc.querySelectorAll?.('video') || [])) {
      try {
        v.autoplay = false;
        v.pause?.();
      } catch {}
    }
  }

  function fillInstagramComment(doc, comment) {
    if (!doc || !comment) return 0;
    const box = doc.querySelector?.('textarea[aria-label*="comment" i], textarea[placeholder*="comment" i]');
    if (!box || !isVisible(box) || box.value) return 0;
    setNativeValue(box, comment);
    return 1;
  }

  function wireSubmit(doc, { sweep, submitBtn, targetForm }) {
    if (submitBtn) {
      if (submitBtn.style) {
        submitBtn.style.outline = '3px solid #22c55e';
        submitBtn.style.outlineOffset = '3px';
      }
      submitBtn.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
    // Listen to real form submit (fires only after HTML5 validation passes), not arbitrary clicks.
    if (targetForm && !targetForm.dataset?.sweepdeckWired) {
      if (targetForm.dataset) targetForm.dataset.sweepdeckWired = '1';
      targetForm.addEventListener?.('submit', () => {
        notifyHost({ type: 'SWEEPDECK_SUBMITTED', sweep });
      });
    }
  }

  const DEFAULT_WIDGET_HOSTS = [
    'viralsweep.com', 'gleam.io', 'woobox.com', 'shortstack.com', 'secondstreetapp.com',
    'promosimple.com', 'wyng.com', 'rafflecopter.com', 'airbaton.net', 'dja.com',
    'eprize.com', 'mardenkane.com', 'fooji.com', 'typeform.com', 'jotform.com',
  ];

  function runFill(payload) {
    if (!payload || typeof document === 'undefined') return { ok: true, count: 0, filled: [] };
    const host = location.hostname.toLowerCase().replace(/^www\./, '');
    const allowed = payload.allowedHost || '';
    const widgets = Array.isArray(payload.widgetHosts) && payload.widgetHosts.length
      ? payload.widgetHosts
      : DEFAULT_WIDGET_HOSTS;
    const frameAllowed = !allowed || host === allowed || host.endsWith(`.${allowed}`)
      || widgets.some(w => host === w || host.endsWith(`.${w}`));
    if (!frameAllowed) return { ok: true, count: 0, filled: [] };
    injectAdBlockerCss(document);
    if (!autoAcceptCookies(document) && typeof setTimeout === 'function') {
      setTimeout(() => autoAcceptCookies(document), 900);
    }
    if (payload.sweep?.platform === 'instagram' || host === 'instagram.com' || host.endsWith('.instagram.com')) {
      slimInstagramPage(document);
      const list = Array.isArray(payload.profile?.igComments)
        ? payload.profile.igComments.map(c => String(c || '').trim()).filter(Boolean)
        : [];
      const fallback = String(payload.profile?.igComment || payload.profile?.commentTemplate || '').trim();
      const comments = list.length ? list : (fallback ? [fallback] : []);
      const sweepKey = String(payload.sweep?.id ?? '');
      if (document.__sweepdeckIgSweep !== sweepKey) {
        document.__sweepdeckIgSweep = sweepKey;
        document.__sweepdeckIgIdx = 0;
      }
      const tryFill = () => {
        if (!comments.length) return 0;
        const idx = (document.__sweepdeckIgIdx || 0) % comments.length;
        const filled = fillInstagramComment(document, comments[idx]);
        if (filled) document.__sweepdeckIgIdx = idx + 1;
        return filled;
      };
      const count = tryFill();
      if (!count && comments.length && typeof setTimeout === 'function') {
        setTimeout(tryFill, 900);
      }
      return { ok: true, count, filled: count ? ['igComment'] : [] };
    }
    const res = fillDocument(document, {
      profile: payload.profile || {},
      platform: payload.sweep?.platform || 'generic',
      recipe: payload.recipe || null,
    });
    wireSubmit(document, { sweep: payload.sweep, submitBtn: res.submitBtn, targetForm: res.targetForm });
    return { ok: true, count: res.count, filled: res.filled };
  }

  globalThis.__sweepdeckAutofill = { fillDocument, buildProfileValues, runFill, autoAcceptCookies, STATE_NAMES, DEFAULT_WIDGET_HOSTS };

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage && !globalThis.__sweepdeckListenerAdded) {
    globalThis.__sweepdeckListenerAdded = true;
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === 'SWEEPDECK_FILL' && msg.payload) {
        sendResponse(runFill(msg.payload));
      }
    });
  } else if (typeof window !== 'undefined' && window.webkit?.messageHandlers?.sweepdeck?.postMessage && !globalThis.__sweepdeckNativeReadySent) {
    // Inside iOS WKWebView (.defaultClient content world), notify Swift so only verified frames receive PII.
    globalThis.__sweepdeckNativeReadySent = true;
    window.webkit.messageHandlers.sweepdeck.postMessage({ type: 'SWEEPDECK_FRAME_READY' });
  }
})();
