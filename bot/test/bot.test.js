import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig, validateConfig } from '../src/config.js';
import { detectMarketEvent, harvestTrashTalk, shouldCheckForEvent } from '../src/gemini.js';
import { buildMarketDoc, prices, qFromProbs } from '../src/lmsr.js';
import {
  cleanDiscordText,
  formatCutoffLocked,
  formatCutoffWarning,
  formatFreezeAlert,
  formatNewMarketAnnouncement,
  formatProposalAlert,
  formatResolutionAnnouncement,
  formatStatusReply,
  formatWhaleAlert
} from '../src/voice.js';

const SAMPLE_MARKETS = [
  {
    id: 'm01',
    title: 'Which team wins the RTGS 2027 Season team title?',
    outcomes: ['Three Champs and a Baby', 'THE UNIT', 'Peak Performance'],
    rules: 'Most combined season points.',
    b: 400,
    q: qFromProbs([1 / 3, 1 / 3, 1 / 3], 400),
    status: 'open',
    volume: 300
  },
  {
    id: 'm07',
    title: 'Will anyone card a hole-in-one this season?',
    outcomes: ['Yes', 'No'],
    rules: 'Witness required during official event.',
    b: 250,
    q: qFromProbs([0.08, 0.92], 250),
    status: 'open',
    volume: 120
  },
  {
    id: 'qs0d1qzbi2ti',
    title: 'Who wins the Tacoma Two-Ball at Chambers Bay (Jan 30)?',
    outcomes: ['Fish / Justin Kaiser', 'Matt Edwards / Alex Ciszewski', 'Field (any other pair)'],
    rules: 'Official Tacoma Two-Ball winners.',
    b: 250,
    q: qFromProbs([0.4, 0.4, 0.2], 250),
    status: 'open',
    closesAt: Date.now() + 25 * 60 * 1000,
    volume: 990
  }
];

test('LMSR prices and buildMarketDoc match index.html math', () => {
  const doc = buildMarketDoc({
    title: 'Will Brian three-putt hole 1 at Chambers?',
    cat: 'props',
    outcomes: ['Yes', 'No'],
    probs: [0.35, 0.65],
    b: 250,
    rules: 'Official first hole score.'
  });
  assert.equal(doc.status, 'open');
  assert.equal(doc.outcomes.length, 2);
  const p = prices(doc.q, doc.b);
  assert.ok(Math.abs(p[0] - 0.35) < 1e-6);
  assert.ok(Math.abs(p[1] - 0.65) < 1e-6);
  assert.equal(doc.history.length, 1);
  assert.ok(Math.abs(doc.history[0].p[0] - 0.35) < 1e-6);
});

test('cleanDiscordText strips markdown bold and em dashes', () => {
  const dirty = '**Big Alert** — Fish just __crushed__ it – lets go';
  const clean = cleanDiscordText(dirty);
  assert.ok(!clean.includes('**'), 'must not contain bold asterisks');
  assert.ok(!clean.includes('__'), 'must not contain underline markdown');
  assert.ok(!clean.includes('\u2014'), 'must not contain em dash');
  assert.ok(!clean.includes('\u2013'), 'must not contain en dash');
  assert.equal(clean, 'Big Alert - Fish just crushed it - lets go');
});

test('all announcement formatters obey plain-text Discord rules', () => {
  const site = 'https://rtgs-markets.pages.dev';
  const outputs = [
    formatNewMarketAnnouncement(SAMPLE_MARKETS[1], site, 'America/Los_Angeles'),
    formatCutoffWarning(SAMPLE_MARKETS[2], 25, site),
    formatCutoffLocked(SAMPLE_MARKETS[2], site),
    formatWhaleAlert(
      { handle: 'BP', side: 'buy', amount: 250, outcome: 'THE UNIT', price: 0.35, title: SAMPLE_MARKETS[0].title, marketId: 'm01' },
      site
    ),
    formatResolutionAnnouncement(SAMPLE_MARKETS[1], 0, site),
    formatFreezeAlert({
      market: SAMPLE_MARKETS[1],
      authorName: 'Fish',
      content: 'BRO JUST HOLED OUT ON 9 FOR AN ACE!!',
      messageUrl: 'https://discord.com/channels/1/2/3',
      reason: 'Player reported a live hole-in-one during the event.',
      confidence: 0.93,
      suggestedWinner: 0
    }),
    formatProposalAlert({
      title: 'Will Fish lose 3 balls on the front 9 at Chambers?',
      cat: 'props',
      outcomes: ['Yes', 'No'],
      yesProb: 0.45,
      rules: 'Witnessed lost balls on holes 1-9.',
      inspiration: 'Fish said he brought two sleeves total.'
    }),
    formatStatusReply({
      markets: Object.fromEntries(SAMPLE_MARKETS.map(m => [m.id, m])),
      players: { p1: { cash: 1000 } },
      siteUrl: site,
      timeZone: 'America/Los_Angeles'
    })
  ];

  for (const text of outputs) {
    assert.ok(text.length > 10);
    assert.ok(!text.includes('**'), `Unexpected bold in: ${text}`);
    assert.ok(!text.includes('\u2014'), `Unexpected em dash in: ${text}`);
  }
});

test('shouldCheckForEvent filters noise and catches real golf events', () => {
  assert.equal(shouldCheckForEvent('lol', SAMPLE_MARKETS), false);
  assert.equal(shouldCheckForEvent('anyone grabbing beers after work friday?', SAMPLE_MARKETS), false);
  assert.equal(shouldCheckForEvent('Trey just carded a hole in one on 15!', SAMPLE_MARKETS), true);
  assert.equal(shouldCheckForEvent('Matt Edwards and Alex Ciszewski just won Chambers Bay!', SAMPLE_MARKETS), true);
  assert.equal(shouldCheckForEvent('Official scores are complete and posted', SAMPLE_MARKETS, true), true);
});

test('detectMarketEvent validates Gemini JSON response and bounds', async () => {
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              matched: true,
              marketId: 'm07',
              confidence: 0.92,
              suggestedOutcomeIdx: 0,
              reason: 'Fish reported an official ace on hole 15.'
            })
          }]
        }
      }]
    })
  });

  const res = await detectMarketEvent({
    apiKey: 'test-key',
    model: 'gemini-3.5-flash-lite',
    author: 'Fish',
    content: 'ACE ON 15! Witnessed by whole foursome!',
    recentContext: [],
    openMarkets: SAMPLE_MARKETS,
    fetchImpl: mockFetch
  });

  assert.equal(res.matched, true);
  assert.equal(res.marketId, 'm07');
  assert.equal(res.suggestedOutcomeIdx, 0);
  assert.equal(res.confidence, 0.92);
});

test('harvestTrashTalk deduplicates against existing markets and clamps probabilities', async () => {
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              proposals: [
                {
                  title: 'Will anyone card a hole-in-one this season?', // duplicate!
                  cat: 'season',
                  yesProb: 0.1,
                  rules: 'Duplicate should be filtered.',
                  inspiration: 'duplicate'
                },
                {
                  title: 'Will Justin Kaiser show up in shorts under 45 degrees at Chambers?',
                  cat: 'props',
                  yesProb: 0.99,
                  rules: 'Yes if Justin tees off on hole 1 wearing shorts.',
                  inspiration: 'Justin swore he never wears pants.'
                }
              ]
            })
          }]
        }
      }]
    })
  });

  const props = await harvestTrashTalk({
    apiKey: 'test-key',
    model: 'gemini-3.5-flash-lite',
    messages: [
      { author: 'Justin', content: 'I never wear pants even at 40 degrees' },
      { author: 'Brian', content: 'Chambers Bay wind will humble you' },
      { author: 'Fish', content: 'Putting $100 on shorts' }
    ],
    existingMarkets: Object.fromEntries(SAMPLE_MARKETS.map(m => [m.id, m])),
    leagueConfig: { seasonName: 'RTGS 2027 Season', teams: [] },
    fetchImpl: mockFetch
  });

  assert.equal(props.length, 1);
  assert.equal(props[0].title, 'Will Justin Kaiser show up in shorts under 45 degrees at Chambers?');
  assert.equal(props[0].yesProb, 0.95);
  assert.deepEqual(props[0].outcomes, ['Yes', 'No']);
});

test('validateConfig reports missing required variables clearly', () => {
  const empty = loadConfig({});
  assert.throws(() => validateConfig(empty), /DISCORD_BOT_TOKEN/);
});

test('state persistence saves and reloads cleanly via atomic write', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { loadPersistedState, savePersistedState } = await import('../src/state.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtgs-bot-state-'));
  const file = path.join(dir, 'state.json');
  assert.equal(loadPersistedState(file), null);
  savePersistedState(file, {
    pendingProposals: { p1: { proposal: { title: 'Test prop?' }, createdAt: 123 } },
    warnedCutoffs: ['m01:999'],
    lockedCutoffs: [],
    lastDigestDayKey: '2026-12-13'
  });
  const loaded = loadPersistedState(file);
  assert.equal(loaded.pendingProposals.p1.proposal.title, 'Test prop?');
  assert.deepEqual(loaded.warnedCutoffs, ['m01:999']);
  assert.equal(loaded.lastDigestDayKey, '2026-12-13');
  fs.rmSync(dir, { recursive: true, force: true });
});
