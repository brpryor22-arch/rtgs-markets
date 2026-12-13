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
    if (!data?.session) {
      await this.signIn();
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

  getOpenMarkets(now = Date.now()) {
    return Object.values(this.markets).filter(
      m => m && m.status === 'open' && !(m.closesAt && m.closesAt < now)
    );
  }

  subscribe({ onTrade, onDocChange }) {
    this.channel = this.sb
      .channel('rtgs-bot-docs')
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
      .subscribe();
  }

  async setMarketStatus(marketId, status, extraPatch = {}) {
    await this.ensureAuth();
    const patch = { status, ...extraPatch };
    const { error } = await this.sb.rpc('rtgs_merge', {
      p_col: 'markets',
      p_id: marketId,
      p_patch: patch
    });
    if (error) throw new Error(error.message);
    if (this.markets[marketId]) {
      this.markets[marketId] = { ...this.markets[marketId], ...patch };
    }
    return this.markets[marketId];
  }

  async resolveMarket(marketId, winnerIdx) {
    await this.ensureAuth();
    const { data, error } = await this.sb.rpc('rtgs_resolve_market', {
      p_market_id: marketId,
      p_winner: winnerIdx
    });
    if (error) throw new Error(error.message);
    if (data?.market) this.markets[marketId] = data.market;
    return data;
  }

  async createMarket(marketDoc) {
    await this.ensureAuth();
    const { error } = await this.sb.from('rtgs_docs').upsert({
      col: 'markets',
      id: marketDoc.id,
      data: marketDoc,
      updated_at: new Date().toISOString()
    });
    if (error) throw new Error(error.message);
    this.markets[marketDoc.id] = marketDoc;
    return marketDoc;
  }
}
