'use strict';

/* ============================ 保存領域 ============================ */
const LS = { acc:'ivs.accounts', vmap:'ivs.vendorMap', imap:'ivs.itemMap', own:'ivs.ownNames', csv:'ivs.csvMode' };
const load = (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };

let ACCOUNTS = [];
let vendorMap = load(LS.vmap, {});
let itemMap   = load(LS.imap, {});
let ownNames  = load(LS.own, '');
let csvMode   = load(LS.csv, 'detail');
let docs = [];
let seq = 0;

/* 会計基準では 水道光熱費・保険料・賃借料・雑費 が事業費と事務費の双方にあるため、
   科目名だけでは一意にならない。内部では「中区分／小区分」を識別子として扱う。 */
const accId = a => a.g + '／' + a.n;
const UNCLASSIFIED = '未分類／（未分類）';

function loadAccounts() {
  const stored = load(LS.acc, null);
  ACCOUNTS = DEFAULT_ACCOUNTS.map(a => {
    const id = accId(a);
    return { id: id, g: a.g, n: a.n, k: (stored && Array.isArray(stored[id])) ? stored[id] : a.k.slice() };
  });
}
function saveAccounts() {
  const o = {}; ACCOUNTS.forEach(a => { o[a.id] = a.k; }); save(LS.acc, o);
}
loadAccounts();

const accOf    = id => ACCOUNTS.find(a => a.id === id) || null;
const accGroup = id => (accOf(id) || {}).g || '';
const accName  = id => (accOf(id) || {}).n || '';

/* ============================ 文字の下ごしらえ ============================ */
/* PDFの文字レイヤーには、常用漢字ではなく「部首」の文字コードが入っていることがある
   （例：用→⽤ U+2F64、食→⾷ U+2FB7）。放置すると品目のキーワード判定が全て外れる。
   康熙部首（U+2F00–）は NFKC で戻るが、CJK部首補助（U+2E80–）は戻らないため対応表を持つ。 */
const RAD_SRC = '⺁⺇⺊⺋⺘⺙⺜⺝⺞⺣⺧⺨⺩⺪⺫⺮⺯⺶⺹⺼⺽⻁⻂⻇⻊⻏⻗⻘⻡⻣⻤⻱';
const RAD_DST = '厂几卜卩手攴日月歹火牛犬玉疋目竹糸羊老肉臼虍衣角足邑雨青首骨鬼亀';

function norm(s) {
  return String(s == null ? '' : s)
    .normalize('NFKC')
    .replace(/[⺀-⻳]/g, c => { const i = RAD_SRC.indexOf(c); return i < 0 ? c : RAD_DST[i]; })
    .replace(/靑/g, '青')
    // 各種ハイフンを半角に揃える。長音符「ー」(U+30FC) は絶対に含めないこと
    .replace(/[－‐‑‒–—―−]/g, '-')
    .replace(/\t+/g, ' ').replace(/ {2,}/g, ' ');
}

// 日付・電話番号・登録番号・税率など、金額と紛らわしい数字を先に取り除く
function stripNoise(s) {
  return norm(s)
    .replace(/[Tt]\d{13}/g, ' ')
    .replace(/(令和|平成|昭和)?\s*(\d{1,4}|元)\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/g, ' ')
    .replace(/\d{4}\s*[/\-.]\s*\d{1,2}\s*[/\-.]\s*\d{1,2}/g, ' ')
    .replace(/\d{1,2}\s*月\s*\d{1,2}\s*日/g, ' ')
    .replace(/\d{2,4}-\d{2,4}-\d{3,4}/g, ' ')
    .replace(/\d{1,2}(?:\.\d)?\s*%/g, ' ')
    .replace(/^\s*\d{1,2}\s*\/\s*\d{1,2}\s+/, ' ')
    .replace(/\s{2,}/g, ' ').trim();
}

/* 桁区切りのカンマは OCR がピリオドと読み違えることが非常に多い（286,880 → 286.880）。
   3桁ちょうど区切りが続く形だけを桁区切りとみなす。1.5kg のような小数はここに該当しない。 */
function parseAmounts(line) {
  const re = /(?:¥|\\)?\s*(\d{1,3}(?:[.,]\d{3})+|\d+)(?:\s*円)?/g;
  const out = []; let m;
  while ((m = re.exec(line))) out.push({ v: Number(m[1].replace(/[.,]/g, '')), i: m.index, e: re.lastIndex });
  return out;
}

// 数字・記号を除いた実質的な文字数
const jpLen = s => String(s || '').replace(/[\s\d,.:：|｜・\-–—*※#()（）\[\]/\\%¥円]/g, '').length;

const CORP_WORDS = ['株式会社','有限会社','合同会社','合資会社','㈱','㈲','(株)','（株）','(有)','（有）',
  '協同組合','農業協同組合','生活協同組合','事業協同組合','医療法人','社会福祉法人','一般社団法人',
  '公益社団法人','一般財団法人','公益財団法人','商店','商会','工務店','薬局'];
const CORP_RE = new RegExp('(' + CORP_WORDS.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')');

const SKIP_LINE = /(合\s*計|小\s*計|総\s*計|請求金額|お支払|ご請求|御請求|消費税|税\s*込|税\s*抜|内\s*税|外\s*税|繰\s*越|前回|入\s*金|振\s*込|口\s*座|銀\s*行|支\s*店|税\s*率|対象額|差\s*引|残\s*高|税\s*額|登録番号|TEL|FAX|〒|御中)/;

/* ============================ 読み取り結果の解釈 ============================ */
// 会社名は「株式会社○○」と「○○株式会社」の両方があるので、前置き・後置きの順に試す
const CORP_PREFIX = new RegExp(CORP_RE.source + '\\s?[^\\s|｜:：,、。]{1,20}');
const CORP_SUFFIX = new RegExp('[^\\s|｜:：,、。〒]{1,20}' + CORP_RE.source);

const ownList = () => String(ownNames || '').split(/[、,]/).map(s => norm(s).trim()).filter(Boolean);

// 「○○ 御中」の宛名＝自分の法人・施設。取引先と取り違えないよう、名前を取り出しておく
function findAddressee(lines) {
  const L = lines.map(l => norm(l).trim());
  for (let i = 0; i < L.length; i++) {
    if (!/御中/.test(L[i])) continue;
    let s = L[i].replace(/御中.*$/, '').trim();
    if (jpLen(s) < 2 && i > 0) s = L[i - 1].trim();
    s = s.replace(/^[\s:：|｜*※・]+/, '').slice(0, 40).trim();
    if (jpLen(s) >= 2) return s;
  }
  return '';
}

function findVendor(lines) {
  const own = ownList();
  const L = lines.map(l => norm(l).trim());

  // 宛名（自分の法人）は「○○ 御中」の行だけでなく、その直前の行にも法人名が来る
  const addressee = new Set();
  L.forEach((l, i) => { if (/御中|様\s*$/.test(l)) { addressee.add(i); addressee.add(i - 1); addressee.add(i - 2); } });
  // 発行元は 〒・TEL・登録番号・振込先 のかたまりの中にある
  const issuerHint = L.map(l => /〒|TEL|FAX|電話|登録番号|振込|振替|口座/i.test(l));

  let best = null;
  L.forEach((line, i) => {
    if (!line || line.length > 80 || addressee.has(i)) return;
    if (own.some(o => o && line.includes(o))) return;
    if (!CORP_RE.test(line)) return;
    let score = 0;
    for (let j = Math.max(0, i - 3); j <= Math.min(L.length - 1, i + 3); j++) if (issuerHint[j]) score += 3;
    if (best === null || score > best.score) best = { i: i, line: line, score: score };
  });
  if (!best) return '';
  const m = best.line.match(CORP_PREFIX) || best.line.match(CORP_SUFFIX);
  return ((m ? m[0] : best.line).replace(/^[\s:：|｜]+|[\s:：|｜]+$/g, '')).slice(0, 40);
}

function ymd(y, m, d) {
  return y + '-' + String(Number(m)).padStart(2, '0') + '-' + String(Number(d)).padStart(2, '0');
}
function findDate(lines) {
  for (const raw of lines) {
    const line = norm(raw);
    let m = line.match(/(令和|平成|昭和)\s*(\d{1,2}|元)\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if (m) {
      const base = m[1] === '令和' ? 2018 : m[1] === '平成' ? 1988 : 1925;
      return ymd(base + (m[2] === '元' ? 1 : Number(m[2])), m[3], m[4]);
    }
    m = line.match(/(\d{4})\s*[年/\-.]\s*(\d{1,2})\s*[月/\-.]\s*(\d{1,2})\s*日?/);
    if (m) { const y = Number(m[1]); if (y >= 2000 && y <= 2100) return ymd(y, m[2], m[3]); }
  }
  return '';
}

function findTotal(lines) {
  let best = null;
  for (const raw of lines) {
    const line = stripNoise(raw);
    if (!/(ご請求金額|御請求金額|請求金額|お支払金額|合計金額|税込合計|今回請求|合\s*計|総\s*計)/.test(line)) continue;
    if (/(消費税|税\s*抜|小\s*計|前回|繰\s*越|入\s*金)/.test(line) && !/(請求金額|合計金額|税\s*込)/.test(line)) continue;
    const a = parseAmounts(line);
    if (!a.length) continue;
    const v = Math.max.apply(null, a.map(x => x.v));
    if (v >= 50 && (best === null || v > best)) best = v;
  }
  return best;
}

function findTax(lines) {
  for (const raw of lines) {
    const line = stripNoise(raw);
    if (!/(消費税|税\s*額)/.test(line)) continue;
    const a = parseAmounts(line);
    if (!a.length) continue;
    const v = Math.max.apply(null, a.map(x => x.v));
    if (v >= 1) return v;
  }
  return null;
}

const UNITS = 'ケース|セット|パック|ロール|本入|個|本|枚|箱|袋|缶|束|台|冊|人|件|回|月|式|kg|ml|L|g|m';
const UNIT_RE = new RegExp('(\\d+(?:\\.\\d+)?)\\s*(' + UNITS + ')');
// 数字と数字のあいだが「空白・単位・記号」だけなら、それは品名ではなく数量／単価／金額の列。
// 縦罫線は OCR が | として読むことが多いので区切り記号に含める
const TAIL_GAP = new RegExp('^[\\s¥\\\\円%.,\\-*/|｜]*(?:' + UNITS + ')?[\\s¥\\\\円%.,\\-*/|｜]*$');

function extractItems(lines) {
  const out = [];
  for (const raw of lines) {
    const line = norm(raw).trim();
    if (line.length < 3 || SKIP_LINE.test(line)) continue;
    const cleaned = stripNoise(line);
    const nums = parseAmounts(cleaned);
    if (!nums.length) continue;

    const amount = nums[nums.length - 1].v;
    if (amount < 50) continue;

    // 末尾から「数量 単位 単価 金額」の並びをたどり、品名がどこで終わるかを決める。
    // これをしないと「A4コピー用紙」の 4 で品名が切れてしまう。
    let cut = nums.length - 1;
    while (cut > 0 && TAIL_GAP.test(cleaned.slice(nums[cut - 1].e, nums[cut].i))) cut--;

    let name = cleaned.slice(0, nums[cut].i).replace(/^[\s\d.,:：|｜・\-*※#]+/, '').trim();
    if (jpLen(name) < 2) {
      const alt = cleaned.replace(/[\d,.¥\\%]+/g, ' ').replace(/ {2,}/g, ' ').trim();
      if (jpLen(alt) < 2) continue;
      name = alt.slice(0, 40);
    }

    const tail = nums.slice(cut);
    let qty = 1, price = null;
    if (tail.length >= 3) {
      const q = tail[tail.length - 3].v, p = tail[tail.length - 2].v;
      if (q > 0 && p > 0 && Math.abs(q * p - amount) <= Math.max(1, amount * 0.02)) { qty = q; price = p; }
    }
    if (price === null && tail.length >= 2) {
      const q = tail[tail.length - 2].v;
      if (q > 0 && q <= 500 && amount % q === 0) { qty = q; price = amount / q; }
    }
    if (price === null) { qty = 1; price = amount; }

    const um = cleaned.slice(nums[cut].i).match(UNIT_RE);
    out.push({ item: name.slice(0, 60), qty: qty, unit: um ? um[2] : '', price: price, amount: amount, note: '' });
  }
  return out;
}

/* ============================ 勘定科目の判定 ============================ */
const vendorKey = v => norm(v).replace(/\s/g, '').slice(0, 24);
const itemKey   = i => norm(i).replace(/[\s\d,.¥\\%()（）\-]/g, '').slice(0, 10);

function classify(vendor, item) {
  const ik = itemKey(item);
  if (ik && itemMap[ik] && accOf(itemMap[ik])) return itemMap[ik];

  const scores = {};
  const hv = norm(vendor), hi = norm(item);
  for (const a of ACCOUNTS) {
    let s = 0;
    for (const k of a.k) {
      if (!k) continue;
      if (hi.includes(k)) s += k.length * 3;
      if (hv.includes(k)) s += k.length * 2;
    }
    if (s) scores[a.id] = s;
  }
  const vk = vendorKey(vendor);
  if (vk && vendorMap[vk] && accOf(vendorMap[vk])) scores[vendorMap[vk]] = (scores[vendorMap[vk]] || 0) + 40;

  let best = UNCLASSIFIED, bs = 0;
  for (const id in scores) if (scores[id] > bs) { bs = scores[id]; best = id; }
  return best;
}

function learn(vendor, item, account) {
  if (!account || account === UNCLASSIFIED) return;
  const vk = vendorKey(vendor), ik = itemKey(item);
  if (vk) { vendorMap[vk] = account; save(LS.vmap, vendorMap); }
  if (ik) { itemMap[ik] = account;  save(LS.imap, itemMap); }
  if (vk || ik) toast('「' + (item || vendor) + '」は次回から ' + accGroup(account) + '／' + accName(account) + ' に仕分けます');
}

/* ============================ 読み込み（PDF / 画像） ============================ */
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';

let _worker = null, _workerPromise = null;
async function getWorker() {
  if (_worker) return _worker;
  if (!_workerPromise) {
    setStatus('日本語の読み取り辞書を準備しています（初回だけ時間がかかります）…');
    _workerPromise = Tesseract.createWorker('jpn', 1, {
      logger: m => { if (m && m.status) setStatus(tessMsg(m)); }
    }).then(async w => {
      // 4 = 単一段組。請求書のように 表＋見出し が混在する紙面では 6（単一ブロック）だと
      // 表の中身がまったく読めない。実測で 4 が最も明細行を拾えた
      await w.setParameters({ preserve_interword_spaces: '1', tessedit_pageseg_mode: '4' });
      _worker = w; return w;
    });
  }
  return _workerPromise;
}
async function releaseWorker() {
  if (_worker) { try { await _worker.terminate(); } catch (e) {} }
  _worker = null; _workerPromise = null;
}
function tessMsg(m) {
  const t = { 'loading tesseract core':'準備中', 'initializing tesseract':'準備中', 'loading language traineddata':'辞書を読み込み中',
    'initializing api':'準備中', 'recognizing text':'文字を読み取り中' }[m.status] || '処理中';
  return t + '… ' + Math.round((m.progress || 0) * 100) + '%';
}

function enhance(canvas) {
  const ctx = canvas.getContext('2d');
  const im = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = im.data, hist = new Uint32Array(256), n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000 | 0;
    d[i] = d[i + 1] = d[i + 2] = g; hist[g]++;
  }
  let lo = 0, hi = 255, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * 0.02) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > n * 0.02) { hi = v; break; } }
  if (hi - lo < 30) { lo = 0; hi = 255; }
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round((v - lo) * 255 / (hi - lo))));
  for (let i = 0; i < d.length; i += 4) { const g = lut[d[i]]; d[i] = d[i + 1] = d[i + 2] = g; }
  ctx.putImageData(im, 0, 0);
}

function thumbOf(canvas) {
  const t = document.createElement('canvas');
  const s = Math.min(1, 260 / canvas.width);
  t.width = Math.max(1, canvas.width * s | 0); t.height = Math.max(1, canvas.height * s | 0);
  t.getContext('2d').drawImage(canvas, 0, 0, t.width, t.height);
  return t.toDataURL('image/jpeg', 0.7);
}

// PDF の文字レイヤーを行に組み立てる（Adobe Scan の OCR 結果はここに入る）
function linesFromTextContent(tc) {
  const rows = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const y = it.transform[5], x = it.transform[4];
    let row = null;
    for (const r of rows) if (Math.abs(r.y - y) <= 3) { row = r; break; }
    if (!row) { row = { y: y, items: [] }; rows.push(row); }
    row.items.push({ x: x, s: it.str, w: it.width || 0 });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map(r => {
    r.items.sort((a, b) => a.x - b.x);
    let out = '', prevEnd = null;
    for (const i of r.items) {
      if (prevEnd !== null && i.x - prevEnd > 3) out += ' ';
      out += i.s; prevEnd = i.x + i.w;
    }
    return out.replace(/\s{2,}/g, ' ').trim();
  }).filter(Boolean);
}

async function renderPdfPage(page, targetWidth) {
  const v1 = page.getViewport({ scale: 1 });
  const scale = Math.min(4, Math.max(1, targetWidth / v1.width));
  const vp = page.getViewport({ scale: scale });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  return c;
}

async function processFile(file, onProgress) {
  const isPdf = /pdf$/i.test(file.type) || /\.pdf$/i.test(file.name);
  if (isPdf) {
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    for (let p = 1; p <= pdf.numPages; p++) {
      onProgress((p - 1) / pdf.numPages, file.name + '（' + p + '/' + pdf.numPages + 'ページ）を読み取り中…');
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      let lines = linesFromTextContent(tc);
      let source = 'text';
      const chars = lines.join('').replace(/\s/g, '').length;

      const view = await renderPdfPage(page, chars >= 30 ? 900 : 2000);
      if (chars < 30) {
        enhance(view);
        const w = await getWorker();
        const r = await w.recognize(view);
        lines = String(r.data.text || '').split('\n').map(s => s.trim()).filter(Boolean);
        source = 'ocr';
      }
      addDoc(file.name + (pdf.numPages > 1 ? '（' + p + '/' + pdf.numPages + 'ページ）' : ''), lines, thumbOf(view), source);
    }
  } else {
    onProgress(0, file.name + ' を読み取り中…');
    const bmp = await createImageBitmap(file);
    const scale = Math.min(3, Math.max(1, 2000 / bmp.width));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const thumb = thumbOf(c);
    enhance(c);
    const w = await getWorker();
    const r = await w.recognize(c);
    const lines = String(r.data.text || '').split('\n').map(s => s.trim()).filter(Boolean);
    addDoc(file.name, lines, thumb, 'ocr');
  }
}

function addDoc(name, lines, thumb, source) {
  const addressee = findAddressee(lines);
  const vendor = findVendor(lines);
  const date = findDate(lines);
  const total = findTotal(lines);
  const tax = findTax(lines);
  let rows = extractItems(lines);

  if (!rows.length) {
    const amt = total || 0;
    rows = [{ item: '', qty: 1, unit: '', price: amt, amount: amt, note: '' }];
  }
  rows.forEach(r => { r.account = classify(vendor, r.item); });

  docs.push({ id: ++seq, name: name, source: source, raw: lines.join('\n'), thumbSrc: thumb,
    addressee: addressee, vendor: vendor, date: date, total: total, tax: tax, rows: rows });
}

/* ============================ 画面 ============================ */
const $  = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const yen = n => (Number(n) || 0).toLocaleString('ja-JP');

function setStatus(t) { $('#status').textContent = t || ''; }
function setProgress(p, t) { $('#bar').style.width = Math.round(Math.max(0, Math.min(1, p)) * 100) + '%'; if (t !== undefined) setStatus(t); }
let toastTimer = null;
function toast(t) {
  const el = $('#toast'); el.textContent = t; el.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('on'), 3200);
}

function accSelect(cur) {
  let h = '<select data-f="account">', g = '';
  for (const a of ACCOUNTS) {
    if (a.g !== g) { if (g) h += '</optgroup>'; h += '<optgroup label="' + esc(a.g) + '">'; g = a.g; }
    h += '<option value="' + esc(a.id) + '"' + (a.id === cur ? ' selected' : '') + '>' + esc(a.n) + '</option>';
  }
  return h + '</optgroup></select>';
}

const rowsSum = d => d.rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);

function diffInfo(d, di) {
  const none = { html: '', warn: false };
  if (d.total === null || d.total === undefined || d.total === '') return none;
  const sum = rowsSum(d), t = Number(d.total) || 0, diff = t - sum;
  if (Math.abs(diff) <= 1) return none;
  // 明細が税抜・請求合計が税込のときは差額が消費税と一致する。これは読み取り漏れではない
  if (d.tax != null && Math.abs(diff - Number(d.tax)) <= 1) {
    return { warn: false, html: '<div class="diff ok">明細は税抜 ' + yen(sum) + ' 円、請求合計は税込 ' + yen(t) +
      ' 円です（差額は消費税 ' + yen(d.tax) + ' 円）。</div>' };
  }
  return { warn: true, html: '<div class="diff">明細の合計 ' + yen(sum) + ' 円が、請求合計 ' + yen(t) + ' 円と ' +
    yen(Math.abs(diff)) + ' 円ちがいます。読み取り漏れがないかご確認ください。' +
    '<button class="mini" data-a="fixdiff" data-d="' + di + '">差額を1行として追加</button></div>' };
}

function docHtml(d, di) {
  const dh = diffInfo(d, di);
  let h = '<div class="doc' + (dh.warn ? ' warn' : '') + '" data-d="' + di + '">';
  h += '<div class="dochd">';
  h += '<img src="' + d.thumbSrc + '" alt="" data-a="zoom">';
  h += '<div class="info"><p class="fname">' + esc(d.name) +
       '<span class="src ' + (d.source === 'text' ? 'txt">PDFの文字情報から読み取り' : 'ocr">画像から文字認識') + '</span></p>';
  h += '<div class="kv"><label>取引先</label><input type="text" data-f="vendor" style="width:250px" value="' + esc(d.vendor) + '">' +
       '<label>請求日</label><input type="text" data-f="date" style="width:125px" placeholder="2026-07-31" value="' + esc(d.date) + '"></div>';
  h += '<div class="kv"><label>請求合計</label><input type="text" data-f="total" style="width:120px;text-align:right" value="' + (d.total == null ? '' : d.total) + '">' +
       '<label>うち消費税</label><input type="text" data-f="tax" style="width:110px;text-align:right" value="' + (d.tax == null ? '' : d.tax) + '"></div>';
  if (d.addressee && !ownList().some(o => d.addressee.includes(o))) {
    h += '<div class="kv"><label>宛名</label><span style="font-size:13px">' + esc(d.addressee) + ' 御中</span>' +
         '<button class="mini" data-a="own">これは自分の法人・施設です</button></div>';
  }
  h += '</div></div>';
  h += '<div class="diffwrap">' + dh.html + '</div>';

  h += '<div style="overflow-x:auto"><table class="items"><thead><tr>' +
       '<th style="width:1%">中区分</th><th style="min-width:165px">勘定科目（小区分）</th><th style="min-width:190px">内容・品目</th>' +
       '<th style="width:74px">数量</th><th style="width:58px">単位</th>' +
       '<th style="width:96px">単価</th><th style="width:110px">金額</th>' +
       '<th style="min-width:110px">備考</th><th></th></tr></thead><tbody>';
  d.rows.forEach((r, ri) => {
    h += '<tr data-r="' + ri + '">' +
      '<td class="gp">' + esc(accGroup(r.account)) + '</td>' +
      '<td>' + accSelect(r.account) + '</td>' +
      '<td><input type="text" data-f="item" value="' + esc(r.item) + '"></td>' +
      '<td><input type="text" class="num" data-f="qty" value="' + esc(r.qty) + '"></td>' +
      '<td><input type="text" data-f="unit" value="' + esc(r.unit) + '"></td>' +
      '<td><input type="text" class="num" data-f="price" value="' + esc(r.price) + '"></td>' +
      '<td><input type="text" class="num" data-f="amount" value="' + esc(r.amount) + '"></td>' +
      '<td><input type="text" data-f="note" value="' + esc(r.note) + '"></td>' +
      '<td class="act"><button data-a="delrow" title="この行を消す">×</button></td></tr>';
  });
  h += '</tbody></table></div>';
  h += '<div class="docft">' +
       '<button class="mini" data-a="addrow">＋ 行を追加</button>' +
       '<button class="mini" data-a="reclass">取引先から科目を再判定</button>' +
       '<button class="mini" data-a="raw">読み取った文字を見る</button>' +
       '<button class="mini" data-a="deldoc">この請求書を消す</button></div>';
  h += '<pre class="raw">' + esc(d.raw) + '</pre>';
  return h + '</div>';
}

function render() {
  const box = $('#docs');
  if (!docs.length) {
    box.innerHTML = '<div class="empty">まだ読み込まれていません。</div>';
    $('#sticky').style.display = 'none';
    return;
  }
  box.innerHTML = docs.map(docHtml).join('');
  $('#sticky').style.display = 'flex';
  updateGrand();
}

function updateGrand() {
  const n = docs.reduce((s, d) => s + d.rows.length, 0);
  const t = docs.reduce((s, d) => s + rowsSum(d), 0);
  $('#grand').textContent = '請求書 ' + docs.length + '件 ／ 明細 ' + n + '行 ／ 合計 ' + yen(t) + ' 円';
}

function refreshDiff(di) {
  const el = document.querySelector('.doc[data-d="' + di + '"]');
  if (!el) return;
  const dh = diffInfo(docs[di], di);
  el.querySelector('.diffwrap').innerHTML = dh.html;
  el.classList.toggle('warn', dh.warn);
  updateGrand();
}

/* ---- 表の編集 ---- */
$('#docs').addEventListener('input', e => {
  const inp = e.target.closest('input,select'); if (!inp) return;
  const f = inp.dataset.f; if (!f) return;
  const docEl = inp.closest('.doc'); const di = Number(docEl.dataset.d); const d = docs[di];
  const tr = inp.closest('tr');

  if (!tr) {
    if (f === 'total' || f === 'tax') { const v = inp.value.replace(/[^\d]/g, ''); d[f] = v === '' ? null : Number(v); refreshDiff(di); }
    else d[f] = inp.value;
    return;
  }
  const r = d.rows[Number(tr.dataset.r)];
  if (f === 'qty' || f === 'price' || f === 'amount') {
    const v = inp.value.replace(/[^\d.]/g, '');
    r[f] = v === '' ? 0 : Number(v);
    if (f !== 'amount') {
      r.amount = Math.round((Number(r.qty) || 0) * (Number(r.price) || 0));
      tr.querySelector('[data-f="amount"]').value = r.amount;
    }
    refreshDiff(di);
  } else r[f] = inp.value;
});

$('#docs').addEventListener('change', e => {
  const sel = e.target.closest('select[data-f="account"]'); if (!sel) return;
  const docEl = sel.closest('.doc'); const d = docs[Number(docEl.dataset.d)];
  const tr = sel.closest('tr'); const r = d.rows[Number(tr.dataset.r)];
  r.account = sel.value;
  tr.querySelector('td.gp').textContent = accGroup(r.account);
  learn(d.vendor, r.item, r.account);
});

$('#docs').addEventListener('click', e => {
  const btn = e.target.closest('[data-a]'); if (!btn) return;
  const a = btn.dataset.a;
  const docEl = btn.closest('.doc'); const di = Number(docEl.dataset.d); const d = docs[di];

  if (a === 'zoom') { $('#modalimg').src = d.thumbSrc; $('#modal').classList.add('on'); return; }
  if (a === 'own') {
    ownNames = (ownNames ? ownNames + '、' : '') + d.addressee;
    save(LS.own, ownNames); $('#ownname').value = ownNames;
    docs.forEach(x => { if (x.addressee && x.vendor && x.addressee.includes(x.vendor)) x.vendor = findVendor(x.raw.split('\n')); });
    render(); toast('「' + d.addressee + '」を自分の法人・施設として登録しました');
    return;
  }
  if (a === 'raw') { docEl.querySelector('.raw').classList.toggle('on'); return; }
  if (a === 'deldoc') { docs.splice(di, 1); render(); return; }
  if (a === 'addrow') { d.rows.push({ item:'', qty:1, unit:'', price:0, amount:0, note:'', account:UNCLASSIFIED }); render(); return; }
  if (a === 'delrow') { d.rows.splice(Number(btn.closest('tr').dataset.r), 1); if (!d.rows.length) docs.splice(di, 1); render(); return; }
  if (a === 'reclass') { d.rows.forEach(r => { r.account = classify(d.vendor, r.item); }); render(); toast('取引先「' + (d.vendor || '未設定') + '」で判定し直しました'); return; }
  if (a === 'fixdiff') {
    const diff = (Number(d.total) || 0) - rowsSum(d);
    d.rows.push({ item:'（差額）', qty:1, unit:'', price:diff, amount:diff, note:'', account:classify(d.vendor, '') });
    render(); return;
  }
});

$('#modal').addEventListener('click', () => $('#modal').classList.remove('on'));

/* ---- 読み込み ---- */
const drop = $('#drop');
['dragenter','dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave','drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => { if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files); });
$('#file').addEventListener('change', e => { if (e.target.files.length) handleFiles(e.target.files); e.target.value = ''; });

let busy = false;
async function handleFiles(list) {
  if (busy) { toast('前の読み取りが終わるまでお待ちください'); return; }
  busy = true;
  const files = Array.prototype.slice.call(list);
  let done = 0;
  for (const f of files) {
    try {
      await processFile(f, (p, msg) => setProgress((done + p) / files.length, msg));
    } catch (err) {
      console.error(err);
      toast(f.name + ' を読み取れませんでした');
    }
    done++; setProgress(done / files.length);
    render();
  }
  await releaseWorker();
  setProgress(1, '読み取りが終わりました。金額と勘定科目をご確認ください。');
  setTimeout(() => setProgress(0, ''), 4000);
  busy = false;
}

/* ---- CSV ---- */
const csvCell = v => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

function buildCsv() {
  const lines = [];
  if (csvMode === 'sum') {
    lines.push(['日付','取引先','中区分','勘定科目','内容','金額','うち消費税','備考','元ファイル'].join(','));
    for (const d of docs) {
      const cnt = {};
      d.rows.forEach(r => { cnt[r.account] = (cnt[r.account] || 0) + (Number(r.amount) || 0); });
      let top = UNCLASSIFIED, bs = -1;
      for (const k in cnt) if (cnt[k] > bs) { bs = cnt[k]; top = k; }
      const first = d.rows[0] ? d.rows[0].item : '';
      const label = d.rows.length > 1 ? first + ' 他' + (d.rows.length - 1) + '件' : first;
      const amt = (d.total == null || d.total === '') ? rowsSum(d) : d.total;
      lines.push([d.date, d.vendor, accGroup(top), accName(top), label, amt, d.tax == null ? '' : d.tax, '', d.name].map(csvCell).join(','));
    }
  } else {
    lines.push(['日付','取引先','中区分','勘定科目','内容・品目','数量','単位','単価','金額','備考','元ファイル'].join(','));
    for (const d of docs) for (const r of d.rows) {
      lines.push([d.date, d.vendor, accGroup(r.account), accName(r.account), r.item, r.qty, r.unit, r.price, r.amount, r.note, d.name].map(csvCell).join(','));
    }
  }
  return lines.join('\r\n') + '\r\n';
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const stamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');

$('#btn-csv-utf').addEventListener('click', () => {
  if (!docs.length) return;
  download(new Blob(['﻿' + buildCsv()], { type: 'text/csv' }), '請求書仕分け_' + stamp() + '.csv');
});
$('#btn-csv-sjis').addEventListener('click', () => {
  if (!docs.length) return;
  const u8 = new Uint8Array(Encoding.convert(Encoding.stringToCode(buildCsv()), { to: 'SJIS', from: 'UNICODE' }));
  download(new Blob([u8], { type: 'text/csv' }), '請求書仕分け_' + stamp() + '_sjis.csv');
});
$('#btn-clear').addEventListener('click', () => {
  if (docs.length && confirm('読み取った請求書をすべて消します。よろしいですか？')) { docs = []; render(); }
});

/* ---- ②仕分けルール ---- */
function renderLearned() {
  const box = $('#learned');
  const vs = Object.keys(vendorMap), is = Object.keys(itemMap);
  if (!vs.length && !is.length) { box.innerHTML = '<div class="empty">まだ何も覚えていません。</div>'; return; }
  const label = id => accOf(id) ? accGroup(id) + '／' + accName(id) : '（削除された科目）';
  let h = '<div style="overflow-x:auto"><table class="rules"><tbody>';
  vs.forEach(k => { h += '<tr><td class="gp">取引先</td><td class="nm">' + esc(k) + '</td><td>' + esc(label(vendorMap[k])) +
    '</td><td style="width:1%"><button class="mini" data-lk="v" data-k="' + esc(k) + '">忘れる</button></td></tr>'; });
  is.forEach(k => { h += '<tr><td class="gp">品目</td><td class="nm">' + esc(k) + '</td><td>' + esc(label(itemMap[k])) +
    '</td><td style="width:1%"><button class="mini" data-lk="i" data-k="' + esc(k) + '">忘れる</button></td></tr>'; });
  box.innerHTML = h + '</tbody></table></div>';
}
$('#learned').addEventListener('click', e => {
  const b = e.target.closest('[data-lk]'); if (!b) return;
  if (b.dataset.lk === 'v') { delete vendorMap[b.dataset.k]; save(LS.vmap, vendorMap); }
  else { delete itemMap[b.dataset.k]; save(LS.imap, itemMap); }
  renderLearned();
});

function renderRules() {
  $('#rules').innerHTML = ACCOUNTS.map((a, i) =>
    '<tr><td class="gp">' + esc(a.g) + '</td><td class="nm">' + esc(a.n) + '</td>' +
    '<td><input type="text" data-ri="' + i + '" value="' + esc(a.k.join('、')) + '"></td></tr>').join('');
}
$('#rules').addEventListener('input', e => {
  const inp = e.target.closest('input[data-ri]'); if (!inp) return;
  ACCOUNTS[Number(inp.dataset.ri)].k = inp.value.split(/[、,]/).map(s => s.trim()).filter(Boolean);
  saveAccounts();
});
$('#btn-rule-reset').addEventListener('click', () => {
  if (!confirm('キーワードを初期状態に戻します。よろしいですか？')) return;
  localStorage.removeItem(LS.acc); loadAccounts(); renderRules(); toast('初期状態に戻しました');
});

/* ---- ③設定 ---- */
$('#ownname').value = ownNames;
$('#ownname').addEventListener('input', e => { ownNames = e.target.value; save(LS.own, ownNames); });
document.querySelectorAll('input[name=csvmode]').forEach(r => {
  r.checked = (r.value === csvMode);
  r.addEventListener('change', () => { if (r.checked) { csvMode = r.value; save(LS.csv, csvMode); } });
});
$('#btn-export').addEventListener('click', () => {
  const data = { version:2, accounts:ACCOUNTS.reduce((o,a)=>(o[a.id]=a.k,o), {}), vendorMap, itemMap, ownNames, csvMode };
  download(new Blob([JSON.stringify(data, null, 2)], { type:'application/json' }), '請求書仕分け_設定_' + stamp() + '.json');
});
$('#import').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    if (j.accounts) save(LS.acc, j.accounts);
    if (j.vendorMap) { vendorMap = j.vendorMap; save(LS.vmap, vendorMap); }
    if (j.itemMap) { itemMap = j.itemMap; save(LS.imap, itemMap); }
    if (typeof j.ownNames === 'string') { ownNames = j.ownNames; save(LS.own, ownNames); $('#ownname').value = ownNames; }
    if (j.csvMode) { csvMode = j.csvMode; save(LS.csv, csvMode); document.querySelectorAll('input[name=csvmode]').forEach(r => r.checked = (r.value === csvMode)); }
    loadAccounts(); renderRules(); renderLearned(); toast('設定を読み込みました');
  } catch (err) { alert('設定ファイルを読み込めませんでした。'); }
  e.target.value = '';
});
$('#btn-reset-all').addEventListener('click', () => {
  if (!confirm('覚えた取引先・キーワード・設定をすべて消します。よろしいですか？')) return;
  Object.keys(LS).forEach(k => localStorage.removeItem(LS[k]));
  vendorMap = {}; itemMap = {}; ownNames = ''; csvMode = 'detail';
  $('#ownname').value = ''; loadAccounts(); renderRules(); renderLearned();
  document.querySelectorAll('input[name=csvmode]').forEach(r => r.checked = (r.value === 'detail'));
  toast('保存データを消しました');
});

/* ---- タブ ---- */
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('section').forEach(s => s.classList.toggle('on', s.id === 's-' + b.dataset.t));
  if (b.dataset.t === 'rule') { renderRules(); renderLearned(); }
}));

render();
