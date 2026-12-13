import { cents, money, money0, pct, prices } from './lmsr.js';

/**
 * Enforces Brian's Discord voice rules on every outgoing message:
 * - Plain text (no markdown bold asterisks ** or __)
 * - No em dashes or en dashes
 * - Trimmed and under Discord's 2000-char limit
 */
export function cleanDiscordText(text) {
  return String(text || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s*[\u2014\u2013]\s*/g, ' - ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 1950);
}

export function marketUrl(siteUrl, marketId) {
  return `${siteUrl}/#m-${marketId}`;
}

export function fmtLocalTime(ms, timeZone = 'America/Los_Angeles') {
  if (!ms) return '';
  return new Date(ms).toLocaleString('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

export function formatNewMarketAnnouncement(market, siteUrl, timeZone) {
  const p = prices(market.q, market.b);
  const isBin = market.outcomes.length === 2 && market.outcomes[0] === 'Yes' && market.outcomes[1] === 'No';
  const oddsLine = isBin
    ? `Opening line: Yes ${pct(p[0])} / No ${pct(p[1])}`
    : `Outcomes: ${market.outcomes.slice(0, 4).join(', ')}${market.outcomes.length > 4 ? ` (+${market.outcomes.length - 4} more)` : ''}`;
  const closeLine = market.closesAt ? `\nLocks: ${fmtLocalTime(market.closesAt, timeZone)}` : '';
  return cleanDiscordText(
    `New market live on RTGS Markets:\n${market.title}\n${oddsLine}${closeLine}\nPlay money only: ${marketUrl(siteUrl, market.id)}`
  );
}

export function formatCutoffWarning(market, minutesLeft, siteUrl) {
  const m = Math.max(1, Math.round(minutesLeft));
  return cleanDiscordText(
    `Heads up: "${market.title}" locks in about ${m} ${m === 1 ? 'minute' : 'minutes'}.\nGet your picks in before tee time: ${marketUrl(siteUrl, market.id)}`
  );
}

export function formatCutoffLocked(market, siteUrl) {
  return cleanDiscordText(
    `Bets are locked on "${market.title}".\nWatch the board: ${marketUrl(siteUrl, market.id)}`
  );
}

export function formatWhaleAlert(trade, siteUrl) {
  const verb = trade.side === 'sell' ? 'cashed out' : 'dropped';
  const action = trade.side === 'sell'
    ? `${trade.handle || 'Someone'} ${verb} ${money0(trade.amount)} selling ${trade.outcome} at ${cents(trade.price)}`
    : `${trade.handle || 'Someone'} ${verb} ${money0(trade.amount)} on ${trade.outcome} at ${cents(trade.price)}`;
  return cleanDiscordText(
    `Big bet alert: ${action}\nMarket: ${trade.title}\n${marketUrl(siteUrl, trade.marketId)}`
  );
}

export function formatResolutionAnnouncement(market, winnerIdx, siteUrl) {
  const winner = market.outcomes[winnerIdx] || 'Winner';
  return cleanDiscordText(
    `Market settled: "${market.title}"\nResult: ${winner} (winning shares paid $1.00 each)\nLeaderboard: ${siteUrl}/#leaderboard`
  );
}

export function formatFreezeAlert({ market, authorName, content, messageUrl, reason, confidence, suggestedWinner }) {
  const confPct = Math.round(confidence * 100);
  const guessLine = suggestedWinner != null ? `\nSuggested outcome: ${market.outcomes[suggestedWinner]}` : '';
  return cleanDiscordText(
    `AUTO-FROZEN MARKET (${confPct}% confidence)\n` +
    `Market: ${market.title}\n` +
    `Reason: ${reason}${guessLine}\n\n` +
    `Triggered by ${authorName}:\n"${content.slice(0, 300)}"\n` +
    `Jump to message: ${messageUrl}\n\n` +
    `Trading is paused right now. Tap a button below to pay winners or reopen if this was a joke.`
  );
}

export function formatProposalAlert(proposal) {
  const isBin = proposal.outcomes.length === 2 && proposal.outcomes[0] === 'Yes' && proposal.outcomes[1] === 'No';
  const oddsLine = isBin
    ? `Opening line: Yes ${Math.round(proposal.yesProb * 100)}% / No ${Math.round((1 - proposal.yesProb) * 100)}%`
    : `Outcomes: ${proposal.outcomes.join(', ')}`;
  return cleanDiscordText(
    `TRASH-TALK MARKET IDEA\n` +
    `Question: ${proposal.title}\n` +
    `Category: ${proposal.cat}\n` +
    `${oddsLine}\n` +
    `Rules: ${proposal.rules}\n` +
    `Inspired by: "${proposal.inspiration}"`
  );
}

export function formatStatusReply({ markets, players, siteUrl, timeZone }) {
  const list = Object.values(markets);
  const now = Date.now();
  const open = list.filter(m => m.status === 'open' && !(m.closesAt && m.closesAt < now));
  const vol = list.reduce((s, m) => s + (m.volume || 0), 0);
  const nextClose = open
    .filter(m => m.closesAt && m.closesAt > now)
    .sort((a, b) => a.closesAt - b.closesAt)[0];
  const nextLine = nextClose
    ? `\nNext cutoff: "${nextClose.title}" at ${fmtLocalTime(nextClose.closesAt, timeZone)}`
    : '\nNo upcoming timed cutoffs set.';
  return cleanDiscordText(
    `RTGS Markets Status\n` +
    `Open markets: ${open.length} / ${list.length} total\n` +
    `Volume: ${money(vol)} across ${Object.keys(players).length} bettors` +
    `${nextLine}\n${siteUrl}`
  );
}
