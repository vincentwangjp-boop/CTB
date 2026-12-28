"use strict";
const { marketType } = require('../renderer/modules/follow_rules');
const numeric = /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;

// Private business evidence only. Nothing here determines acceptance or executes JS.
const fields = {
  t: /^frm$/, race: /^\d+$/, horse: /^\d+$/, win: /^\d+$/, place: /^\d+$/, amount: numeric,
  l_win: numeric, l_place: numeric, race_type: { test:value=>marketType(value)===value },
  race_date: /^\d{2}-\d{2}-\d{4}$/, wptck: /^[01]$/, wtck: /^[01]$/, ptck: /^[01]$/, lu: /^[01]$/,
  show: /^\d+$/, post: /^[12]$/, task: /^betBox$/, combo: /^\d+$/, Tix: /^\d+$/, Race: /^\d+$/,
  Hs1: /^\d+$/, Hs2: /^\d+$/, Hss: /^\d+_\d+$/, fctype: /^[01]$/, Q: /^Q$/, type: /^(BET|EAT)$/,
  overflow: /^[01]$/, fclmt: numeric,
};
const paths = new Set(['/brequest', '/erequest', '/forecast', '/bets', '/bookings']);

function requestEvidence(origin, requestPath) {
  const url = new URL(requestPath, origin), parameters = {};
  if (url.origin !== origin || !paths.has(url.pathname)) throw Error('invalid_business_request');
  for (const [key, pattern] of Object.entries(fields)) {
    const values = url.searchParams.getAll(key);
    if (values.length > 1 || values.length && (values[0].length>128 || !pattern.test(values[0]))) throw Error('invalid_business_request');
    if (values.length) parameters[key] = values[0];
  }
  return { origin, path: url.pathname, parameters };
}

function extractMessages(html) {
  const literal = String.raw`(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')`;
  const call = new RegExp(String.raw`\bparent\s*\.\s*reply\s*\(\s*(${literal})\s*,\s*(${literal})\s*\)`, 'g');
  const decode = value => value.slice(1, -1).replace(/\\(u\{[0-9a-f]{1,6}\}|u[0-9a-f]{4}|x[0-9a-f]{2}|[0-7]{1,3}|[\\'"nrtbfv/])/gi, (_m, escape) => {
    if (/^u\{/i.test(escape)) { const point=parseInt(escape.slice(2,-1),16); return point<=0x10ffff ? String.fromCodePoint(point) : '[无效编码]'; }
    if (/^[0-7]/.test(escape)) return String.fromCharCode(parseInt(escape,8));
    if (/^[ux]/i.test(escape)) return String.fromCharCode(parseInt(escape.slice(1), 16));
    return ({ n:'\n', r:'\r', t:'\t', b:'\b', f:'\f', v:'\v' })[escape] ?? escape;
  });
  const messages = []; let count = 0;
  for (const [, script] of String(html).replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    for (const match of script.matchAll(call)) {
      count++;
      if (messages.length < 8) messages.push({ channel: ['bets','bookings'].includes(decode(match[1])) ? decode(match[1]) : 'other', text: decode(match[2]) });
    }
  }
  return { messages, candidateCount: count, truncated: count > 8 };
}

function createBusinessReceiptSanitizer(plans, cookieHeader) {
  const secrets = new Set();
  const visit = object => {
    if (!object || typeof object !== 'object') return;
    for (const [key, value] of Object.entries(object)) {
      if (value && typeof value === 'object') visit(value);
      else if (/(?:account(?:id)?|username|pwd|password|passwd|pin(?:code)?|token|valid|membercode|membername)$/i.test(key.replace(/[_-]/g,''))
        && value !== null && value !== undefined && String(value)) secrets.add(String(value));
    }
  };
  visit(plans);
  for (const cookie of String(cookieHeader).split(';')) {
    const i = cookie.indexOf('='); if (i >= 0 && cookie.slice(i + 1).trim()) secrets.add(cookie.slice(i + 1).trim());
  }
  const ordered = [...secrets].sort((a,b)=>b.length-a.length);
  const clean = value => {
    let text = String(value).replace(/&#(x[0-9a-f]+|\d+);?/gi, (m,n) => {
      const point = n[0].toLowerCase()==='x' ? parseInt(n.slice(1),16) : Number(n);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : m;
    }).replace(/&(?:quot|apos|amp|lt|gt);/gi,m=>({'&quot;':'"','&apos;':"'",'&amp;':'&','&lt;':'<','&gt;':'>'})[m.toLowerCase()]);
    text = text.replace(/(?:%[0-9a-f]{2})+/gi, value => { try { return decodeURIComponent(value); } catch (_) { return '[编码内容已移除]'; } });
    if (/<(?:form|input|textarea|script|meta)\b/i.test(text)) return '[包含表单或脚本，内容未保存]';
    text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
      .replace(/https?:\/\/[^\s<>"']+/gi, '[网址已移除]')
      .replace(/(?:\b(?:set-cookie|cookie|authorization)["']?\s*[:=])[^\r\n]*/gi, '[凭证已移除]')
      .replace(/\b(?:password|passwd|pwd|pin(?:code)?|valid|token|(?:access|refresh|session|csrf|page)[_-]?token|jsessionid|session[_-]?id|captcha)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;<>]+)/gi, '[凭证已移除]');
    for (const secret of ordered) text = text.split(secret).join('[已移除]');
    return text;
  };
  const sanitize = evidence => {
    const request = requestEvidence(evidence.origin, evidence.path + '?' + new URLSearchParams(evidence.parameters));
    const messages = evidence.messages.slice(0,8).map(m => {
      const text = clean(m.text);
      return { channel: ['bets','bookings'].includes(m.channel) ? m.channel : 'other', text: text.slice(0,4000) };
    });
    return { ...request, version:1, phase:evidence.phase, startedAt:evidence.startedAt, dispatchedAt:evidence.dispatchedAt,
      receivedAt:evidence.receivedAt, httpStatus:evidence.httpStatus, outcome:evidence.outcome,
      candidateCount:evidence.candidateCount, messages, privacy:'credentials_removed',
      truncated: evidence.truncated === true || evidence.messages.some(m=>clean(m.text).length>4000) };
  };
  sanitize.text = value => clean(value).slice(0,4000);
  return sanitize;
}

function validateBusinessReceipt(value) {
  const keys = ['origin','path','parameters','version','phase','startedAt','dispatchedAt','receivedAt','httpStatus','outcome','candidateCount','messages','privacy','truncated'];
  if (!value || Object.keys(value).some(k=>!keys.includes(k)) || value.version!==1 || value.privacy!=='credentials_removed' || !paths.has(value.path)
    || !['dispatch','terminal','response'].includes(value.phase) || !['submitted','failed','unknown'].includes(value.outcome)
    || !Number.isSafeInteger(value.startedAt) || value.startedAt<0 || !Number.isSafeInteger(value.receivedAt) || value.receivedAt<value.startedAt
    || value.dispatchedAt!==null && (!Number.isSafeInteger(value.dispatchedAt) || value.dispatchedAt<value.startedAt || value.dispatchedAt>value.receivedAt)
    || value.httpStatus!==null && (!Number.isInteger(value.httpStatus) || value.httpStatus<100 || value.httpStatus>599)
    || !Number.isSafeInteger(value.candidateCount) || value.candidateCount<0 || typeof value.truncated!=='boolean'
    || !Array.isArray(value.messages) || value.messages.length>8 || value.messages.length>value.candidateCount
    || value.messages.some(m=>!m || Object.keys(m).some(k=>!['channel','text'].includes(k)) || !['bets','bookings','other'].includes(m.channel) || typeof m.text!=='string' || m.text.length>4000)
    || !value.parameters || Object.keys(value.parameters).some(k=>!fields[k])) throw Error('invalid_business_receipt');
  const req = requestEvidence(value.origin, value.path + '?' + new URLSearchParams(value.parameters));
  if (new URL(value.origin).origin!==value.origin || JSON.stringify(req.parameters)!==JSON.stringify(value.parameters)) throw Error('invalid_business_receipt');
  return value;
}

module.exports = { requestEvidence, extractMessages, createBusinessReceiptSanitizer, validateBusinessReceipt };
