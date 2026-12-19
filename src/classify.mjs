// Pure deterministic sweepstakes classifier: prize categories (plus trips),
// eligibility, platform detection, difficulty tiering, and pre-fetch slug filtering.

const CATEGORIES = [
  ['trip', /\btrips?\b|\btravel\b|\bflights?\b|\bairfare\b|\bhotel\b|\bvacation\b|\bcruise\b|\bgetaway\b|\bresort\b|\ball[- ]inclusive\b|\bround[- ]trip\b/i],
  ['cash', /\$\s?\d[\d,]*k?\s*(?:in\s+)?cash\b|\bcash (?:prize|giveaway|sweepstakes)|\bwin\s+\$\s?\d[\d,]*k?\b|\b(?:paypal|venmo|zelle)\b|\$\s?\d[\d,]*k?\s+(?:grand\s+prize|giveaway|sweepstakes)/i],
  ['gift card', /(?:visa|mastercard|amex|american express|prepaid|amazon|target|walmart|costco|apple|best ?buy|nordstrom|home depot|lowes|lowe's)\b[\w\s]{0,18}gift ?card|\$\s?\d[\d,]+\s+(?:digital\s+|e-?)?gift ?card/i],
  ['electronics', /\biphone\b|\bipad\b|\bmacbook\b|\blaptop\b|\bgaming pc\b|\bairpods\b|\bapple watch\b|\b(?:smart|4k|oled|qled)\s?tv\b|\d{2}["”-]? ?inch tv\b|\bgopro\b|\bdrone\b|\bmeta quest\b|\bsamsung galaxy\b|\bpixel \d/i],
  ['video games', /\bps5\b|\bplaystation 5\b|\bxbox series\b|\bnintendo switch\b|\bswitch 2\b|\bsteam deck\b/i],
  ['home and kitchen', /\bdyson\b|\broomba\b|\brobot vacuum\b|\bmattress\b|\bkitchenaid\b|\bstand mixer\b|\bvitamix\b|\bmilwaukee\b|\bdewalt\b|\bgrill\b|\btraeger\b|\byeti\b|\bappliances?\b/i],
];

const BOILERPLATE = /no (cash|monetary)[^.]{0,40}|cash (equivalent|substitution|alternative|value|redemption)s?|in lieu of[^.]{0,30}/gi;
const HARD_BLOCK = /\bcrypto\b|\bbitcoin\b|\bnft\b|sweepstakes casino|\bcasino\b|\bconcert tickets?\b|\bmovie tickets?\b|\bshow tickets?\b/i;
const TICKET_ONLY = /\btickets?\b/i;
const FOOD_ONLY = /\bfood\b|\bdining\b|\brestaurant\b|\bcoffee\b|\bpizza\b|\bcandy\b|\bsnack\b|\bgrocer(?:y|ies)\b|\bcheese powder\b/i;

// Pre-fetch slug filter: skips radio concert tickets and obvious off-target listings
// before making a single HTTP request to the listing page.
const SLUG_BLOCK = /(?:^|[-_/])(concert|tickets|winning-weekend-tickets|tour-at-|crypto|bitcoin|casino|nft|album|vinyl|signed-cd|movie-pass|screening|free-sample|coupons?)(?:[-_/]|$)/i;

const PLATFORMS = [
  ['airbaton', /(?:^|\.)airbaton\.net$|(?:^|\.)ab4\.me$/i],
  ['dja', /(?:^|\.)dja\.com$/i],
  ['merkle', /(?:^|\.)eprize\.com$|(?:^|\.)helloworld\.com$|(?:^|\.)merkleinc\.com$/i],
  ['mardenkane', /(?:^|\.)mardenkane\.com$/i],
  ['gleam', /(?:^|\.)gleam\.io$|(?:^|\.)wn\.nr$/i],
  ['viralsweep', /(?:^|\.)viralsweep\.com$|(?:^|\.)swee\.ps$/i],
  ['woobox', /(?:^|\.)woobox\.com$/i],
  ['shortstack', /(?:^|\.)shortstack(?:app)?\.com$|(?:^|\.)a\.pgtb\.me$/i],
  ['promosimple', /(?:^|\.)promosimple\.com$/i],
  ['secondstreet', /(?:^|\.)secondstreetapp\.com$|(?:^|\.)secondstreet\.com$/i],
  ['fooji', /(?:^|\.)fooji\.com$/i],
  ['wyng', /(?:^|\.)wyng\.com$/i],
  ['rafflecopter', /(?:^|\.)rafflecopter\.com$/i],
  ['instagram', /(?:^|\.)instagram\.com$/i],
  ['tiktok', /(?:^|\.)tiktok\.com$/i],
  ['twitter', /(?:^|\.)(?:x|twitter)\.com$/i],
  ['facebook', /(?:^|\.)facebook\.com$/i],
];

const DIFFICULT_RE = /\b(write an? essay|essay contest|submit (?:a|your) (?:original )?(?:video|photo|essay|story|recipe)|create (?:a|your own) (?:short )?video|record (?:a|your) video|film (?:a|your) video|upload (?:a|your) (?:video|photo|receipt)|judged (?:contest|entries)|skill contest)\b/i;
const HARD_RE = /\b(instagram|follow @|tag \d|tag a friend|comment below|retweet|repost|share to your story|tiktok|gleam\.io|bonus entries|social media actions?)\b/i;

const HOME_STATES = ['wisconsin', 'minnesota'];
const HOME_CODES = ['WI', 'MN'];
const ALL_STATES = ['alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut', 'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan', 'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire', 'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota', 'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia', 'wisconsin', 'wyoming'];
const OTHER_STATE_RE = new RegExp(`\\b(${ALL_STATES.filter(s => !HOME_STATES.includes(s)).join('|')})\\b`, 'i');

export function normalizeUrl(raw) {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    for (const k of [...u.searchParams.keys()]) {
      if (/^(?:utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref$|source$)/i.test(k)) u.searchParams.delete(k);
    }
    u.hash = '';
    const href = u.toString();
    return href.endsWith('/') && u.pathname.length > 1 ? href.slice(0, -1) : href;
  } catch {
    return null;
  }
}

export function shouldSkipSlug(url) {
  try {
    const p = new URL(url).pathname.toLowerCase();
    if (/trip|vacation|getaway|cruise|flyaway/i.test(p)) return false;
    return SLUG_BLOCK.test(p);
  } catch {
    return true;
  }
}

export function detectPlatform(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    for (const [name, re] of PLATFORMS) {
      if (re.test(host)) return name;
    }
    return 'generic';
  } catch {
    return 'generic';
  }
}

export function extractArv(text) {
  const clean = String(text || '');
  const tagged = [...clean.matchAll(/(?:arv|approximate retail value|valued at|worth|prize value|grand prize|win)[^$\n]{0,45}\$\s?([\d,]+(?:\.\d{1,2})?)(k)?/gi)]
    .map(m => Number(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1))
    .filter(v => Number.isFinite(v) && v > 0 && v <= 5_000_000);
  if (tagged.length) return Math.round(Math.max(...tagged));
  const plain = [...clean.matchAll(/\$\s?([\d,]{3,9})(?:\.\d{2})?/g)]
    .map(m => Number(m[1].replace(/,/g, '')))
    .filter(v => Number.isFinite(v) && v >= 100 && v <= 5_000_000);
  return plain.length ? Math.round(Math.max(...plain)) : null;
}

export function extractFrequency(text) {
  const s = String(text || '');
  if (/\b(daily entr(?:y|ies)|once (?:per|a|each) day|1x\/day|enter daily|per (?:calendar )?day)\b/i.test(s)) return 'daily';
  if (/\b(weekly entr(?:y|ies)|once (?:per|a|each) week|1x\/week|enter weekly|per (?:calendar )?week)\b/i.test(s)) return 'weekly';
  return 'once';
}

export function extractEndDate(text, nowMs = Date.now()) {
  const s = String(text || '');
  const m = s.match(/(?:ends?|ending|closes?|deadline|expires?|through|thru|until)\s*(?:on\s+|at\s+[\d:]+\s*[ap]\.?m\.?\s*(?:[a-z]{2,4}\s+)?(?:on\s+)?)?(?:(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?|(\d{1,2})\/(\d{1,2})\/(\d{2,4}))/i);
  if (!m) return null;
  const now = new Date(nowMs);
  let y, mo, d;
  if (m[1]) {
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    mo = months.indexOf(m[1].slice(0, 3).toLowerCase());
    d = Number(m[2]);
    y = m[3] ? Number(m[3]) : now.getUTCFullYear();
    if (!m[3] && Date.UTC(y, mo, d) < nowMs - 7 * 864e5) y += 1;
  } else {
    mo = Number(m[4]) - 1;
    d = Number(m[5]);
    const rawY = Number(m[6]);
    y = rawY < 100 ? 2000 + rawY : rawY;
  }
  if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  return Date.UTC(y, mo, d, 23, 59, 59);
}

export function detectCategories(text) {
  const cleaned = String(text || '').replace(BOILERPLATE, ' ');
  return CATEGORIES.filter(([, re]) => re.test(cleaned)).map(([name]) => name);
}

export function detectDifficulty(url, text) {
  const platform = detectPlatform(url);
  const s = String(text || '');
  if (DIFFICULT_RE.test(s)) return 'difficult';
  if (['instagram', 'tiktok', 'twitter', 'facebook', 'gleam'].includes(platform)) return 'hard';
  if (HARD_RE.test(s) && !['airbaton', 'dja', 'merkle', 'mardenkane', 'viralsweep', 'woobox', 'shortstack', 'promosimple', 'secondstreet', 'fooji'].includes(platform)) {
    return 'hard';
  }
  return 'easy';
}

export function isEligibleForUser(text) {
  const s = String(text || '');
  if (/\b(canada only|uk only|united kingdom only|australia only|residents of canada only|void in (?:wisconsin|minnesota|wi|mn))\b/i.test(s)) {
    return false;
  }
  const ex = s.match(/(?:excluding|void in|not open to residents of)[^.\n]{0,160}/i)?.[0] || '';
  if (HOME_STATES.some(h => new RegExp(`\\b${h}\\b`, 'i').test(ex)) || HOME_CODES.some(c => new RegExp(`\\b${c}\\b`).test(ex))) {
    return false;
  }
  const onlyMatch = s.match(/open only to(?: legal)? residents of ([^.\n]{3,160})/i)?.[1];
  if (onlyMatch && !/\b50\b|fifty|united states|u\.s\.|usa\b|all states/i.test(onlyMatch)) {
    const mentionsHome = HOME_STATES.some(h => new RegExp(`\\b${h}\\b`, 'i').test(onlyMatch))
      || HOME_CODES.some(c => new RegExp(`\\b${c}\\b`).test(onlyMatch));
    if (!mentionsHome && OTHER_STATE_RE.test(onlyMatch)) return false;
  }
  return true;
}

export function classifySweep({ url, title = '', text = '', endsAt = null, arvUsd = null, nowMs = Date.now() }) {
  const combined = `${title}\n${text}`;
  const categories = detectCategories(combined);
  const parsedEnd = endsAt ?? extractEndDate(combined, nowMs);
  const parsedArv = arvUsd ?? extractArv(combined);
  const base = {
    categories,
    platform: detectPlatform(url),
    difficulty: detectDifficulty(url, combined),
    frequency: extractFrequency(combined),
    endsAt: parsedEnd,
    arvUsd: parsedArv,
  };

  const hasTrip = categories.includes('trip');
  const rejections = [
    ['ended', parsedEnd && parsedEnd < nowMs - 6 * 3600e3],
    ['ineligible_region', !isEligibleForUser(combined)],
    ['blocked_topic', HARD_BLOCK.test(combined) && !hasTrip],
    ['tickets_only', TICKET_ONLY.test(title) && !hasTrip && !categories.includes('cash') && !categories.includes('gift card')],
    ['food_only', FOOD_ONLY.test(title) && categories.length === 0],
    ['under_min_arv', parsedArv !== null && parsedArv < 100 && categories.length === 0],
    ['low_signal', categories.length === 0 && (parsedArv === null || parsedArv < 100)],
  ];

  const rejected = rejections.find(([, hit]) => hit);
  if (rejected) return { keep: false, reason: rejected[0], ...base };
  return { keep: true, reason: 'ok', ...base, categories: categories.length ? categories : ['other'] };
}
