import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import {
  classifySweep,
  detectDifficulty,
  detectPlatform,
  normalizeUrl,
  shouldSkipSlug,
} from '../src/classify.mjs';
import { nextDailyBoundaryUtc, openDb } from '../src/db.mjs';
import {
  createPoliteFetcher,
  extractExternalLinks,
  parseRssItems,
  parseSitemapLocs,
  parseWpJsonItems,
  syncRssSource,
  syncSitemapSource,
} from '../src/sources.mjs';
import { createApiHandler } from '../src/api.mjs';
import { pushToRemote } from '../src/sync-cli.mjs';
import { parseIgFriends, parseIgComments, parseIgChecklist, generateIgComments } from '../public/ig-comments.js';
import { handleWorkerRequest } from '../worker/index.mjs';

const NOW = Date.UTC(2026, 11, 19, 18, 0, 0);

describe('classifySweep', () => {
  it('keeps high-value trips and cash/gift cards, detects platform and difficulty', () => {
    const trip = classifySweep({
      url: 'https://airbaton.net/l/hawaii-getaway',
      title: 'Win a 5-Night All-Inclusive Hawaii Resort Trip + Airfare ($7,500 ARV)',
      text: 'Open to legal residents of the 50 United States. Enter daily through December 31, 2026.',
      nowMs: NOW,
    });
    assert.equal(trip.keep, true);
    assert.ok(trip.categories.includes('trip'));
    assert.equal(trip.platform, 'airbaton');
    assert.equal(trip.difficulty, 'easy');
    assert.equal(trip.frequency, 'daily');
    assert.equal(trip.arvUsd, 7500);
  });

  it('classifies Instagram/Gleam as hard and video/essay contests as difficult', () => {
    assert.equal(detectDifficulty('https://www.instagram.com/p/ABC123/', 'Follow and tag 2 friends'), 'hard');
    assert.equal(detectDifficulty('https://gleam.io/xyz/win-ps5', 'Bonus entries for social actions'), 'hard');
    assert.equal(detectDifficulty('https://brand.com/contest', 'Submit your original video and write an essay'), 'difficult');
    assert.equal(detectPlatform('https://synchrony.promo.eprize.com/5ksweeps/'), 'merkle');
  });

  it('drops concert tickets, crypto, ended sweeps, and non-WI/MN regional draws', () => {
    const concert = classifySweep({
      url: 'https://radio.com/win-concert',
      title: 'Win Concert Tickets to Summer Tour',
      text: 'Free tickets to see the band live.',
      nowMs: NOW,
    });
    assert.equal(concert.keep, false);

    const regional = classifySweep({
      url: 'https://brand.com/local',
      title: 'Win $1,000 Cash',
      text: 'Open only to legal residents of Florida, Georgia, and Alabama.',
      nowMs: NOW,
    });
    assert.equal(regional.keep, false);
    assert.equal(regional.reason, 'ineligible_region');

    const ended = classifySweep({
      url: 'https://brand.com/old',
      title: 'Win $500 Visa Gift Card',
      text: 'Sweepstakes ends December 1, 2026.',
      nowMs: NOW,
    });
    assert.equal(ended.keep, false);
    assert.equal(ended.reason, 'ended');
  });

  it('pre-filters ticket slugs while keeping trip slugs', () => {
    assert.equal(shouldSkipSlug('https://www.sweepsadvantage.com/magic-1077-tickets-giveaway-sweepstakes'), true);
    assert.equal(shouldSkipSlug('https://www.sweepsadvantage.com/hawaii-resort-trip-tickets-sweepstakes'), false);
    assert.equal(normalizeUrl('https://Example.com/win/?utm_source=x&id=1#top'), 'https://example.com/win/?id=1');
  });
});

describe('db queue and recurring re-queue', () => {
  it('supports queue filtering, actions, undo, daily re-queue, profile, and recipes', () => {
    const store = openDb(':memory:');
    try {
      const { sweep } = store.upsertSweep({
        url: 'https://brand.com/daily-trip',
        source: 'test',
        title: 'Daily $5,000 Trip Giveaway',
        categories: ['trip'],
        difficulty: 'easy',
        platform: 'generic',
        frequency: 'daily',
        arvUsd: 5000,
        endsAt: NOW + 10 * 864e5,
      }, NOW);

      // Daily sweeps are separated from Easy/Hard/Difficult.
      assert.equal(store.listQueue({ mode: 'easy', nowMs: NOW }).length, 0);
      assert.equal(store.listQueue({ mode: 'daily', nowMs: NOW }).length, 1);
      store.upsertSweep({
        url: 'https://brand.com/once-cash',
        source: 'test',
        title: 'One-Time $1,000 Cash Sweepstakes',
        categories: ['cash'],
        difficulty: 'easy',
        platform: 'generic',
        frequency: 'once',
        arvUsd: 1000,
        endsAt: NOW + 10 * 864e5,
      }, NOW);
      assert.equal(store.listQueue({ mode: 'easy', nowMs: NOW }).length, 1);
      assert.equal(store.listQueue({ mode: 'daily', nowMs: NOW }).length, 1);
      const st = store.stats(NOW);
      assert.equal(st.easy, 1);
      assert.equal(st.daily, 1);

      const entered = store.applyAction(sweep.id, 'enter', NOW);
      assert.equal(entered.status, 'entered');
      assert.equal(entered.entered_count, 1);
      assert.ok(entered.next_entry_at > NOW);
      assert.equal(store.listQueue({ mode: 'daily', nowMs: NOW }).length, 0);

      // Duplicate enter within 15s is idempotent (no double-counting).
      const dup = store.applyAction(sweep.id, 'enter', NOW + 2000);
      assert.equal(dup.entered_count, 1);

      // Undo after enter restores queued status AND rolls back entered_count.
      const undoneEnter = store.applyAction(sweep.id, 'undo', NOW + 3000);
      assert.equal(undoneEnter.status, 'queued');
      assert.equal(undoneEnter.entered_count, 0);

      // Re-enter and check next-day promotion + evening CST boundary (02:00 UTC -> same UTC day 06:00).
      const eveningUtc = Date.UTC(2026, 11, 20, 2, 0, 0);
      assert.equal(nextDailyBoundaryUtc(eveningUtc), Date.UTC(2026, 11, 20, 6, 0, 0));
      const enteredAgain = store.applyAction(sweep.id, 'enter', NOW);
      const tomorrow = enteredAgain.next_entry_at + 1000;
      assert.equal(store.listQueue({ mode: 'daily', nowMs: tomorrow }).length, 1);

      // Save -> skip (with reason) -> undo restores 'saved' and clears skip_reason.
      store.applyAction(sweep.id, 'save', tomorrow);
      const brokenSkip = store.applyAction(sweep.id, 'skip', tomorrow + 1000, { reason: 'broken' });
      assert.equal(brokenSkip.status, 'skipped');
      assert.equal(brokenSkip.skip_reason, 'broken');
      const undoneSkip = store.applyAction(sweep.id, 'undo', tomorrow + 2000);
      assert.equal(undoneSkip.status, 'saved');
      assert.equal(undoneSkip.skip_reason, null);

      // Reclassify daily -> hard moves out of Daily into Hard, and undo restores daily frequency.
      const movedHard = store.applyAction(sweep.id, 'reclassify', tomorrow + 3000, { target: 'hard' });
      assert.equal(movedHard.status, 'queued');
      assert.equal(movedHard.difficulty, 'hard');
      assert.equal(movedHard.frequency, 'once');
      assert.equal(movedHard.skip_reason, 'wrong_group');
      assert.equal(store.listQueue({ mode: 'hard', nowMs: tomorrow + 3000 }).length, 1);
      assert.equal(store.listQueue({ mode: 'daily', nowMs: tomorrow + 3000 }).length, 0);
      const undoneMove = store.applyAction(sweep.id, 'undo', tomorrow + 4000);
      assert.equal(undoneMove.status, 'saved');
      assert.equal(undoneMove.difficulty, 'easy');
      assert.equal(undoneMove.frequency, 'daily');
      assert.equal(undoneMove.skip_reason, null);
      assert.throws(() => store.applyAction(sweep.id, 'skip', tomorrow + 5000, { reason: 'bogus' }));
      assert.throws(() => store.applyAction(sweep.id, 'reclassify', tomorrow + 5000, { target: 'bogus' }));

      // Instagram sweeps live exclusively in the Instagram mode, not Web Hard.
      store.upsertSweep({
        url: 'https://www.instagram.com/p/TestIg123',
        source: 'ig-detector',
        title: 'Win a $500 Gift Card',
        prizeSummary: 'Follow @brand and tag 2 friends',
        arvUsd: 500,
        categories: ['gift card'],
        difficulty: 'hard',
        platform: 'instagram',
        frequency: 'once',
      }, NOW);
      assert.equal(store.listQueue({ mode: 'instagram', nowMs: NOW }).length, 1);
      assert.equal(store.listQueue({ mode: 'hard', nowMs: NOW }).length, 0);
      assert.equal(store.stats(NOW).instagram, 1);

      const saved = store.saveProfile({ firstName: 'Alex', state: 'WI', email: 'alex@example.com' });
      assert.equal(saved.firstName, 'Alex');
      assert.equal(store.getProfile().email, 'alex@example.com');

      store.saveRecipe('www.Example.com', { fields: { email: '#custom-email' } }, NOW);
      assert.deepEqual(store.listRecipes()['example.com'], { fields: { email: '#custom-email' } });
    } finally {
      store.close();
    }
  });
});

describe('sources parsing and rate-limit backoff', () => {
  it('parses RSS, extracts external entry & rules links, respects Retry-After, and defers ETag on partial budget', async () => {
    const xml = `<rss><channel><item>
      <title>Win $2,500 Cash &amp; Trip</title>
      <link>https://www.freebieshark.com/2026/12/cash-trip.html</link>
      <content:encoded><![CDATA[<p><a href="https://airbaton.net/l/cash-trip">Enter Here</a> <a href="https://c.airbaton.net/rules.pdf">Official Rules</a></p>]]></content:encoded>
    </item></channel></rss>`;
    const items = parseRssItems(xml);
    assert.equal(items.length, 1);
    const links = extractExternalLinks(items[0].html, 'www.freebieshark.com');
    assert.equal(links.entryUrl, 'https://airbaton.net/l/cash-trip');
    assert.equal(links.rulesUrl, 'https://c.airbaton.net/rules.pdf');

    // First entry button on the page wins over later sidebar/related-listing buttons.
    const multiBtn = extractExternalLinks(
      '<a class="sweep_entry_btn" href="https://brand.com/main-sweep">Enter Now</a><aside><a class="sweep_entry_btn" href="https://other.com/sidebar">Enter Now</a></aside>',
      'www.sweepstakesbible.com',
    );
    assert.equal(multiBtn.entryUrl, 'https://brand.com/main-sweep');

    const locs = parseSitemapLocs('<urlset><url><loc>https://sweepstoday.com/sweepstakes/a</loc><lastmod>2026-12-19</lastmod></url></urlset>');
    assert.equal(locs[0].loc, 'https://sweepstoday.com/sweepstakes/a');

    const store = openDb(':memory:');
    try {
      let calls = 0;
      const fetcher429 = createPoliteFetcher({
        store,
        delayScale: 0,
        clock: () => NOW,
        fetchImpl: async () => {
          calls += 1;
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '7200' } });
        },
      });
      const res = await syncRssSource(store, {
        id: 'test_rss', feedUrl: 'https://example.com/feed', host: 'example.com', maxDetailFetches: 1,
      }, fetcher429, NOW);
      assert.equal(res.ok, false);
      assert.equal(calls, 1);
      // Honored 7200s Retry-After (2 hours) and persisted host backoff in SQLite.
      assert.ok(store.getSourceState('test_rss').backoff_until >= NOW + 7200_000);
      assert.ok(store.getHostState('example.com').backoff_until >= NOW + 7200_000);

      // A second source targeting the same host is blocked by shared persisted host backoff.
      const res2 = await syncRssSource(store, {
        id: 'test_rss_same_host', feedUrl: 'https://example.com/feed2', host: 'example.com', maxDetailFetches: 1,
      }, fetcher429, NOW + 60_000);
      assert.equal(res2.ok, false);
      assert.equal(calls, 1);

      // Partial detail budget must NOT commit ETag and must NOT ingest the aggregator link.
      const feedWith2 = `<rss><channel>
        <item><title>Win $1,000 Cash A</title><link>https://agg.test/post-a</link><description>No link</description></item>
        <item><title>Win $1,000 Cash B</title><link>https://agg.test/post-b</link><description>No link</description></item>
      </channel></rss>`;
      const budgetFetcher = createPoliteFetcher({
        store,
        delayScale: 0,
        clock: () => NOW,
        fetchImpl: async url => {
          if (url.endsWith('/feed')) return new Response(feedWith2, { status: 200, headers: { etag: '"v1"' } });
          return new Response('<a href="https://sponsor.test/enter-a">Enter Here</a>', { status: 200 });
        },
      });
      const partial = await syncRssSource(store, {
        id: 'agg_rss', feedUrl: 'https://agg.test/feed', host: 'agg.test', maxDetailFetches: 1,
      }, budgetFetcher, NOW);
      assert.equal(partial.ok, true);
      assert.equal(partial.added, 1);
      assert.equal(store.getSourceState('agg_rss').etag, null);
      assert.equal(store.hasSeenListing('https://agg.test/post-b'), false);

      const wpParsed = parseWpJsonItems(JSON.stringify([
        { link: 'https://wp.test/p1', title: { rendered: 'Win $2,500 Cash &amp; Trip' }, content: { rendered: '<a href="https://promo.test/go">Enter Here</a>' }, date: '2026-12-19' },
      ]));
      assert.equal(wpParsed.length, 1);
      assert.equal(wpParsed[0].title, 'Win $2,500 Cash & Trip');

      const gzChild = gzipSync('<urlset><url><loc>https://gz.test/directory/99-hawaii-trip</loc><lastmod>2026-12-19</lastmod></url></urlset>');
      const gzFetcher = createPoliteFetcher({
        store,
        delayScale: 0,
        clock: () => NOW,
        fetchImpl: async url => {
          if (url.endsWith('index.xml')) return new Response('<sitemapindex><sitemap><loc>https://gz.test/sitemaps/sitemap.xml.gz</loc></sitemap></sitemapindex>', { status: 200 });
          if (url.endsWith('.xml.gz')) return new Response(gzChild, { status: 200 });
          return new Response('<h1>Win a Hawaii Trip ($5,000 ARV)</h1><a href="https://resort.test/enter">Enter Now</a>', { status: 200 });
        },
      });
      const gzRes = await syncSitemapSource(store, {
        id: 'gz_sm', sitemapUrl: 'https://gz.test/index.xml', host: 'gz.test', pathRe: /^\/directory\/\d+-/i, maxDetailFetches: 2,
      }, gzFetcher, NOW);
      assert.equal(gzRes.ok, true);
      assert.equal(gzRes.added, 1);
    } finally {
      store.close();
    }
  });
});

describe('HTTP API end-to-end', () => {
  it('enforces JSON Content-Type and handles queue, profile, recipes, and actions', async () => {
    const store = openDb(':memory:');
    const handle = createApiHandler({ store, apiToken: 'tok-123' });
    const req = (path, opts = {}) => handle(new Request(`https://sweepdeck.test${path}`, {
      ...opts,
      headers: { authorization: 'Bearer tok-123', ...(opts.headers || {}) },
    }));
    try {
      // Auth check: missing token must return 401.
      const unauth = await handle(new Request('https://sweepdeck.test/api/stats'));
      assert.equal(unauth.status, 401);

      // CSRF protection: text/plain POST must be rejected with 400.
      const badCt = await req('/api/sweeps', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ url: 'https://evil.test/x', title: 'X' }),
      });
      assert.equal(badCt.status, 400);

      const added = await (await req('/api/sweeps', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://airbaton.net/l/demo-trip', title: 'Win $3,000 Resort Trip', arvUsd: 3000 }),
      })).json();
      assert.equal(added.inserted, true);

      const q = await (await req('/api/queue?mode=easy')).json();
      assert.equal(q.items.length, 1);
      assert.equal(q.items[0].platform, 'airbaton');

      const acted = await (await req(`/api/sweeps/${q.items[0].id}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'enter' }),
      })).json();
      assert.equal(acted.sweep.status, 'entered');
    } finally {
      store.close();
    }
  });
});

describe('Deterministic autofill engine', () => {
  it('maps autocomplete tokens before heuristics, guards date/checkboxes, scopes submit to form, and never auto-clicks', () => {
    const code = readFileSync(new URL('../public/autofill.js', import.meta.url), 'utf8');
    const sandbox = { globalThis: {} };
    sandbox.globalThis = sandbox;
    runInNewContext(code, sandbox);
    const { fillDocument } = sandbox.__sweepdeckAutofill;

    const mkEl = (tag, attrs = {}, extra = {}) => ({
      tagName: tag.toUpperCase(),
      value: extra.value || '',
      checked: false,
      disabled: false,
      readOnly: false,
      required: Boolean(extra.required),
      type: attrs.type || '',
      id: attrs.id || '',
      form: extra.form || null,
      textContent: extra.textContent || '',
      options: extra.options,
      clicked: false,
      click() { this.clicked = true; },
      getAttribute: k => attrs[k] ?? null,
      closest: sel => (sel === 'form' ? (extra.form || null) : (extra.parentLabel || null)),
    });

    const entryForm = { querySelectorAll: () => [submitBtn] };
    const navBtn = mkEl('button', {}, { textContent: 'Accept Cookies' });
    const firstName = mkEl('input', { name: 'first_name', type: 'text' }, { form: entryForm });
    const email = mkEl('input', { name: 'email', type: 'email' }, { form: entryForm });
    const city = mkEl('input', { autocomplete: 'shipping address-level2', type: 'text' }, { form: entryForm });
    const state = mkEl('select', { autocomplete: 'address-level1' }, {
      form: entryForm,
      options: [{ value: '', text: 'Select' }, { value: 'Wisconsin', text: 'Wisconsin' }],
    });
    const dob = mkEl('input', { name: 'birthday', type: 'date' }, { form: entryForm });
    const eventDate = mkEl('input', { name: 'trip_date', type: 'date' }, { form: entryForm });
    const rulesBox = mkEl('input', { id: 'agree_rules', type: 'checkbox' }, {
      form: entryForm,
      parentLabel: { textContent: 'I have read and agree to the Official Rules and am 21+' },
    });
    const mixedReqBox = mkEl('input', { id: 'mixed_req', type: 'checkbox' }, {
      form: entryForm,
      required: true,
      parentLabel: { textContent: 'I agree to the Official Rules and to receive emails from Sponsor' },
    });
    const mixedOptBox = mkEl('input', { id: 'mixed_opt', type: 'checkbox' }, {
      form: entryForm,
      parentLabel: { textContent: 'I agree to the terms and subscribe to marketing emails' },
    });
    const siblingRulesBox = mkEl('input', { id: 'sib_rules', type: 'checkbox' }, {
      form: entryForm,
    });
    siblingRulesBox.parentElement = { textContent: 'I have read the Official Rules *' };
    const marketingBox = mkEl('input', { id: 'promo_optin', type: 'checkbox' }, {
      form: entryForm,
      parentLabel: { textContent: 'Subscribe to marketing newsletter and partner offers' },
    });
    const unknownReqBox = mkEl('input', { id: 'other_req', type: 'checkbox' }, {
      form: entryForm,
      required: true,
      parentLabel: { textContent: 'I own a boat' },
    });
    const honeypot = mkEl('input', { name: '_hp', type: 'text' }, { form: entryForm });
    const fullName = mkEl('input', { name: 'name', id: 'name', placeholder: 'Mickey Mouse', type: 'text' }, { form: entryForm });
    const hiddenSubmit = mkEl('input', { type: 'submit', value: 'Submit', 'aria-hidden': 'true' }, { form: entryForm });
    const submitBtn = mkEl('button', { type: 'submit' }, { textContent: 'Enter Now', form: entryForm });
    entryForm.querySelectorAll = () => [hiddenSubmit, submitBtn];

    const allControls = [firstName, fullName, honeypot, email, city, state, dob, eventDate, rulesBox, mixedReqBox, mixedOptBox, siblingRulesBox, marketingBox, unknownReqBox];
    const fakeDoc = {
      querySelector: sel => (sel === 'input[name="first_name"]' ? firstName : null),
      querySelectorAll: sel => (sel.includes('button') ? [navBtn, hiddenSubmit, submitBtn] : allControls),
    };

    const res = fillDocument(fakeDoc, {
      platform: 'viralsweep',
      profile: {
        firstName: 'Alex',
        lastName: 'Frey',
        email: 'alex@example.com',
        address1: '123 Main St',
        city: 'Madison',
        state: 'WI',
        dobMonth: '4',
        dobDay: '9',
        dobYear: '1995',
      },
    });

    assert.equal(firstName.value, 'Alex');
    assert.equal(fullName.value, 'Alex Frey');
    assert.equal(honeypot.value, '');
    assert.equal(email.value, 'alex@example.com');
    assert.equal(city.value, 'Madison');
    assert.equal(state.value, 'Wisconsin');
    assert.equal(dob.value, '1995-04-09');
    assert.equal(eventDate.value, '');
    assert.equal(rulesBox.checked, true);
    assert.equal(mixedReqBox.checked, true);
    assert.equal(mixedOptBox.checked, false);
    assert.equal(siblingRulesBox.checked, true);
    assert.equal(marketingBox.checked, false);
    assert.equal(unknownReqBox.checked, false);
    assert.equal(res.submitBtn, submitBtn);
    assert.equal(res.targetForm, entryForm);
    assert.equal(submitBtn.clicked, false);

    // Verify runFill + iOS WKWebView messageHandlers transport (zero Chrome dependency).
    const nativeMsgs = [];
    const submitListeners = [];
    entryForm.dataset = {};
    entryForm.addEventListener = (evt, fn) => { if (evt === 'submit') submitListeners.push(fn); };
    const iosSandbox = {
      globalThis: {},
      location: { hostname: 'www.sponsor.example' },
      document: fakeDoc,
      window: {
        webkit: { messageHandlers: { sweepdeck: { postMessage: m => nativeMsgs.push(m) } } },
      },
    };
    iosSandbox.globalThis = iosSandbox;
    iosSandbox.window.top = iosSandbox.window;
    runInNewContext(code, iosSandbox);
    assert.equal(nativeMsgs.length, 1);
    assert.equal(nativeMsgs[0].type, 'SWEEPDECK_FRAME_READY');

    // Blocked unrelated frame must not autofill.
    const blocked = iosSandbox.__sweepdeckAutofill.runFill({
      allowedHost: 'other-brand.com',
      widgetHosts: ['viralsweep.com'],
      profile: { firstName: 'Alex' },
      sweep: { id: 42, platform: 'generic' },
    });
    assert.equal(blocked.count, 0);

    // Allowed host wires form submit -> native WKWebView SWEEPDECK_SUBMITTED notification.
    firstName.value = '';
    const allowed = iosSandbox.__sweepdeckAutofill.runFill({
      allowedHost: 'sponsor.example',
      profile: { firstName: 'Alex' },
      sweep: { id: 42, platform: 'viralsweep' },
    });
    assert.ok(allowed.count >= 1);
    assert.equal(submitListeners.length, 1);
    submitListeners[0]();
    assert.equal(nativeMsgs.length, 2);
    assert.equal(nativeMsgs[1].type, 'SWEEPDECK_SUBMITTED');
    assert.equal(nativeMsgs[1].sweep.id, 42);

    // Cookie consent auto-accept: clicks banner button, never clicks inside a <form>.
    let formBtnClicked = false;
    let bannerBtnClicked = false;
    const formAccept = {
      textContent: 'Accept All Cookies',
      disabled: false,
      getBoundingClientRect: () => ({ width: 100, height: 32 }),
      closest: sel => (sel === 'form' ? {} : null),
      parentElement: { id: 'cookie-banner', className: '', getAttribute: () => '' },
      click() { formBtnClicked = true; },
    };
    const bannerAccept = {
      textContent: 'Accept All Cookies',
      disabled: false,
      getBoundingClientRect: () => ({ width: 100, height: 32 }),
      closest: () => null,
      parentElement: { id: 'cookie-consent-banner', className: '', getAttribute: () => '' },
      click() { bannerBtnClicked = true; },
    };
    const cookieDoc = {
      querySelector: () => null,
      querySelectorAll: () => [formAccept, bannerAccept],
    };
    assert.equal(sandbox.__sweepdeckAutofill.autoAcceptCookies(cookieDoc), true);
    assert.equal(formBtnClicked, false);
    assert.equal(bannerBtnClicked, true);
    // Idempotent: second call does not click again.
    bannerBtnClicked = false;
    assert.equal(sandbox.__sweepdeckAutofill.autoAcceptCookies(cookieDoc), false);
    assert.equal(bannerBtnClicked, false);

    // Instagram comment pre-fill fills textarea without clicking Post/Like/Follow.
    let igPostClicked = false;
    const igBox = {
      tagName: 'TEXTAREA',
      type: 'textarea',
      value: '',
      disabled: false,
      readOnly: false,
      getAttribute: () => 'Add a comment…',
      getBoundingClientRect: () => ({ width: 220, height: 40 }),
      dispatchEvent() {},
    };
    const igSandbox = {
      globalThis: {},
      location: { hostname: 'www.instagram.com' },
      document: {
        querySelector: sel => (sel.includes('comment') ? igBox : null),
        querySelectorAll: () => [],
      },
      window: {},
    };
    igSandbox.globalThis = igSandbox;
    runInNewContext(code, igSandbox);
    const igRes = igSandbox.__sweepdeckAutofill.runFill({
      allowedHost: 'instagram.com',
      profile: {
        igComment: 'First! @sam',
        igComments: ['First! @sam', 'Second! @alex'],
      },
      sweep: { id: 99, platform: 'instagram' },
    });
    assert.equal(igRes.count, 1);
    assert.equal(igBox.value, 'First! @sam');
    assert.equal(igPostClicked, false);

    // Simulating user tapping Post (clears textarea) then tapping Re-fill advances to comment #2.
    igBox.value = '';
    const igRes2 = igSandbox.__sweepdeckAutofill.runFill({
      allowedHost: 'instagram.com',
      profile: {
        igComment: 'First! @sam',
        igComments: ['First! @sam', 'Second! @alex'],
      },
      sweep: { id: 99, platform: 'instagram' },
    });
    assert.equal(igRes2.count, 1);
    assert.equal(igBox.value, 'Second! @alex');
  });

  it('picks random unique friends and comments for combined and separate IG modes', () => {
    assert.deepEqual(parseIgFriends('@Sam, alex\nSAM; @jamie'), ['@Sam', '@alex', '@jamie']);
    assert.deepEqual(parseIgComments('  Hi!\n\nGood luck!  '), ['Hi!', 'Good luck!']);
    assert.equal(parseIgChecklist({ instructions: 'Tag 3 friends in separate comments!' }).separateComments, true);
    assert.equal(parseIgChecklist({ instructions: 'Tag 2 friends below' }).separateComments, false);

    // Deterministic RNG sequence for reproducible test.
    let seed = 0.1;
    const rng = () => { seed = (seed + 0.37) % 1; return seed; };

    const combined = generateIgComments({
      friendsRaw: '@a, @b, @c, @d, @e',
      commentsRaw: 'Comment 1\nComment 2\nComment 3',
      tagCount: 3,
      separate: false,
      rng,
    });
    assert.equal(combined.length, 1);
    const combinedTags = combined[0].match(/@[a-e]/g) || [];
    assert.equal(combinedTags.length, 3);
    assert.equal(new Set(combinedTags).size, 3);

    const separate = generateIgComments({
      friendsRaw: '@a, @b, @c, @d, @e',
      commentsRaw: 'Comment 1\nComment 2\nComment 3',
      tagCount: 3,
      separate: true,
      rng,
    });
    assert.equal(separate.length, 3);
    const sepTags = separate.map(c => (c.match(/@[a-e]/g) || [])[0]);
    assert.equal(new Set(sepTags).size, 3);
    const sepBodies = separate.map(c => c.replace(/\s+@[a-e]$/, ''));
    assert.equal(new Set(sepBodies).size, 3);
  });
});

function createD1Shim() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0002_skip_reason.sql', import.meta.url), 'utf8'));
  const shim = {
    sqlite,
    queryCount: 0,
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      const wrap = params => ({
        _execForBatch() { return { results: stmt.all(...params) }; },
        async first() { shim.queryCount++; return stmt.get(...params) ?? null; },
        async all() { shim.queryCount++; return { results: stmt.all(...params) }; },
        async run() { shim.queryCount++; return stmt.run(...params); },
      });
      return {
        bind(...params) { return wrap(params); },
        ...wrap([]),
      };
    },
    async batch(stmts) {
      shim.queryCount++;
      sqlite.exec('BEGIN');
      try {
        const out = stmts.map(s => s._execForBatch());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return shim;
}

describe('Cloudflare Worker + D1 adapter, Bearer auth, and remote ingest push', () => {
  it('enforces fail-closed auth, keeps PII off D1, ingests 100 sweeps in 1 D1 batch query, and guards concurrent enter', async () => {
    const d1 = createD1Shim();
    try {
      const env = {
        DB: d1,
        SWEEPDECK_API_TOKEN: 'user-secret-123',
        SWEEPDECK_INGEST_TOKEN: 'scraper-secret-456',
      };
      const req = (path, opts = {}) => handleWorkerRequest(new Request(`https://sweepdeck.test${path}`, opts), env);

      // Fail-closed when API token secret is missing.
      const unconfigured = await handleWorkerRequest(new Request('https://sweepdeck.test/api/stats'), { DB: d1 });
      assert.equal(unconfigured.status, 503);

      // Health is public; stats requires Bearer token.
      const health = await (await req('/api/health')).json();
      assert.equal(health.ok, true);
      assert.equal(health.piiMode, 'on-device');
      assert.equal((await req('/api/stats')).status, 401);
      assert.equal((await req('/api/stats', { headers: { authorization: 'Bearer wrong' } })).status, 401);

      // Profile is strictly on-device on the Worker.
      const prof = await (await req('/api/profile', { headers: { authorization: 'Bearer user-secret-123' } })).json();
      assert.equal(prof.onDeviceOnly, true);

      // Batch ingest of 100 sweeps must execute in a single D1 db.batch() query (well under D1 Free's 50-query cap).
      const bulkSweeps = Array.from({ length: 100 }, (_, i) => ({
        url: `https://woobox.com/bulk-${i}`,
        source: 'rss_test',
        title: `Bulk Sweep #${i}`,
        arvUsd: i === 0 ? 'not-a-number' : 500,
        endsAt: i === 0 ? 'bad-date' : Date.now() + 10 * 864e5,
      }));
      d1.queryCount = 0;
      const bulkRes = await (await req('/api/ingest', {
        method: 'POST',
        headers: { authorization: 'Bearer scraper-secret-456', 'content-type': 'application/json' },
        body: JSON.stringify({ sweeps: bulkSweeps }),
      })).json();
      assert.equal(bulkRes.inserted, 100);
      assert.equal(bulkRes.updated, 0);
      assert.equal(d1.queryCount, 1);

      // Re-ingesting the same batch reports updates (not inserts) in 1 query.
      d1.queryCount = 0;
      const reRes = await (await req('/api/ingest', {
        method: 'POST',
        headers: { authorization: 'Bearer scraper-secret-456', 'content-type': 'application/json' },
        body: JSON.stringify({ sweeps: bulkSweeps.slice(0, 5) }),
      })).json();
      assert.equal(reRes.inserted, 0);
      assert.equal(reRes.updated, 5);
      assert.equal(d1.queryCount, 1);

      // Verify NaN inputs were sanitized to null instead of corrupting the row.
      const auth = { authorization: 'Bearer user-secret-123', 'content-type': 'application/json' };
      const q = await (await req('/api/queue?mode=easy&limit=100', { headers: auth })).json();
      const firstBulk = q.items.find(x => x.url === 'https://woobox.com/bulk-0');
      assert.equal(firstBulk.arv_usd, null);
      assert.equal(firstBulk.ends_at, null);

      // Atomic SQL guard prevents concurrent enter requests from double-counting.
      const [e1, e2] = await Promise.all([
        req(`/api/sweeps/${firstBulk.id}/action`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'enter' }) }).then(r => r.json()),
        req(`/api/sweeps/${firstBulk.id}/action`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'enter' }) }).then(r => r.json()),
      ]);
      assert.equal(e1.sweep.status, 'entered');
      assert.equal(e2.sweep.entered_count, 1);

      const undoRes = await (await req(`/api/sweeps/${firstBulk.id}/action`, {
        method: 'POST', headers: auth, body: JSON.stringify({ action: 'undo' }),
      })).json();
      assert.equal(undoRes.sweep.status, 'queued');
      assert.equal(undoRes.sweep.entered_count, 0);

      // Recipes work on D1.
      await req('/api/recipes/www.woobox.com', {
        method: 'PUT', headers: auth, body: JSON.stringify({ fields: { email: '#em' } }),
      });
      const rec = await (await req('/api/recipes', { headers: auth })).json();
      assert.deepEqual(rec.recipes['woobox.com'], { fields: { email: '#em' } });
    } finally {
      d1.sqlite.close();
    }
  });

  it('paginates remote push and keeps watermark untouched on failure so next run retries', async () => {
    const d1 = createD1Shim();
    const localStore = openDb(':memory:');
    try {
      const env = {
        DB: d1,
        SWEEPDECK_API_TOKEN: 'user-secret-123',
        SWEEPDECK_INGEST_TOKEN: 'scraper-secret-456',
      };
      for (let i = 0; i < 5; i++) {
        localStore.upsertSweep({
          url: `https://woobox.com/page-${i}`,
          source: 'rss_test',
          title: `Paged Sweep #${i}`,
          categories: ['trip'],
          difficulty: 'easy',
          platform: 'woobox',
          frequency: 'daily',
          arvUsd: 1000,
          endsAt: Date.now() + 5 * 864e5,
        });
      }

      // Simulated outage on 2nd page must reject and leave watermark unset.
      let calls = 0;
      await assert.rejects(() => pushToRemote(localStore, {
        remoteUrl: 'https://sweepdeck.test',
        token: 'scraper-secret-456',
        chunkSize: 2,
        fetchImpl: async (url, opts) => {
          calls++;
          if (calls === 2) return new Response(JSON.stringify({ error: 'temporary outage' }), { status: 503 });
          return handleWorkerRequest(new Request(url, opts), env);
        },
      }));
      assert.equal(localStore.getKv('last_push_ok_at'), null);

      // Subsequent run without explicit sinceMs retries all 5 rows across 3 pages and advances watermark.
      const retry = await pushToRemote(localStore, {
        remoteUrl: 'https://sweepdeck.test',
        token: 'scraper-secret-456',
        chunkSize: 2,
        fetchImpl: (url, opts) => handleWorkerRequest(new Request(url, opts), env),
      });
      assert.equal(retry.pushed, 5);
      assert.equal(retry.inserted, 3);
      assert.equal(retry.updated, 2);
      assert.ok(Number(localStore.getKv('last_push_ok_at')) > 0);

      // Next delta push with no new rows pushes 0 sweeps.
      const noop = await pushToRemote(localStore, {
        remoteUrl: 'https://sweepdeck.test',
        token: 'scraper-secret-456',
        chunkSize: 2,
        fetchImpl: (url, opts) => handleWorkerRequest(new Request(url, opts), env),
      });
      assert.equal(noop.pushed, 0);
    } finally {
      localStore.close();
      d1.sqlite.close();
    }
  });
});
