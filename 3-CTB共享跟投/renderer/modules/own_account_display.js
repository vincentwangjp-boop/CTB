"use strict";
(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory(require('./follow_rules'));
  else root.OwnAccountDisplay=factory(root.FollowRules);
})(globalThis,function(Rules){
  const plays=new Set(['W','P','Q','QP','W走地','P走地']);
  const cents=v=>{if(!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(String(v)))throw Error('invalid_amount');
    const [whole,fraction='']=String(v).split('.'),n=Number(whole)*100+Number(fraction.padEnd(2,'0'));
    if(!Number.isSafeInteger(n))throw Error('invalid_amount');return n;};
  const day=v=>{v=String(v);if(/^\d{2}-\d{2}-\d{4}$/.test(v))v=v.split('-').reverse().join('-');if(!/^\d{4}-\d{2}-\d{2}$/.test(v)||new Date(v+'T00:00:00Z').toISOString().slice(0,10)!==v)throw Error('invalid_date');return v;};
  function identity(row){
    const type=Rules.marketType(row.raceType),venue=Rules.venueKey(row.venue,type);
    const play=row.play==='PQ'?'QP':row.play,race=String(row.race).replace(/^R/i,'');
    const horses=(Array.isArray(row.horses)?row.horses:String(row.horse||'').match(/\d+/g)||[]).map(Number).sort((a,b)=>a-b);
    if(!type||!venue||!plays.has(play)||!/^[1-9]\d{0,3}$/.test(race)
      ||horses.length!==(play.includes('Q')?2:1)||new Set(horses).size!==horses.length
      ||horses.some(n=>!Number.isSafeInteger(n)||n<=0||n>9999))throw Error('invalid_scope');
    return [day(row.raceDate),type,venue,race,play,horses.join('-')];
  }
  function complete(s,source){return s&&s.source===source&&s.readComplete===true&&s.truncated===false
    &&Array.isArray(s.rows)&&Array.isArray(s.warnings)&&s.warnings.length===0
    &&Array.isArray(s.unrecognized)&&s.unrecognized.length===0&&Number.isSafeInteger(s.observedAt)&&s.observedAt>0
    &&typeof s.account==='string'&&s.account.trim()===s.account&&s.account
    &&new URL(s.origin).origin===s.origin&&/^https?:/.test(s.origin);}
  function createStore(){
    const accounts=new Map();
    function update(snapshot){
      try{
        if(!complete(snapshot,'own-unsettled'))return false;
        const key=JSON.stringify([snapshot.origin,snapshot.account]),old=accounts.get(key);
        const actual=new Map();
        for(const row of snapshot.rows){
          if(row.section!=='unsettled'||!['BET','EAT'].includes(row.side))return false;
          const k=JSON.stringify(identity(row)),n=cents(row.matchedStake)*(row.side==='EAT'?-1:1);
          const total=(actual.get(k)||0)+n;if(!Number.isSafeInteger(total))return false;actual.set(k,total);
        }
        const current=old?{...old,queues:old.queues?new Map(old.queues):undefined,failedScopes:new Map(old.failedScopes||[])}:{};
        const pm=snapshot.partialMarket;
        if(pm){
          const pType=Rules.marketType(pm.raceType),pVenue=Rules.venueKey(pm.venue,pType),pDate=day(pm.raceDate);
          if(!pType||!pVenue)return false;
          const pScope=JSON.stringify([pDate,pType,pVenue]);
          if(!old?.actual||snapshot.observedAt>=old.observedAt){
            const merged=old?.actual?new Map(old.actual):new Map();
            for(const k of merged.keys()){
              const parts=JSON.parse(k);
              if(parts[0]===pDate&&parts[1]===pType&&parts[2]===pVenue)merged.delete(k);
            }
            for(const [k,v] of actual.entries()){
              const parts=JSON.parse(k);
              if(parts[0]===pDate&&parts[1]===pType&&parts[2]===pVenue)merged.set(k,v);
            }
            current.actual=merged;current.observedAt=Math.max(old?.observedAt||0,snapshot.observedAt);
            if(current.failedScopes)current.failedScopes.delete(pScope);
          }
        }else if(!old?.actual||snapshot.observedAt>old.observedAt){
          current.actual=actual;current.observedAt=snapshot.observedAt;
          if(current.failedScopes)current.failedScopes.clear();
        }
        if(snapshot.waitingReadAvailable===false&&snapshot.waitingCoverage){
          const c=snapshot.waitingCoverage,type=Rules.marketType(c.raceType),venue=Rules.venueKey(c.venue,type);
          if(type&&venue&&Array.isArray(c.plays)&&c.plays.every(p=>['W','P','Q','QP'].includes(p))){
            current.queues ||=new Map();
            for(const play of c.plays){const k=JSON.stringify([day(c.raceDate),type,venue,play]),q=current.queues.get(k);
              if(!q||snapshot.observedAt>=(q.observedAt||0))current.queues.set(k,{...q,failedAt:snapshot.observedAt});}
          }
        }
        const waiting=snapshot.waitingSnapshot;
        if(complete(waiting,'own-working-eat')&&waiting.origin===snapshot.origin&&waiting.account===snapshot.account
          &&(!current.waitingAt||waiting.observedAt>current.waitingAt)){
          const c=waiting.coverage,type=Rules.marketType(c?.raceType),venue=Rules.venueKey(c?.venue,type);
          if(!type||!venue||!Array.isArray(c.plays)||!c.plays.length||c.plays.some(p=>!['W','P','Q','QP'].includes(p)))throw Error('invalid_coverage');
          const coverage=c.plays.map(p=>JSON.stringify([day(c.raceDate),type,venue,p]));
          const values=new Map(),seen=new Set();
          for(const row of waiting.rows){
            const id=identity(row),scope=JSON.stringify([id[0],id[1],id[2],id[4]]);
            if(row.side!=='EAT'||!coverage.includes(scope)||typeof row.ticketKey!=='string'||!row.ticketKey
              ||seen.has(row.ticketKey+row.play))throw Error('invalid_waiting');
            seen.add(row.ticketKey+row.play);const k=JSON.stringify(id),n=(values.get(k)||0)+cents(row.waitingStake);
            if(!Number.isSafeInteger(n))throw Error('invalid_waiting');values.set(k,n);
          }
          current.queues ||=new Map();
          for(const scope of coverage)current.queues.set(scope,{values,observedAt:waiting.observedAt,failedAt:0});
          current.waitingAt=waiting.observedAt;
        }
        accounts.set(key,current);return true;
      }catch(_){return false;}
    }
    function markUnavailable(origin,account,scope,at=Date.now()){
      try{
        if(new URL(origin).origin!==origin||!/^https?:/.test(origin)||!account||!Number.isSafeInteger(at)||at<0)return false;
        const type=Rules.marketType(scope.raceType),venue=Rules.venueKey(scope.venue,type);
        if(!type||!venue)return false;
        const key=JSON.stringify([origin,account]),saved=accounts.get(key)||{},scopeKey=JSON.stringify([day(scope.raceDate),type,venue]);
        saved.failedScopes ||=new Map();
        if(at>=(saved.failedScopes.get(scopeKey)||0))saved.failedScopes.set(scopeKey,at);
        accounts.set(key,saved);return true;
      }catch(_){return false;}
    }
    function lookup(origin,account,row){
      try{
        const saved=accounts.get(JSON.stringify([origin,account]));if(!saved)return null;
        const play=row.play==='PQ'?'QP':row.play;
        const legs=Rules.basePlay(play)==='WP'?['W','P'].map(p=>Rules.phasePlay(play,p)):[play];
        const actual=[],waiting=[];let waitingUnverified=false,actualUnverified=false;
        for(const leg of legs){
          const id=identity({...row,play:leg}),key=JSON.stringify(id);
          const failed=saved.failedScopes?.has(JSON.stringify([id[0],id[1],id[2]]));
          if(!saved.actual&&!failed)return null;
          actualUnverified ||=!!failed;waitingUnverified ||=!!failed;
          actual.push((saved.actual?.get(key)||0)/100);
          const q=saved.queues?.get(JSON.stringify([id[0],id[1],id[2],id[4]]));
          waiting.push(q?.values?(q.values.get(key)||0)/100:null);waitingUnverified ||=!!q?.failedAt;
        }
        const net=actual.length===1?actual[0]:actual.every(n=>n>=0)?Math.min(...actual):actual.every(n=>n<=0)?Math.max(...actual):0;
        return {actualBet:net,pending:waiting.some(n=>n===null)?null:Math.min(...waiting),actual,waiting,waitingUnverified,actualUnverified,observedAt:saved.observedAt||0};
      }catch(_){return null;}
    }
    // Zero is a pending-read marker, not a successful website observation.
    return {update,lookup,markUnavailable,markReading:(origin,account,scope)=>markUnavailable(origin,account,scope,0)};
  }
  return {createStore};
});
