import { createClient } from '@supabase/supabase-js';

export class RtgsStore {
  constructor(cfg) {
    this.cfg = cfg;
    this.sb = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: true }
    });
    this.config = null;
    this.markets = {};
    this.players = {};
    this.channel = null;
    this._subHandlers = null;
    this._reconnectTimer = null;

    this.sb.auth.onAuthStateChange((event, session) => {
      if (session?.access_token) {
        try { this.sb.realtime.setAuth(session.access_token); } catch {}
      }
    });
  }

  async init() {
    await this.signIn();
    await this.refresh();
  }

  async signIn() {
    const { data, error } = await this.sb.auth.signInWithPassword({
      email: this.cfg.supabaseBotEmail,
      password: this.cfg.supabaseBotPassword
    });
    if (error) throw new Error(`Supabase bot sign-in failed: ${error.message}`);
    const uid = data?.user?.id;
    const { data: adminRow, error: adminErr } = await this.sb
      .from('rtgs_admins')
      .select('user_id')
      .eq('user_id', uid)
      .maybeSingle();
    if (adminErr || !adminRow) {
      throw new Error(
        `Bot account (${this.cfg.supabaseBotEmail}) is not listed in public.rtgs_admins. Add its user_id in Supabase SQL Editor first.`
      );
    }
    return uid;
  }

  async ensureAuth() {
    const { data } = await this.sb.auth.getSession();
    const sess = data?.session;
    const expiresMs = sess?.expires_at ? sess.expires_at * 1000 : 0;
    if (!sess || (expiresMs && expiresMs < Date.now() + 60_000)) {
      await this.signIn();
    }
  }

  async withAuthRetry(fn) {
    await this.ensureAuth();
    try {
      return await fn();
    } catch (err) {
      const msg = String(err?.message || '');
      if (/jwt|expired|permission denied|row-level security|not authenticated/i.test(msg)) {
        await this.signIn();
        return await fn();
      }
      throw err;
    }
  }

  async refresh() {
    const { data, error } = await this.sb
      .from('rtgs_docs')
      .select('col,id,data')
      .in('col', ['config', 'markets', 'players']);
    if (error) throw new Error(`Supabase load failed: ${error.message}`);
    const nextMarkets = {};
    const nextPlayers = {};
    let nextConfig = null;
    for (const r of data || []) {
      if (r.col === 'config' && r.id === 'league') nextConfig = r.data;
      else if (r.col === 'markets') nextMarkets[r.id] = r.data;
      else if (r.col === 'players') nextPlayers[r.id] = r.data;
    }
    this.config = nextConfig;
    this.markets = nextMarkets;
    this.players = nextPlayers;
  }

  async getMarketFresh(marketId) {
    const { data, error } = await this.sb
      .from('rtgs_docs')
      .select('data')
      .eq('col', 'markets')
      .eq('id', marketId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (data?.data) this.markets[marketId] = data.data;
    else delete this.markets[marketId];
    return data?.data || null;
  }

  getOpenMarkets(now = Date.now()) {
    return Object.values(this.markets).filter(
      m => m && m.status === 'open' && !(m.closesAt && m.closesAt < now)
    );
  }

  subscribe({ onTrade, onDocChange }) {
    this._subHandlers = { onTrade, onDocChange };
    this._connectRealtime();
  }

  _connectRealtime() {
    if (this.channel) {
      try { this.sb.removeChannel(this.channel); } catch {}
      this.channel = null;
    }
    const { onTrade, onDocChange } = this._subHandlers || {};
    this.channel = this.sb
      .channel(`rtgs-bot-docs-${Date.now()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'rtgs_docs' }, payload => {
        if (payload.eventType === 'DELETE') {
          const old = payload.old;
          if (old?.col === 'markets') delete this.markets[old.id];
          else if (old?.col === 'players') delete this.players[old.id];
          if (onDocChange) onDocChange(payload);
          return;
        }
        const row = payload.new;
        if (!row?.col) return;
        if (row.col === 'config' && row.id === 'league') this.config = row.data;
        else if (row.col === 'markets') this.markets[row.id] = row.data;
        else if (row.col === 'players') this.players[row.id] = row.data;
        else if (row.col === 'trades' && payload.eventType === 'INSERT' && onTrade) {
          onTrade(row.data);
        }
        if (onDocChange) onDocChange(payload);
      })
      .subscribe(status => {
        if (status === 'SUBSCRIBED') {
          console.log('[supabase] Realtime connected.');
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          console.warn(`[supabase] Realtime status ${status}; reconnecting in 10s...`);
          clearTimeout(this._reconnectTimer);
          this._reconnectTimer = setTimeout(() => {
            this.ensureAuth().catch(() => {}).finally(() => this._connectRealtime());
          }, 10_000);
        }
      });
  }

  async setMarketStatus(marketId, status, extraPatch = {}) {
    return this.withAuthRetry(async () => {
      const fresh = await this.getMarketFresh(marketId);
      if (!fresh) throw new Error('Market not found.');
      if (fresh.status === 'resolved') {
        throw new Error('Market is already resolved and cannot be reopened or closed.');
      }
      const patch = { status, ...extraPatch };
      const { error } = await this.sb.rpc('rtgs_merge', {
        p_col: 'markets',
        p_id: marketId,
        p_patch: patch
      });
      if (error) throw new Error(error.message);
      this.markets[marketId] = { ...fresh, ...patch };
      return this.markets[marketId];
    });
  }

  async resolveMarket(marketId, winnerIdx) {
    return this.withAuthRetry(async () => {
      const { data, error } = await this.sb.rpc('rtgs_resolve_market', {
        p_market_id: marketId,
        p_winner: winnerIdx
      });
      if (error) throw new Error(error.message);
      if (data?.market) this.markets[marketId] = data.market;
      return data;
    });
  }

  async createMarket(marketDoc) {
    return this.withAuthRetry(async () => {
      const { error } = await this.sb.from('rtgs_docs').upsert({
        col: 'markets',
        id: marketDoc.id,
        data: marketDoc,
        updated_at: new Date().toISOString()
      });
      if (error) throw new Error(error.message);
      this.markets[marketDoc.id] = marketDoc;
      return marketDoc;
    });
  }
}
