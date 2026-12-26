// Invan'da ochilgan zakasni Odoo (staging)ga ham purchase.order qilib ko'chiradi.
// Invan — hali ham ASOSIY manba: bu yerdagi xato Invan buyurtmasini to'xtatmaydi,
// faqat ogohlantirish qaytaradi (chaqiruvchi shuni bosib ko'rsatadi).
'use strict';
const fs = require('fs');
const path = require('path');
const odoo = require('./odoo_client.js');

const SUPPLIER_MAP_FILE = path.join(__dirname, '_odoo_supplier_map.json');
const PRODUCT_MAP_FILE = path.join(__dirname, '_odoo_product_map.json');

function loadJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
function saveJson(file, obj) { fs.writeFileSync(file, JSON.stringify(obj, null, 1)); }

// Invan ta'minotchi nomi odatda shunday: ''INSIGNIA TRADE'' MCHJ (№235 от ...) (Vanish)
// — qavs ichidagi izoh, ro'yxatdan o'tish raqami/sanasi va umumiy yuridik/biznes
// so'zlar (MCHJ, OOO, TRADING, GROUP...) OLIB TASHLANADI, faqat firmaning haqiqiy
// "o'zagi" qoladi. Bular ikkala tarafda (Invan nomi va Odoo'dagi nomzod) bir xil
// qilib tozalanadi, keyin TOKEN TO'PLAMI sifatida solishtiriladi (Jaccard) — shunda
// "ADLER GROUP DISTRIBUTION" bilan "ASIAN NATIONAL DISTRIBUTION" bir xil umumiy
// "distribution" so'zi borligi uchun ADASHIB bog'lanmaydi (2026-12-10, foydalanuvchi
// ogohlantirdi: "Adler A, Adler b, Alder c bo'lishi mumkin — yaxshilab tekshir").
const STOPWORDS = new Set([
  'mchj', 'ooo', 'ооо', 'xk', 'llc', 'ltd', 'inc', 'group', 'trading', 'company',
  'distribution', 'trade', 'limited', 'corp', 'corporation', 'от', 'дог', 'договор',
  'и', 'the', 'of', 'co',
  // MCHJ/XK'ning yozib ochilgan o'zbekcha shakli — "DEYA SWEETS" MCHJ bilan
  // "DEYA SWEETS" MAS'ULIYATI CHEKLANGAN JAMIYAT aslida bitta firma, lekin bu
  // so'zlar olib tashlanmasa to'plam kattalashib o'xshashlik ballini soxta
  // pasaytirib yuboradi (2026-12-10, "DEYA SWEETS" shu sabab noto'g'ri "ambiguous"
  // chiqqan edi).
  'masuliyati', 'cheklangan', 'jamiyat', 'xususiy', 'korxona', 'shirkati',
]);
// Ko'plik -s farqi ballni soxta pasaytirmasin uchun ("holding" / "holdings"
// bir xil so'z deb hisoblansin) — 2026-12-10, "AKM Holding" / "AKM HOLDINGS"
// shu sabab noto'g'ri "ambiguous" chiqqan edi.
function singularize(w) {
  return w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w;
}
function coreTokens(name) {
  let s = String(name || '');
  s = s.replace(/\([^)]*\)/g, ' ');           // qavs ichidagi izoh (brend/filial)
  s = s.replace(/№\s*\S+/g, ' ');             // ro'yxat raqami
  s = s.replace(/\d{1,2}[.\/]\d{1,2}[.\/]\d{2,4}/g, ' '); // sana
  s = s.replace(/[''""«»]/g, ' ');
  return s.split(/[^\p{L}]+/u)
    .map(w => singularize(w.toLowerCase()))
    .filter(w => w.length >= 3 && !STOPWORDS.has(w));
}
function jaccard(a, b) {
  const sa = new Set(a), sb = new Set(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

// Yon ta'sirsiz (hech narsa yaratmaydi/keshlamaydi) diagnostika — preview/sinov
// uchun: qaysi nomzodlar topildi, ularning o'xshashlik darajasi qancha.
async function diagnoseSupplier(invanName) {
  const invanTokens = coreTokens(invanName);
  // Nomzodlar to'plamini yig'ish uchun eng uzun 1-2 "o'zak" so'z bilan qidiramiz
  // (keng tarmoqli so'zlar — DISTRIBUTION/GROUP va h.k. — allaqachon STOPWORDS'da
  // yo'q qilingan, shuning uchun bu yerdagi so'zlar allaqachon ancha aniqroq).
  const searchWords = [...invanTokens].sort((a, b) => b.length - a.length).slice(0, 2);
  const candidatesMap = new Map();
  for (const w of searchWords) {
    const r = await odoo.executeKw('res.partner', 'search_read',
      [[['name', 'ilike', w]], ['id', 'name', 'supplier_rank']], { limit: 30 });
    for (const p of r) candidatesMap.set(p.id, p);
  }
  const scored = [...candidatesMap.values()]
    .map(p => ({ id: p.id, name: p.name, score: jaccard(invanTokens, coreTokens(p.name)) }))
    .sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  const margin = best ? (second ? best.score - second.score : 1) : 0;
  let verdict = 'new'; // hech qanday yaqin nomzod yo'q — yangi firma deb hisoblanadi
  if (best && best.score >= 0.5 && margin >= 0.15) verdict = 'matched';
  else if (best && best.score >= 0.2) verdict = 'ambiguous';
  return { verdict, best, margin, candidates: scored.slice(0, 5) };
}

async function findSupplierPartner(invanName) {
  const cache = loadJson(SUPPLIER_MAP_FILE);
  if (cache[invanName]) return cache[invanName];

  const d = await diagnoseSupplier(invanName);
  if (d.verdict === 'matched') {
    cache[invanName] = { id: d.best.id, name: d.best.name };
    saveJson(SUPPLIER_MAP_FILE, cache);
    return cache[invanName];
  }
  if (d.verdict === 'ambiguous') {
    // Noaniq — avtomatik na bog'laymiz, na yangi yarataymiz. Odam qarori kerak
    // (2026-12-10, foydalanuvchi: "Adler A, Adler b, Alder c bo'lishi mumkin").
    return {
      ambiguous: true,
      candidates: d.candidates.map(c => ({ id: c.id, name: c.name, score: Math.round(c.score * 100) })),
    };
  }
  // Hech qanday yaqin nomzod yo'q — YANGI RES.PARTNER AVTOMATIK YARATILMAYDI
  // (2026-12-10, foydalanuvchi aniq qaytarib ko'rsatma berdi: "yangi yaratma,
  // Odoo'da faqat borini ko'rish kk"). Bunday buyurtma Odoo'ga o'tkazilmay
  // qoladi — ta'minotchi Odoo'da qo'lda yaratilgandan keyin qayta tekshiriladi.
  return null;
}

// Invan'ning o'z /supplier_order javobida barcode ko'pincha Postgres massiv
// matni ko'rinishida keladi: "{4780...,4780...}" (bir tovarda bir nechta shtrix
// bo'lishi mumkin — [[project-zakas-multi-barcode-same-product-2026-10]]). Hammasini
// ro'yxatga ajratib, Odoo'da BIRI mos kelguncha tekshiramiz.
function splitBarcodes(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean).map(String);
  const s = String(raw || '').trim();
  if (!s) return [];
  const inner = s.startsWith('{') && s.endsWith('}') ? s.slice(1, -1) : s;
  return inner.split(',').map(x => x.replace(/^"|"$/g, '').trim()).filter(Boolean);
}

async function findProductByBarcode(rawBarcode) {
  const codes = splitBarcodes(rawBarcode);
  if (!codes.length) return null;
  const cacheKey = codes.join(',');
  const cache = loadJson(PRODUCT_MAP_FILE);
  if (cache[cacheKey]) return cache[cacheKey];
  const r = await odoo.executeKw('product.product', 'search_read',
    [[['barcode', 'in', codes]], ['id', 'name', 'uom_id']], { limit: 2 });
  if (r.length === 1) {
    const p = { id: r[0].id, name: r[0].name, uom_id: r[0].uom_id[0] };
    cache[cacheKey] = p;
    saveJson(PRODUCT_MAP_FILE, cache);
    return p;
  }
  return null;
}

/**
 * items: [{name, barcode, qty, price}]
 * Natija: { ok: true, id, name } yoki { ok:false, reason, unmatched:[...] }
 * (Invan'dagi buyurtmani bloklamasin deb — hech qachon throw qilmaydi.)
 */
async function pushPurchaseOrder({ invanSupplierName, items, note }) {
  try {
    const partner = await findSupplierPartner(invanSupplierName);
    // Izoh: bu "ok:false" doimiy emas — odoo_watch.js muvaffaqiyatsizlarni har
    // ishga tushirishda qayta sinaydi. Ta'minotchi Odoo'da qo'lda yaratilgach,
    // keyingi tekshiruvda avtomatik topiladi va buyurtma o'sha payt ochiladi.
    if (!partner) return { ok: false, reason: `Ta'minotchi Odoo'da topilmadi: "${invanSupplierName}" — avval Odoo'da qo'lda yarating, keyingi tekshiruvda avtomatik qayta urinib ko'raman (yangi res.partner o'zim yaratmayman).` };
    if (partner.ambiguous) {
      const list = partner.candidates.map(c => `${c.name} (${c.score}%, id ${c.id})`).join(' | ');
      return { ok: false, reason: `Ta'minotchi NOANIQ — "${invanSupplierName}" bir nechta o'xshash nomzodga to'g'ri kelishi mumkin, odam qarori kerak: ${list}` };
    }

    const lines = [];
    const unmatched = [];
    for (const it of items) {
      const prod = await findProductByBarcode(it.barcode);
      if (!prod) { unmatched.push(it); continue; }
      lines.push([0, 0, {
        product_id: prod.id,
        name: it.name || prod.name,
        product_qty: it.qty,
        product_uom_id: prod.uom_id,
        price_unit: it.price,
        // Invan narxi QQS (12%) ni ALLAQACHON o'z ichiga oladi (foydalanuvchi
        // 2026-12-10: "soliq bizning narximizni ichida ekan"). Odoo'ning
        // order_line_tax_mode moduli solig'i bo'sh qatorni aynan shunday
        // o'qiydi — tax_ids tozalanmasa standart xarid solig'i USTIGA
        // qo'shilib, summa noto'g'ri (masalan 27mln o'rniga 31mln) chiqadi.
        tax_ids: [[5, 0, 0]],
      }]);
    }
    if (!lines.length) return { ok: false, reason: 'Hech bir tovar Odoo mahsulotiga moslanmadi.', unmatched };

    const orderId = await odoo.executeKw('purchase.order', 'create', [{
      partner_id: partner.id,
      order_line: lines,
      origin: note || '',
    }]);
    // Confirm qilamiz (draft -> purchase) — bu faqat ta'minotchiga RFQ emas, buyurtma
    // sifatida belgilaydi va kiruvchi yetkazib berish (stock.picking) qoralamasini
    // yaratadi; LEKIN o'sha picking'ni tasdiqlamaymiz — real qabul (prixod) alohida,
    // qo'lda bajariladigan ish bo'lib qoladi (foydalanuvchi 2026-12-10'da aniq shunday
        // so'radi: "confirm bossang bo'ldi ... receive qilmasligi kk").
    await odoo.executeKw('purchase.order', 'button_confirm', [[orderId]]);
    const [created] = await odoo.executeKw('purchase.order', 'read', [[orderId]], { fields: ['name', 'state'] });
    return {
      ok: true, id: orderId, name: created.name, state: created.state,
      partner: partner.name, partnerAutoCreated: !!partner.autoCreated,
      lineCount: lines.length, unmatched,
    };
  } catch (e) {
    return { ok: false, reason: 'Odoo xatosi: ' + e.message };
  }
}

module.exports = { findSupplierPartner, findProductByBarcode, pushPurchaseOrder, diagnoseSupplier };
