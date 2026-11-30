import 'regenerator-runtime/runtime'; // needed by the Indic (Bengali) shaping engine in @pdf-lib/fontkit
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, PDFFont, PDFPage, rgb } from 'pdf-lib';
import { env } from '../../config/env';
import { HIND_SILIGURI_REGULAR, HIND_SILIGURI_SEMIBOLD } from './fonts';

export interface StatementSale { invoiceNo: string; discount: number; items: { name: string; unit?: string; quantity: number; unitPrice: number }[] }
export interface StatementData {
  store: { name: string; phone?: string; address?: string };
  customer: { name: string; phone?: string; address?: string; dueBalance: number };
  summary: { opening: number; purchased: number; paid: number; adjustments: number };
  entries: { type: string; amount: number; balanceAfter: number; note?: string; createdAt: Date; saleId?: string }[]; // oldest first
  sales: Map<string, StatementSale>;
  truncatedTo?: number; // set when older entries were left out
}

// ---------- text helpers ----------
// Bengali must be shaped as Bengali: a string that STARTS with English letters would be shaped as English
// and break vowel signs. So every line is cut into runs and each run is drawn on its own.
const BN = /[\u0980-\u09FF]/;
function toRuns(text: string): string[] {
  const runs: string[] = [];
  let cur = '';
  let curBn: boolean | null = null;
  for (const w of text.split(' ')) {
    const isBn = BN.test(w);
    if (curBn === null || isBn === curBn) { cur = cur ? `${cur} ${w}` : w; curBn = isBn; }
    else { runs.push(`${cur} `); cur = w; curBn = isBn; }
  }
  if (cur) runs.push(cur);
  return runs;
}
const width = (t: string, f: PDFFont, s: number) => toRuns(t).reduce((a, r) => a + f.widthOfTextAtSize(r, s), 0);
function draw(p: PDFPage, t: string, x: number, y: number, f: PDFFont, s: number, color = INK) {
  let cx = x;
  for (const r of toRuns(t)) { p.drawText(r, { x: cx, y, size: s, font: f, color }); cx += f.widthOfTextAtSize(r, s); }
}
const drawRight = (p: PDFPage, t: string, xRight: number, y: number, f: PDFFont, s: number, color = INK) => draw(p, t, xRight - width(t, f, s), y, f, s, color);

const seg = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('bn', { granularity: 'grapheme' }) : null;
function wrap(text: string, f: PDFFont, s: number, maxW: number): string[] {
  const lines: string[] = [];
  let line = '';
  const push = (w: string) => {
    if (width(w, f, s) <= maxW) { line = w; return; }
    // a single word wider than the column: break it between characters (never inside a letter cluster)
    const chars = seg ? Array.from(seg.segment(w), (x) => x.segment) : Array.from(w);
    let part = '';
    for (const ch of chars) { if (width(part + ch, f, s) > maxW && part) { lines.push(part); part = ch; } else part += ch; }
    line = part;
  };
  for (const w of text.split(' ')) {
    if (!line) push(w);
    else if (width(`${line} ${w}`, f, s) <= maxW) line = `${line} ${w}`;
    else { lines.push(line); line = ''; push(w); }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

// ---------- formatting ----------
const OFFSET_MS = env.TZ_OFFSET_MINUTES * 60_000;
const num = (n: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(n);
const taka = (n: number) => `৳${num(n)}`;
const fmtDate = (d: Date) => new Date(d.getTime() + OFFSET_MS).toLocaleDateString('bn-BD-u-nu-latn', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
function qtyText(q: number, unit?: string) {
  const n = Math.round(q * 1000) / 1000;
  if (unit === 'ft') {
    const total = Math.round(q * 12), ft = Math.floor(total / 12), inch = total % 12;
    return ft && inch ? `${ft} ফুট ${inch} ইঞ্চি` : ft ? `${ft} ফুট` : `${inch} ইঞ্চি`;
  }
  if (unit !== 'kg') return `${num(n)} পিস`;
  const kg = Math.floor(n), g = Math.round((n - kg) * 1000);
  return kg && g ? `${kg} কেজি ${g} গ্রাম` : kg ? `${kg} কেজি` : `${g} গ্রাম`;
}

const L = {
  title: 'গ্রাহকের হিসাব বিবরণী', date: 'তারিখ', customer: 'গ্রাহক', phone: 'ফোন', address: 'ঠিকানা',
  opening: 'আগের বাকি', purchased: 'মোট কেনা', paid: 'মোট পরিশোধ', adjust: 'সমন্বয়/ছাড়', due: 'বর্তমান বাকি',
  thDate: 'তারিখ', thDesc: 'বিবরণ', thAmount: 'পরিমাণ', thBalance: 'বাকি',
  sale: 'কেনাকাটা', payment: 'পরিশোধ', adjustment: 'সমন্বয়', discount: 'ছাড়', paidAtSale: 'বিক্রির সময় পরিশোধ',
  empty: 'কোনো লেনদেন নেই।', thanks: 'ধন্যবাদ', page: 'পৃষ্ঠা', more: 'আরও',
};

const INK = rgb(0.06, 0.11, 0.18), MUTED = rgb(0.36, 0.42, 0.5), LINE = rgb(0.84, 0.87, 0.91), HEAD = rgb(0.94, 0.95, 0.97);
const GREEN = rgb(0.09, 0.5, 0.24), AMBER = rgb(0.78, 0.47, 0), AMBER_BG = rgb(1, 0.95, 0.86);

export async function buildStatementPdf(d: StatementData): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const reg = await pdf.embedFont(Buffer.from(HIND_SILIGURI_REGULAR, 'base64'), { subset: true });
  const bold = await pdf.embedFont(Buffer.from(HIND_SILIGURI_SEMIBOLD, 'base64'), { subset: true });
  pdf.setTitle(`${L.title} - ${d.customer.name}`);
  pdf.setCreator(d.store.name);

  const W = 595.28, H = 841.89, M = 40, BOTTOM = 56;
  const colDate = M, colDesc = M + 78, colAmtR = W - M - 92, colBalR = W - M;
  const descW = colAmtR - 84 - colDesc;
  let page = pdf.addPage([W, H]);
  let y = H - M;

  // ----- header -----
  draw(page, d.store.name, M, y - 14, bold, 18);
  const sub = [d.store.phone, d.store.address].filter(Boolean).join('  ·  ');
  if (sub) draw(page, sub, M, y - 30, reg, 9.5, MUTED);
  drawRight(page, `${L.date}: ${fmtDate(new Date())}`, W - M, y - 12, reg, 9.5, MUTED);
  y -= 48;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.2, color: INK });
  y -= 24;
  draw(page, L.title, M, y, bold, 15);
  y -= 24;

  // ----- customer -----
  draw(page, `${L.customer}: `, M, y, reg, 11, MUTED);
  draw(page, d.customer.name, M + width(`${L.customer}: `, reg, 11), y, bold, 12);
  y -= 16;
  if (d.customer.phone) { draw(page, `${L.phone}: ${d.customer.phone}`, M, y, reg, 10, MUTED); y -= 14; }
  if (d.customer.address) { for (const ln of wrap(`${L.address}: ${d.customer.address}`, reg, 10, W - 2 * M)) { draw(page, ln, M, y, reg, 10, MUTED); y -= 14; } }
  y -= 8;

  // ----- summary boxes -----
  const boxes: { label: string; value: string; hot?: boolean }[] = [];
  if (d.summary.opening) boxes.push({ label: L.opening, value: taka(d.summary.opening) });
  boxes.push({ label: L.purchased, value: taka(d.summary.purchased) }, { label: L.paid, value: taka(d.summary.paid) });
  if (d.summary.adjustments) boxes.push({ label: L.adjust, value: `${d.summary.adjustments < 0 ? '−' : '+'}${taka(Math.abs(d.summary.adjustments))}` });
  boxes.push({ label: L.due, value: taka(d.customer.dueBalance), hot: d.customer.dueBalance > 0 });
  const gap = 8, bw = (W - 2 * M - gap * (boxes.length - 1)) / boxes.length, bh = 46;
  boxes.forEach((b, i) => {
    const x = M + i * (bw + gap);
    page.drawRectangle({ x, y: y - bh, width: bw, height: bh, color: b.hot ? AMBER_BG : HEAD, borderColor: b.hot ? AMBER : LINE, borderWidth: 0.8 });
    draw(page, b.label, x + 8, y - 15, reg, 9, MUTED);
    draw(page, b.value, x + 8, y - 36, bold, 13, b.hot ? AMBER : INK);
  });
  y -= bh + 22;

  // ----- table -----
  const header = () => {
    page.drawRectangle({ x: M, y: y - 20, width: W - 2 * M, height: 22, color: HEAD });
    draw(page, L.thDate, colDate + 6, y - 14, bold, 9.5, MUTED);
    draw(page, L.thDesc, colDesc, y - 14, bold, 9.5, MUTED);
    drawRight(page, L.thAmount, colAmtR, y - 14, bold, 9.5, MUTED);
    drawRight(page, L.thBalance, colBalR - 6, y - 14, bold, 9.5, MUTED);
    y -= 26;
  };
  const newPage = () => { page = pdf.addPage([W, H]); y = H - M; header(); };
  header();

  if (d.truncatedTo) { draw(page, `${L.more}: ${d.truncatedTo}`, M + 6, y - 10, reg, 9, MUTED); y -= 18; }
  if (!d.entries.length) draw(page, L.empty, M + 6, y - 12, reg, 11, MUTED);

  for (const e of d.entries) {
    const sale = e.saleId ? d.sales.get(e.saleId) : undefined;
    // description lines: [text, font, size, color]
    const lines: [string, PDFFont, number, ReturnType<typeof rgb>][] = [];
    if (e.type === 'sale') lines.push([`${L.sale}${e.note ? ` · ${e.note}` : ''}`, bold, 10.5, INK]);
    else if (e.type === 'payment') {
      const at = e.note?.startsWith('Paid at ') ? `${L.paidAtSale} (${e.note.slice(8)})` : e.note;
      lines.push([`${L.payment}${at ? ` · ${at}` : ''}`, bold, 10.5, GREEN]);
    } else if (e.type === 'opening') lines.push([L.opening, bold, 10.5, INK]);
    else lines.push([`${L.adjustment}${e.note ? ` · ${e.note === 'Discount' ? L.discount : e.note}` : ''}`, bold, 10.5, INK]);
    if (sale && e.type === 'sale') {
      const shown = sale.items.slice(0, 12);
      for (const it of shown) lines.push([`${it.name} · ${qtyText(it.quantity, it.unit)} × ${taka(it.unitPrice)}`, reg, 8.8, MUTED]);
      if (sale.items.length > shown.length) lines.push([`+ ${sale.items.length - shown.length} ${L.more}`, reg, 8.8, MUTED]);
      if (sale.discount > 0) lines.push([`${L.discount}: ${taka(sale.discount)}`, reg, 8.8, MUTED]);
    }
    const wrapped = lines.flatMap(([t, f, s, c]) => wrap(t, f, s, descW).map((ln) => ({ t: ln, f, s, c })));
    const rowH = wrapped.reduce((h, l) => h + l.s + 3.6, 0) + 10;
    if (y - rowH < BOTTOM) newPage();

    const top = y;
    draw(page, fmtDate(e.createdAt), colDate + 6, top - 15, reg, 9.5);
    let ly = top - 15;
    for (const l of wrapped) { draw(page, l.t, colDesc, ly, l.f, l.s, l.c); ly -= l.s + 3.6; }
    const neg = e.type === 'payment' || e.amount < 0;
    drawRight(page, `${neg ? '−' : '+'}${taka(Math.abs(e.amount))}`, colAmtR, top - 15, bold, 10.5, e.type === 'payment' ? GREEN : INK);
    drawRight(page, taka(e.balanceAfter), colBalR - 6, top - 15, reg, 10.5);
    y -= rowH;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.5, color: LINE });
  }

  // ----- footers (need the final page count) -----
  const pages = pdf.getPages();
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: M, y: 40 }, end: { x: W - M, y: 40 }, thickness: 0.5, color: LINE });
    draw(p, `${L.thanks} — ${d.store.name}`, M, 26, reg, 9, MUTED);
    drawRight(p, `${L.page} ${i + 1} / ${pages.length}`, W - M, 26, reg, 9, MUTED);
  });
  return pdf.save();
}
