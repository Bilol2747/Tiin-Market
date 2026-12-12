// Odoo (staging) bilan XML-RPC orqali ulanish — Invan uchun order_agent.js qanday
// ishlasa, shunga o'xshash yupqa wrapper. API Key bilan autentifikatsiya qilinadi
// (parol emas) — 2026-12-10, Bilol akkaunti (login: "user1", uid 9).
'use strict';
const fs = require('fs');
const path = require('path');

const URL = 'https://tiin-staging-42869653.dev.odoo.com';
const DB = 'tiin-staging-42869653';
const LOGIN = 'user1';
const KEY_FILE = path.join(process.env.USERPROFILE || process.env.HOME, '.tiin-secrets', 'odoo_staging_api_key.txt');

function apiKey() {
  return fs.readFileSync(KEY_FILE, 'utf8').trim();
}

// --- juda sodda XML-RPC (faqat biz ishlatadigan turlar: string/int/float/bool/array/struct/nil) ---
function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function toXmlValue(v) {
  if (v === null || v === undefined) return '<value><nil/></value>';
  if (typeof v === 'boolean') return `<value><boolean>${v ? 1 : 0}</boolean></value>`;
  if (typeof v === 'number') return Number.isInteger(v) ? `<value><int>${v}</int></value>` : `<value><double>${v}</double></value>`;
  if (Array.isArray(v)) return `<value><array><data>${v.map(toXmlValue).join('')}</data></array></value>`;
  if (typeof v === 'object') {
    const members = Object.entries(v).map(([k, val]) => `<member><name>${xmlEscape(k)}</name>${toXmlValue(val)}</member>`).join('');
    return `<value><struct>${members}</struct></value>`;
  }
  return `<value><string>${xmlEscape(v)}</string></value>`;
}
function buildCall(method, params) {
  return `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${
    params.map(p => `<param>${toXmlValue(p)}</param>`).join('')
  }</params></methodCall>`;
}
async function xmlrpcCall(endpoint, method, params) {
  const body = buildCall(method, params);
  const r = await fetch(`${URL}${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'text/xml' }, body });
  const text = await r.text();
  if (/<fault>/.test(text)) {
    const m = text.match(/<name>faultString<\/name>\s*<value>\s*<string>([\s\S]*?)<\/string>/);
    throw new Error('Odoo XML-RPC fault: ' + (m ? m[1] : text.slice(0, 500)));
  }
  // <methodResponse><params><param><value>...
  const vm = text.match(/<params>\s*<param>\s*<value>([\s\S]*)<\/value>\s*<\/param>\s*<\/params>/);
  if (!vm) return null;
  const inner = vm[1];
  // oddiy, qo'l bilan navigatsiya qilish uchun kichik regex-asosli yondashuv ishlatamiz
  // (to'liq umumiy XML-RPC parser emas, faqat bizga kerak bo'lgan natijalar uchun)
  return parseSimple('<value>' + inner + '</value>');
}

// Minimal, regex-siz, qo'lda yozilgan rekursiv XML-RPC value parser (DOM-siz, Node'da
// tez va qaramliksiz ishlashi uchun). <int>/<string>/<boolean>/<double>/<array>/<struct>/<nil>.
function parseSimple(xml) {
  let i = 0;
  function skipWs() { while (xml[i] === '\n' || xml[i] === ' ' || xml[i] === '\t' || xml[i] === '\r') i++; }
  function readTagName() {
    skipWs();
    if (xml[i] !== '<') throw new Error('XML parse: "<" kutilgan, topildi: ' + xml.slice(i, i + 30));
    const end = xml.indexOf('>', i);
    const tag = xml.slice(i + 1, end);
    i = end + 1;
    return tag;
  }
  function readUntilClose(tag) {
    const closeTag = `</${tag}>`;
    const idx = xml.indexOf(closeTag, i);
    const content = xml.slice(i, idx);
    i = idx + closeTag.length;
    return content;
  }
  function parseValue() {
    skipWs();
    // <value> ... </value> yoki ichidagi tur to'g'ridan-to'g'ri
    let tag = readTagName();
    if (tag === 'value') {
      skipWs();
      if (xml.slice(i, i + 2) === '</') { // <value></value> — bo'sh string
        readTagName();
        return '';
      }
      const inner = parseTyped();
      skipWs();
      readTagName(); // </value>
      return inner;
    }
    throw new Error('kutilmagan tag: ' + tag);
  }
  function parseTyped() {
    skipWs();
    const savedI = i;
    const tag = readTagName();
    if (tag === 'nil/' ) return null;
    if (tag === 'int' || tag === 'i4') { const c = readUntilClose(tag); return parseInt(c, 10); }
    if (tag === 'double') { const c = readUntilClose(tag); return parseFloat(c); }
    if (tag === 'boolean') { const c = readUntilClose(tag); return c === '1'; }
    if (tag === 'string') { const c = readUntilClose(tag); return unescapeXml(c); }
    if (tag === 'array') {
      skipWs();
      readTagName(); // <data>
      const items = [];
      skipWs();
      while (xml.slice(i, i + 7) !== '</data>') {
        items.push(parseValue());
        skipWs();
      }
      readTagName(); // </data>
      skipWs();
      readTagName(); // </array>
      return items;
    }
    if (tag === 'struct') {
      const obj = {};
      skipWs();
      while (xml.slice(i, i + 9) !== '</struct>') {
        readTagName(); // <member>
        skipWs();
        readTagName(); // <name>
        const name = unescapeXml(readUntilClose('name'));
        const val = parseValue();
        skipWs();
        readTagName(); // </member>
        skipWs();
        obj[name] = val;
      }
      readTagName(); // </struct>
      return obj;
    }
    // Tur yorlig'i yo'q — xomaki matn string hisoblanadi (XML-RPC standarti)
    i = savedI;
    const idx = xml.indexOf('</value>', i);
    const raw = xml.slice(i, idx === -1 ? xml.length : idx);
    return unescapeXml(raw);
  }
  return parseValue();
}
function unescapeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"');
}

let _uid = null;
async function uid() {
  if (_uid) return _uid;
  _uid = await xmlrpcCall('/xmlrpc/2/common', 'authenticate', [DB, LOGIN, apiKey(), {}]);
  if (!_uid) throw new Error('Odoo autentifikatsiya muvaffaqiyatsiz (login/kalit xato).');
  return _uid;
}

async function executeKw(model, method, args, kwargs = {}) {
  const u = await uid();
  return xmlrpcCall('/xmlrpc/2/object', 'execute_kw', [DB, u, apiKey(), model, method, args, kwargs]);
}

module.exports = { executeKw, uid, URL, DB, LOGIN };
