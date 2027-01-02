"use strict";
const Rules = require('../renderer/modules/follow_rules');

// This reader has no execution controller, run token, journal or submit capability.
function createReadOnlyFollowDisplay({ loadPlan, validateUrl, loadSession, readSnapshot, canRead = () => true, now = Date.now }) {
  const pending = new Map(), cache = new Map();
  const unavailable = () => ({ ok: false, error: 'own_scan_unavailable' });
  function binding(planName) {
    const cfg = loadPlan(planName), url = cfg?.followUrl || 'https://www.ctb288.net';
    if (!cfg || typeof cfg.followAccount !== 'string' || !cfg.followAccount.trim() || !validateUrl(url).ok) throw Error('invalid_binding');
    return { origin: new URL(url).origin, account: cfg.followAccount, member: cfg.memberCode || '' };
  }
  function scope(value) {
    if (!value || typeof value !== 'object') throw Error('invalid_scope');
    let date = String(value.raceDate || '');
    if (/^\d{2}-\d{2}-\d{4}$/.test(date)) date = date.split('-').reverse().join('-');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date + 'T00:00:00Z').toISOString().slice(0,10) !== date
      || !Rules.marketType(value.raceType) || !Rules.venueKey(value.venue, value.raceType)) throw Error('invalid_scope');
    // The modern WP page carries the complete account transaction feed, including Q/QP.
    return { raceDate: date, raceType: value.raceType, venue: value.venue, play: 'WP' };
  }
  return async function readDisplay(params) {
    try {
      if (!canRead() || typeof params?.planName !== 'string' || !params.planName.trim() || /[\r\n]/.test(params.planName)) return unavailable();
      const planName = params.planName, bound = binding(planName), market = scope(params.market);
      const session = loadSession(bound.origin, bound.account);
      if (!session?.version) return unavailable();
      const key = JSON.stringify([bound.origin, bound.account, session.version, market]);
      let result;
      const saved = cache.get(key);
      const force = params?.force === true;
      const ttlMs = saved?.fromWindow ? 2000 : 15000;
      if (!force && saved && now() >= saved.at && now() - saved.at < ttlMs) result = saved.result;
      else {
        // 若是下单后强制核对（force:true）且当前刚好有一笔下单前发起的旧读取尚未返回，
        // 先等旧读取自然落地（不并发双打网站），再立刻串行发起全新读取，确保绝不拿下单前的旧快照充数。
        if (force && pending.has(key)) {
          try { await pending.get(key); } catch (_) {}
        }
        if (!pending.has(key)) {
          const task = Promise.resolve().then(() => readSnapshot({ ...bound, market, purpose: 'display' }))
            .catch(unavailable).then(value => {
              const s = value?.snapshot;
              if (!canRead() || loadSession(bound.origin, bound.account)?.version !== session.version
                || value?.ok !== true || s?.source !== 'own-unsettled' || s.origin !== bound.origin || s.account !== bound.account
                || s.readComplete !== true || s.truncated !== false || !Array.isArray(s.rows)
                || !Array.isArray(s.warnings) || s.warnings.length || !Array.isArray(s.unrecognized) || s.unrecognized.length) return unavailable();
              const fromWindow = Boolean(value?.fromWindow);
              const safe = { ok: true, fromWindow, snapshot: s };
              cache.set(key, { at: now(), fromWindow, result: safe });
              for (const [oldKey, item] of cache) if (now() - item.at > 30000) cache.delete(oldKey);
              return safe;
            }).finally(() => { if (pending.get(key) === task) pending.delete(key); });
          pending.set(key, task);
        }
        result = await pending.get(key);
      }
      if (!canRead() || JSON.stringify(binding(planName)) !== JSON.stringify(bound)
        || loadSession(bound.origin, bound.account)?.version !== session.version) return unavailable();
      return result;
    } catch (_) { return unavailable(); }
  };
}
module.exports = { createReadOnlyFollowDisplay };
