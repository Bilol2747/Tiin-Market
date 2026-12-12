// Invan'da BILOL ZIYODULLAEV nomidan ochilgan har qanday yangi ta'minotchi
// buyurtmasini (manbasi muhim emas — sayt orqali qo'lda, Telegram bot, yoki
// order_agent.js CLI) Odoo (staging)ga ham ko'chiradi.
//
// Ishlatilishi:  node zakas/odoo_watch.js [--scan N] [--dry]
//
// Nega bu yondashuv: avval order_agent.js'ning --create oqimiga ichki hook
// qo'yilgan edi, lekin telegram_bot_runner.js alohida createOrder()ni
// chaqiradi va sayt orqali qo'lda ochilgan buyurtmalar umuman kod ichidan
// o'tmaydi — demak faqat BITTA skriptga ulash YETARLI EMAS. 2026-12-10,
// foydalanuvchi aniq shuni so'radi: "qachonki Invanga ochilsa, Invan'dan
// sezib, mening akkauntimdan zakas yaratilsa, bu Odoo'ga ko'chishi kk."
'use strict';
const fs = require('fs');
const path = require('path');
const odooSync = require('./odoo_sync.js');
const { statusName } = require('./order_agent.js');

const BASE = 'https://api.7i.uz/integration/v1';
const BILOL_USER_ID = '4ba6d5cf-6ae5-438d-a4ba-6842e5c22b84'; // Bilol Ziyodullaev (Invan)
const STATE_FILE = path.join(__dirname, '_odoo_synced_orders.json');
// Foydalanuvchi talabi (2026-12-10): Invan'da ochilgan buyurtmani tuzatish uchun
// vaqt qolsin — faqat yaratilganiga 10 daqiqadan ko'proq o'tgan buyurtmalar
// Odoo'ga ko'chiriladi. 10 daqiqadan yosh bo'lsa, HOZIR o'tkazib yuboriladi va
// keyingi ishga tushirishda qayta tekshiriladi (state'ga yozilmaydi).
const GRACE_MS = 10 * 60 * 1000;

function apiToken() {
  return fs.readFileSync(path.join(__dirname, '..', 'api_token.txt'), 'utf8').trim();
}
function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } }
function saveState(s) { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 1)); }

async function fetchOrders(page, limit) {
  const r = await fetch(`${BASE}/supplier_order?page=${page}&limit=${limit}`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ filters: [] }),
  });
  if (!r.ok) throw new Error(`supplier_order list -> ${r.status}`);
  return r.json();
}

function splitBarcode(raw) {
  const s = String(raw || '');
  return s.startsWith('{') ? s.slice(1, -1) : s;
}

async function main() {
  const args = process.argv.slice(2);
  const scanIdx = args.indexOf('--scan');
  const scan = scanIdx > -1 ? Number(args[scanIdx + 1]) : 100;
  const dry = args.includes('--dry');

  const state = loadState();
  const j = await fetchOrders(1, scan);
  const orders = j.data || [];

  const mine = orders.filter(o => o.user && o.user.id === BILOL_USER_ID);
  // "New" — hali Invan'da saqlanib ulgurmagan/tasdiqlanmagan qoralama, HECH QACHON
  // ko'chirilmaydi (foydalanuvchi 2026-12-10: "faqat Open bo'lgan zakaslar o'tsin,
  // new holatidagilar o'tmasin"). Open/Received/boshqa — hammasi "New emas" bo'lgani
  // uchun o'tadi (Received ham avval Open bo'lib o'tgan, kuzatuvchi uni o'tkazib
  // yubormasligi uchun).
  const stillNew = mine.filter(o => statusName(o) === 'New');
  const eligible = mine.filter(o => statusName(o) !== 'New');
  const notSynced = eligible.filter(o => !state[o.external_id] || state[o.external_id].ok === false);
  const now = Date.now();
  const tooYoung = notSynced.filter(o => now - new Date(o.created_at).getTime() < GRACE_MS);
  const fresh = notSynced.filter(o => now - new Date(o.created_at).getTime() >= GRACE_MS);

  console.log(`Oxirgi ${orders.length} ta buyurtma ko'rib chiqildi — shundan ${mine.length} tasi Bilol nomidan.`);
  if (stillNew.length) console.log(`  ⏸  ${stillNew.length} tasi hali "New" (saqlanmagan) holatda — o'tkazib yuborildi: #${stillNew.map(o => o.external_id).join(', #')}`);
  if (tooYoung.length) console.log(`  ⏳ ${tooYoung.length} tasi hali 10 daqiqadan yosh — keyingi tekshiruvda ko'rib chiqiladi: #${tooYoung.map(o => o.external_id).join(', #')}`);

  for (const o of fresh) {
    const supplierName = (o.supplier && o.supplier.name) || '';
    const items = (o.items || []).map(it => ({
      name: it.product_name, barcode: splitBarcode(it.barcode),
      qty: Number(it.expected_amount), price: Number(it.cost),
    }));
    if (dry) {
      console.log(`  [dry] #${o.external_id} (${supplierName}, ${items.length} ta tovar) — ko'chirilmadi (--dry).`);
      continue;
    }
    const res = await odooSync.pushPurchaseOrder({ invanSupplierName: supplierName, items, note: `Invan #${o.external_id}` });
    if (res.ok) {
      console.log(`  ✅ #${o.external_id} → Odoo ${res.name} (${res.lineCount} ta pozitsiya, ${res.partner}${res.partnerAutoCreated ? ' — YANGI yaratildi' : ''})`);
      if (res.unmatched.length) console.log(`      ⚠️  ${res.unmatched.length} ta tovar Odoo'da topilmadi.`);
      state[o.external_id] = { odooId: res.id, odooName: res.name, syncedAt: new Date().toISOString(), ok: true };
    } else {
      console.log(`  ❌ #${o.external_id} → O'TKAZILMADI: ${res.reason}`);
      state[o.external_id] = { syncedAt: new Date().toISOString(), ok: false, reason: res.reason };
    }
    saveState(state);
  }
  if (!fresh.length) console.log('  Yangi ko\'chiriladigan buyurtma yo\'q.');
}

if (require.main === module) main().catch(e => { console.error('XATO:', e.message); process.exit(1); });

module.exports = { main, BILOL_USER_ID };
