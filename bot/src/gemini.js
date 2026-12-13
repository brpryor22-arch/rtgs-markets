const BASE_TRIGGER_WORDS = [
  'ace', 'hole in one', 'hole-in-one', 'hio', 'broke 80', 'break 80', 'shot 7',
  'club', 'threw', 'throw', 'helicopter', 'fairway', 'first tee', 'lost ball', 'reload',
  'dispute', 'vote', 'late', 'penalty', 'sandbag', 'rain', 'rained', 'reschedul',
  'cancel', 'wedding', 'baby', 'work thing', 'skip', 'format', 'won', 'winner',
  'first place', 'dead last', 'standings', 'results', 'final', 'payout', 'resolve',
  'closed', 'locked', 'chambers', 'two-ball', 'two ball', 'event 1', 'month 1', '100 messages'
];

/**
 * Fast local pre-filter so casual chatter does not burn Gemini calls.
 * Returns true if the message mentions any base golf-event keyword or any
 * open market's title/outcome keywords.
 */
export function shouldCheckForEvent(content, openMarkets, isCommissioner = false) {
  const text = String(content || '').trim().toLowerCase();
  if (text.length < 8) return false;
  if (!openMarkets || openMarkets.length === 0) return false;

  if (BASE_TRIGGER_WORDS.some(w => text.includes(w))) return true;
  if (isCommissioner && /\b(official|update|announcement|scored|complete|finished|over|done)\b/.test(text)) {
    return true;
  }

  // Also check specific player/team outcome names from open markets when paired with result verbs
  const resultVerb = /\b(won|wins|win|took|beat|leads|leading|finished|last|ace|shot|broke|threw|lost|late|out|skipped)\b/;
  if (!resultVerb.test(text)) return false;

  for (const m of openMarkets) {
    for (const out of m.outcomes || []) {
      const o = String(out).toLowerCase();
      if (o === 'yes' || o === 'no' || o.length < 3) continue;
      if (text.includes(o)) return true;
      // Match individual last names or pair tokens (>= 4 chars)
      const parts = o.split(/[\s/]+/).filter(tok => tok.length >= 4);
      if (parts.some(tok => text.includes(tok))) return true;
    }
  }
  return false;
}

async function callGeminiJson({ apiKey, model, systemPrompt, userPrompt, schema, fetchImpl = fetch }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: schema
    }
  };
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`Gemini HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
  }
  const json = await res.json();
  const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) throw new Error('Gemini returned empty response.');
  return JSON.parse(rawText);
}

const EVENT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    matched: { type: 'BOOLEAN' },
    marketId: { type: 'STRING', nullable: true },
    confidence: { type: 'NUMBER' },
    suggestedOutcomeIdx: { type: 'INTEGER', nullable: true },
    reason: { type: 'STRING' }
  },
  required: ['matched', 'confidence', 'reason']
};

export async function detectMarketEvent({ apiKey, model, author, content, recentContext, openMarkets, fetchImpl = fetch }) {
  if (!openMarkets.length) return { matched: false, confidence: 0, reason: 'No open markets.' };

  const marketCatalog = openMarkets.map(m => ({
    id: m.id,
    title: m.title,
    rules: m.rules,
    outcomes: m.outcomes.map((name, idx) => ({ idx, name }))
  }));

  const systemPrompt =
    'You monitor a private golf league Discord server for RTGS Markets (a play-money prediction market). ' +
    'Your ONLY job is anti-past-posting protection: detect if a Discord message reports that an open market event ' +
    'actually just happened, ended, or was officially decided in real life so trading should be frozen immediately. ' +
    'Be conservative against obvious jokes, hypotheticals ("I bet someone throws a club next month"), or future trash talk. ' +
    'Return matched=true with confidence >= 0.80 ONLY when the message strongly indicates a real event or resolution just occurred. ' +
    'Never use em dashes in reason.';

  const userPrompt = JSON.stringify({
    triggerMessage: { author, content },
    recentChannelContext: recentContext.slice(-6),
    openMarkets: marketCatalog
  });

  const out = await callGeminiJson({
    apiKey,
    model,
    systemPrompt,
    userPrompt,
    schema: EVENT_SCHEMA,
    fetchImpl
  });

  const validMarket = out.marketId && openMarkets.find(m => m.id === out.marketId);
  if (!out.matched || !validMarket) {
    return { matched: false, confidence: Number(out.confidence) || 0, reason: out.reason || '' };
  }
  let idx = Number.isInteger(out.suggestedOutcomeIdx) ? out.suggestedOutcomeIdx : null;
  if (idx != null && (idx < 0 || idx >= validMarket.outcomes.length)) idx = null;

  return {
    matched: true,
    marketId: validMarket.id,
    confidence: Math.max(0, Math.min(1, Number(out.confidence) || 0)),
    suggestedOutcomeIdx: idx,
    reason: String(out.reason || '').trim()
  };
}

const SUGGESTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    proposals: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          cat: { type: 'STRING', enum: ['props', 'monthly', 'team', 'season'] },
          yesProb: { type: 'NUMBER' },
          rules: { type: 'STRING' },
          inspiration: { type: 'STRING' }
        },
        required: ['title', 'cat', 'yesProb', 'rules', 'inspiration']
      }
    }
  },
  required: ['proposals']
};

export async function harvestTrashTalk({ apiKey, model, messages, existingMarkets, leagueConfig, fetchImpl = fetch }) {
  if (!messages || messages.length < 3) return [];

  const existingTitles = Object.values(existingMarkets || {}).map(m => m.title);
  const systemPrompt =
    'You are the prop-bet writer for RTGS Markets, a play-money prediction market for a tight-knit golf group. ' +
    'Read the recent Discord banter and generate 2 to 3 funny, specific, clearly resolvable Yes/No prop markets inspired by actual trash talk, callouts, excuses, or rivalries in the chat. ' +
    'Rules: ' +
    '1. Never duplicate any existing market title. ' +
    '2. Every question must be a crisp Yes/No question with concrete resolution criteria (who decides, what counts). ' +
    '3. Set yesProb between 0.10 and 0.90 based on realistic golf-group odds. ' +
    '4. Casual golf-buddy tone. Plain text only. No markdown bold asterisks, no em dashes, no corporate jargon. ' +
    '5. If the chat has zero good material for new props, return an empty proposals array.';

  const userPrompt = JSON.stringify({
    seasonName: leagueConfig?.seasonName || 'RTGS Season',
    teams: leagueConfig?.teams || [],
    existingMarketTitles: existingTitles,
    recentDiscordMessages: messages.slice(-60)
  });

  const out = await callGeminiJson({
    apiKey,
    model,
    systemPrompt,
    userPrompt,
    schema: SUGGESTION_SCHEMA,
    fetchImpl
  });

  const existingLower = new Set(existingTitles.map(t => t.toLowerCase()));
  return (out.proposals || [])
    .filter(p => p && p.title && p.title.length >= 10 && !existingLower.has(p.title.toLowerCase()))
    .slice(0, 3)
    .map(p => ({
      title: String(p.title).trim(),
      cat: ['props', 'monthly', 'team', 'season'].includes(p.cat) ? p.cat : 'props',
      outcomes: ['Yes', 'No'],
      yesProb: Math.max(0.05, Math.min(0.95, Number(p.yesProb) || 0.5)),
      rules: String(p.rules || 'Commissioner decides.').trim(),
      inspiration: String(p.inspiration || '').trim().slice(0, 180)
    }));
}
