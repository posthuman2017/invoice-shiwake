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

/* OCR は罫線・網掛け・印影のふちを、ありもしない記号や外国語の文字として読む。
   これが品目欄の「文字化け」の正体なので、請求書に出てくる字だけを残して捨てる。
   （PDFの文字レイヤーは元から正しいので、この処理は画像認識の結果にだけ掛ける） */
const GARBLE_RE = new RegExp('[^' +
  '\\u3040-\\u30FF' +          // ひらがな・カタカナ
  '\\u3005\\u3006\\u30FC' +    // 々〆ー
  '\\u4E00-\\u9FFF' +          // 漢字
  '\\uFF66-\\uFF9F' +          // 半角カナ
  '0-9A-Za-z' +
  ' .,:：;/／\\-+*%¥\\\\()（）\\[\\]「」『』【】|｜@#&=~\'"、。・×℡°' +
  ']', 'g');

function deGarble(s) {
  return String(s == null ? '' : s)
    .replace(GARBLE_RE, ' ')
    .replace(/ {2,}/g, ' ').trim();
}

// 数字のあいだの空白を詰める（枠付きの金額欄は「2 8 6, 8 8 0」のように読まれる）
const despace = s => String(s || '').replace(/(\d)[ ]+(?=[\d,.])/g, '$1');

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
  while ((m = re.exec(line))) {
    const digits = m[1].replace(/[.,]/g, '');
    // 11桁以上は金額ではない。登録番号・電話番号・口座番号の読み崩れ
    if (digits.length > 10) continue;
    out.push({ v: Number(digits), i: m.index, e: re.lastIndex });
  }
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
    // 文字認識では「株式 会社」のように途中で切れることがある。そのままで見つからなければ空白を詰める
    const flat = CORP_RE.test(line) ? line : line.replace(/[ 　]/g, '');
    if (!CORP_RE.test(flat)) return;
    let score = 0;
    for (let j = Math.max(0, i - 3); j <= Math.min(L.length - 1, i + 3); j++) if (issuerHint[j]) score += 3;
    if (best === null || score > best.score) best = { i: i, line: flat, score: score };
  });
  if (!best) return vendorFromBank(L, own);
  const m = best.line.match(CORP_PREFIX) || best.line.match(CORP_SUFFIX);
  return ((m ? m[0] : best.line).replace(/^[\s:：|｜]+|[\s:：|｜]+$/g, '')).slice(0, 40);
}

/* 社名に押印が重なっているなど、法人名がどうしても読めないとき。
   振込先の口座名義は必ず発行元なので、カタカナのままでも取引先として使える。 */
function vendorFromBank(L, own) {
  for (const line of L) {
    if (!/(振込|振替|口座|名義)/.test(line)) continue;
    const m = line.match(/((?:[（(]?[カヵコシ][）)])?\s*[ァ-ヴー・]{3,30})\s*$/);
    if (!m) continue;
    const s = m[1].replace(/\s+/g, ' ').trim();
    if (s && !own.some(o => o && s.includes(o))) return s.slice(0, 40);
  }
  return '';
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

/* 「合計」は OCR が崩しやすい（台計・合肘・슴計 など）ので、字形の近いものまで拾う。
   ¥マーク・「円」だけが手掛かりのこともあるため、段階的にゆるめて探す。 */
const TOTAL_WORD = /(ご請求|御請求|お請求|請求金額|請求額|お支払|御支払|支払金額|[合台会슴][\s]*[計計肘][金額]*|総[\s]*[計額]|税込|今回|差引|TOTAL|Total)/;
const TOTAL_NG   = /(小[\s]*計|前回|繰[\s]*越|入[\s]*金|御入金|税[\s]*抜|消費税|税[\s]*率|対象|残[\s]*高)/;
const TOTAL_OK   = /(請求金額|請求額|合計金額|お支払|御支払|税[\s]*込)/;

const maxAmount = line => { const a = parseAmounts(line); return a.length ? Math.max.apply(null, a.map(x => x.v)) : null; };

function findTotal(lines) {
  const L = lines.map(stripNoise);

  // ① 「ご請求金額 286,880円」のように、見出しと金額が同じ行にある
  let best = null;
  L.forEach(line => {
    if (!TOTAL_WORD.test(line) || (TOTAL_NG.test(line) && !TOTAL_OK.test(line))) return;
    const v = maxAmount(despace(line));
    if (v !== null && v >= 50 && (best === null || v > best)) best = v;
  });
  if (best !== null) return { v: best, guess: false };

  // ② 見出しだけの行。金額は右や下のセルにあり、別の行として読まれている
  for (let i = 0; i < L.length; i++) {
    if (!TOTAL_WORD.test(L[i]) || (TOTAL_NG.test(L[i]) && !TOTAL_OK.test(L[i]))) continue;
    for (let j = i + 1; j <= Math.min(L.length - 1, i + 2); j++) {
      const v = maxAmount(despace(L[j]));
      if (v !== null && v >= 50) return { v: v, guess: true };
    }
  }

  // ③ 見出しが読めなかった場合。¥や「円」が付いた金額のうち、いちばん大きいもの
  let mark = null;
  L.forEach(line => {
    if (!/[¥\\]|円/.test(line)) return;
    const v = maxAmount(despace(line));
    if (v !== null && v >= 100 && (mark === null || v > mark)) mark = v;
  });
  if (mark !== null) return { v: mark, guess: true };

  return { v: null, guess: false };
}

function findTax(lines) {
  for (const raw of lines) {
    const line = stripNoise(raw);
    if (!/(消費税|税[\s]*額)/.test(line)) continue;
    const v = maxAmount(despace(line));
    if (v !== null && v >= 1) return v;
  }
  return null;
}

const UNITS = 'ケース|セット|パック|ロール|本入|個|本|枚|箱|袋|缶|束|台|冊|人|件|回|月|式|kg|ml|L|g|m';
const UNIT_RE = new RegExp('(\\d+(?:\\.\\d+)?)\\s*(' + UNITS + ')');
// 数字と数字のあいだが「空白・単位・記号」だけなら、それは品名ではなく数量／単価／金額の列。
// 縦罫線は OCR が | として読むことが多いので区切り記号に含める
const TAIL_GAP = new RegExp('^[\\s¥\\\\円%.,\\-*/|｜]*(?:' + UNITS + ')?[\\s¥\\\\円%.,\\-*/|｜]*$');

// loose = 1行も拾えなかったときの再挑戦。金額の下限を下げ、品名が読めなくても行を残す
function extractItems(lines, loose) {
  const out = [];
  const minAmount = loose ? 1 : 50;
  for (const raw of lines) {
    const line = norm(raw).trim();
    if (line.length < 3 || SKIP_LINE.test(line)) continue;
    const cleaned = stripNoise(line);
    const nums = parseAmounts(cleaned);
    if (!nums.length) continue;

    const amount = nums[nums.length - 1].v;
    if (amount < minAmount) continue;

    // 末尾から「数量 単位 単価 金額」の並びをたどり、品名がどこで終わるかを決める。
    // これをしないと「A4コピー用紙」の 4 で品名が切れてしまう。
    let cut = nums.length - 1;
    while (cut > 0 && TAIL_GAP.test(cleaned.slice(nums[cut - 1].e, nums[cut].i))) cut--;

    let name = cleaned.slice(0, nums[cut].i).replace(/^[\s\d.,:：|｜・\-*※#]+/, '').trim();
    let unsure = false;
    if (jpLen(name) < 2) {
      // 品名の途中に数字（規格・入数）があると切り出しに失敗する。数字を抜いて拾い直す
      const alt = cleaned.replace(/[\d,.¥\\%]+/g, ' ').replace(/[|｜]/g, ' ').replace(/ {2,}/g, ' ').trim();
      if (jpLen(alt) >= 2) name = alt.slice(0, 40);
      else if (loose) { name = ''; unsure = true; }
      else continue;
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
    out.push({ item: name.slice(0, 60), qty: qty, unit: um ? um[2] : '', price: price, amount: amount,
      note: unsure ? '品名が読み取れませんでした' : '', unsure: unsure });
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
  /* 1枚の請求書でも、明細ごとに勘定科目が変わるのが普通（食材と日用品が同じ納品書に載る等）。
     取引先の記憶を強く効かせると全行が同じ科目に塗りつぶされてしまうため、
     品目のキーワードが当たっているときは同点の決め手程度、
     何も当たらなかったときだけ受け皿として強く効かせる。 */
  const vk = vendorKey(vendor);
  if (vk && vendorMap[vk] && accOf(vendorMap[vk])) {
    const hasKeyword = Object.keys(scores).length > 0;
    scores[vendorMap[vk]] = (scores[vendorMap[vk]] || 0) + (hasKeyword ? 6 : 40);
  }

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
      await w.setParameters({ preserve_interword_spaces: '1' });
      _worker = w; return w;
    });
  }
  return _workerPromise;
}

/* Tesseract は日本語を細かく区切って返すため、そのままつなぐと
   「消費 税」「合 計」「業務 用 冷凍 食品」のように紙面にない空白が入り、
   勘定科目のキーワードも合計欄の見出しも一致しなくなる。
   単語の位置が分かるときは字の高さと比べた隙間の広さで、分からないときは
   前後が日本語かどうかで、空白を入れるかを決める。 */
const deSpaceJp = s => String(s == null ? '' : s).replace(/([^\x00-\x7F])[ ]+(?=[^\x00-\x7F])/g, '$1');

function joinWords(ws) {
  let out = '', prev = null;
  for (const w of ws) {
    if (prev && out && w.t) {
      const a = out.charAt(out.length - 1), b = w.t.charAt(0);
      const ascii = c => c.charCodeAt(0) < 128;
      let sp;
      if (/\d/.test(a) && /\d/.test(b)) sp = true;   // 隣の桁とくっつけて巨大な金額を作らない
      else if (w.bb && prev.bb) {
        const h = Math.max(1, prev.bb.y1 - prev.bb.y0);
        // 日本語は字と字の間が詰まっている。全角1字分ほど空いていなければ本当の空白ではない
        sp = (w.bb.x0 - prev.bb.x1) > h * ((ascii(a) || ascii(b)) ? 0.40 : 0.70);
      } else sp = ascii(a) || ascii(b);
      if (sp) out += ' ';
    }
    out += w.t; prev = w;
  }
  return out;
}

/* あわせて、確信度が低いうえに日本語でも数字でもない断片を捨てる。
   罫線・印影・かすれを文字と誤読したものがここで落ち、品目欄の文字化けが減る。 */
function linesFromWords(data) {
  const out = [];
  const blocks = data && data.blocks;
  if (!Array.isArray(blocks) || !blocks.length) return null;
  for (const b of blocks) for (const p of (b.paragraphs || [])) for (const ln of (p.lines || [])) {
    const keep = [];
    for (const wd of (ln.words || [])) {
      const t = String(wd.text == null ? '' : wd.text).trim();
      if (!t) continue;
      const c = Number(wd.confidence);
      if (isFinite(c)) {
        if (c < 30) continue;
        if (c < 60 && !/[ぁ-んァ-ヶ一-龯0-9]/.test(t)) continue;
      }
      keep.push({ t: t, bb: wd.bbox });
    }
    const s = deGarble(joinWords(keep));
    if (s) out.push(s);
  }
  return out.length ? out : null;
}

const splitLines = t => String(t == null ? '' : t).split('\n').map(s => deGarble(deSpaceJp(s))).filter(Boolean);

// 読み取り結果の良し悪しを、明細が何行取れたか・請求合計が読めたかで比べる
function scoreLines(lines) {
  return extractItems(lines).length * 10 + (findTotal(lines).v !== null ? 6 : 0)
       + Math.min(20, lines.join('').replace(/[^ぁ-んァ-ヶ一-龯]/g, '').length / 20);
}

async function ocrLines(canvas, onNote) {
  const w = await getWorker();
  // 4 = 単一段組。請求書のように 表＋見出し が混在する紙面では 6（単一ブロック）だと
  // 表の中身がまったく読めない。実測で 4 が最も明細行を拾えた
  await w.setParameters({ tessedit_pageseg_mode: '4' });
  let r = await w.recognize(canvas, {}, { blocks: true, text: true });
  let best = linesFromWords(r.data) || splitLines(r.data.text);

  // 段組の判定を外すと表が丸ごと読めないことがある。空振りのときだけ組み方を変えて出直す
  if (scoreLines(best) < 12) {
    if (onNote) onNote('読み取り直しています…');
    await w.setParameters({ tessedit_pageseg_mode: '6' });
    const r2 = await w.recognize(canvas, {}, { blocks: true, text: true });
    const alt = linesFromWords(r2.data) || splitLines(r2.data.text);
    if (scoreLines(alt) > scoreLines(best)) best = alt;
    await w.setParameters({ tessedit_pageseg_mode: '4' });
  }
  return best;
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

/* 押印（朱肉）と文字が重なると、そのままでは業者名が読み取れない。
   印影は「明るくて彩度の高い赤」、印刷された文字は「暗くて彩度のない黒」。
   重なった部分は朱肉の下でも暗く濁るため、明るい赤だけを白に飛ばせば文字は残る。 */
// 赤の強さ。黒・灰色の文字は 0 に近く、朱肉は大きくなる
const redness = (r, g, b) => r - (g > b ? g : b);

function dropSeal(d) {
  /* 紙が赤茶けている・全面に色が敷いてある原稿では、消してよい赤が広範囲に及ぶ。
     間引いて先に量を測り、多すぎるときは何もしない（消しすぎるより残すほうが安全）。 */
  let sample = 0, seen = 0;
  for (let i = 0; i < d.length; i += 4 * 37) {
    seen++;
    if (d[i] >= 105 && redness(d[i], d[i + 1], d[i + 2]) >= 14) sample++;
  }
  if (seen && sample / seen > 0.25) return 0;

  let hit = 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    // 暗い画素は文字。印影と重なっていても墨は残る
    if (r < 105) continue;
    // ふちの薄い朱色まで拾えるよう、彩度ではなく赤の強さで見る
    if (redness(r, g, b) < 14) continue;
    d[i] = d[i + 1] = d[i + 2] = 255; hit++;
  }
  return hit;
}

/* ここで白黒2値化（適応的二値化）まで行うと、かえって表の中身が読めなくなる。
   実測：同じ請求書で明細の取得が 7行→1行 に落ちた。Tesseract 側の二値化に任せ、
   ここでは印影の除去と全体のコントラスト補正だけに留める。 */
function enhance(canvas) {
  const ctx = canvas.getContext('2d');
  const im = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = im.data, hist = new Uint32Array(256), n = d.length / 4;

  const sealed = dropSeal(d);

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
  return sealed;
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
      const thumb = thumbOf(view);
      if (chars < 30) {
        enhance(view);
        lines = await ocrLines(view, msg => onProgress((p - 1) / pdf.numPages, msg));
        source = 'ocr';
      }
      addDoc(file.name + (pdf.numPages > 1 ? '（' + p + '/' + pdf.numPages + 'ページ）' : ''), lines, thumb, source);
    }
  } else {
    onProgress(0, file.name + ' を読み取り中…');
    const bmp = await createImageBitmap(file);
    // 元より大きく引き伸ばすと補間のにじみで却って読めなくなる。小さい画像の底上げだけ行う
    const scale = Math.min(3, Math.max(1, 2000 / bmp.width));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const thumb = thumbOf(c);
    const sealed = enhance(c);
    const lines = await ocrLines(c, msg => onProgress(0.5, msg));
    addDoc(file.name, lines, thumb, 'ocr', sealed);
  }
}

function addDoc(name, lines, thumb, source, sealed) {
  const addressee = findAddressee(lines);
  const vendor = findVendor(lines);
  const date = findDate(lines);
  const t = findTotal(lines);
  const tax = findTax(lines);

  let rows = extractItems(lines);
  if (!rows.length) rows = extractItems(lines, true);   // 条件をゆるめて拾い直す

  let total = t.v, totalGuess = t.guess;
  const sum = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  // 合計欄がどうしても読めないときは、明細の合計を入れておく。空欄のまま渡さない
  if (total === null && sum > 0) { total = sum; totalGuess = true; }

  if (!rows.length) {
    const amt = total || 0;
    rows = [{ item: '', qty: 1, unit: '', price: amt, amount: amt, note: '明細を読み取れませんでした', unsure: true }];
  }
  rows.forEach(r => { r.account = classify(vendor, r.item); });

  docs.push({ id: ++seq, name: name, source: source, raw: lines.join('\n'), thumbSrc: thumb, sealed: sealed || 0,
    addressee: addressee, vendor: vendor, date: date, total: total, totalGuess: totalGuess, tax: tax, rows: rows });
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

/* 1枚の請求書のなかで、どの科目にいくら振り分けられたかを見せる。
   明細ごとに科目が違うのが普通なので、科目を直したあとの確認に使う */
function summaryHtml(d) {
  const cnt = {}, ord = [];
  d.rows.forEach(r => {
    if (!(r.account in cnt)) { cnt[r.account] = { n: 0, v: 0 }; ord.push(r.account); }
    cnt[r.account].n++; cnt[r.account].v += Number(r.amount) || 0;
  });
  ord.sort((a, b) => cnt[b].v - cnt[a].v);
  return '<span class="lb">科目別</span>' + ord.map(id =>
    '<span class="chip' + (id === UNCLASSIFIED ? ' un' : '') + '">' + esc(accGroup(id)) + '／' + esc(accName(id)) +
    '<b>' + yen(cnt[id].v) + '円</b><i>' + cnt[id].n + '行</i></span>').join('');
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
  h += '<div class="kv"><label>請求合計</label><input type="text" data-f="total"' + (d.totalGuess ? ' class="guess"' : '') +
       ' style="width:120px;text-align:right" value="' + (d.total == null ? '' : d.total) + '">' +
       '<label>うち消費税</label><input type="text" data-f="tax" style="width:110px;text-align:right" value="' + (d.tax == null ? '' : d.tax) + '">' +
       (d.totalGuess ? '<span class="flag">合計欄を特定できず推定しました。ご確認ください</span>' : '') + '</div>';
  if (d.sealed > 400) h += '<div class="kv"><span class="flag ok">押印を取り除いてから読み取りました</span></div>';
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
      '<td><input type="text" data-f="item"' + (r.unsure ? ' class="unsure" placeholder="読み取れませんでした。入力してください"' : '') +
        ' value="' + esc(r.item) + '"></td>' +
      '<td><input type="text" class="num" data-f="qty" value="' + esc(r.qty) + '"></td>' +
      '<td><input type="text" data-f="unit" value="' + esc(r.unit) + '"></td>' +
      '<td><input type="text" class="num" data-f="price" value="' + esc(r.price) + '"></td>' +
      '<td><input type="text" class="num" data-f="amount" value="' + esc(r.amount) + '"></td>' +
      '<td><input type="text" data-f="note" value="' + esc(r.note) + '"></td>' +
      '<td class="act"><button class="sp" data-a="splitrow" title="この行を2つに分ける（1行に複数の科目が混ざっているとき）">分</button>' +
      '<button data-a="delrow" title="この行を消す">×</button></td></tr>';
  });
  h += '</tbody></table></div>';
  h += '<div class="sumline">' + summaryHtml(d) + '</div>';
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
  el.querySelector('.sumline').innerHTML = summaryHtml(docs[di]);
  updateGrand();
}

/* ---- 表の編集 ---- */
$('#docs').addEventListener('input', e => {
  const inp = e.target.closest('input,select'); if (!inp) return;
  const f = inp.dataset.f; if (!f) return;
  const docEl = inp.closest('.doc'); const di = Number(docEl.dataset.d); const d = docs[di];
  const tr = inp.closest('tr');

  if (!tr) {
    if (f === 'total' || f === 'tax') {
      const v = inp.value.replace(/[^\d]/g, '');
      d[f] = v === '' ? null : Number(v);
      if (f === 'total') { d.totalGuess = false; inp.classList.remove('guess'); }
      refreshDiff(di);
    } else d[f] = inp.value;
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
  } else {
    r[f] = inp.value;
    if (f === 'item' && r.unsure && inp.value.trim()) {
      r.unsure = false; r.note = ''; inp.classList.remove('unsure');
      const ni = tr.querySelector('[data-f="note"]'); if (ni) ni.value = '';
    }
  }
});

$('#docs').addEventListener('change', e => {
  const sel = e.target.closest('select[data-f="account"]'); if (!sel) return;
  const docEl = sel.closest('.doc'); const di = Number(docEl.dataset.d); const d = docs[di];
  const tr = sel.closest('tr'); const r = d.rows[Number(tr.dataset.r)];
  r.account = sel.value;
  tr.querySelector('td.gp').textContent = accGroup(r.account);
  refreshDiff(di);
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
  if (a === 'splitrow') {
    // 1行に複数の科目が混ざっているとき、金額を分けて別の科目を当てられるようにする
    const ri = Number(btn.closest('tr').dataset.r), r = d.rows[ri];
    const half = Math.floor((Number(r.amount) || 0) / 2);
    d.rows.splice(ri + 1, 0, { item: r.item, qty: 1, unit: r.unit, price: (Number(r.amount) || 0) - half,
      amount: (Number(r.amount) || 0) - half, note: r.note, account: r.account });
    r.qty = 1; r.price = half; r.amount = half;
    render();
    toast('金額を半分ずつに分けました。金額と勘定科目をそれぞれ直してください');
    return;
  }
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

/* 表の中身を配列で組み立てる。CSV・貼り付け用・印刷で同じものを使う。
   「勘定科目ごと」は、1枚の請求書に複数の科目があれば科目の数だけ行を作る。 */
function buildTable() {
  const rows = [];
  if (csvMode === 'sum') {
    rows.push(['日付','取引先','中区分','勘定科目','内容','金額','備考','元ファイル']);
    for (const d of docs) {
      const grp = {}, ord = [];
      d.rows.forEach(r => {
        if (!(r.account in grp)) { grp[r.account] = { v: 0, items: [] }; ord.push(r.account); }
        grp[r.account].v += Number(r.amount) || 0;
        if (r.item) grp[r.account].items.push(r.item);
      });
      ord.sort((a, b) => grp[b].v - grp[a].v);
      ord.forEach(id => {
        const it = grp[id].items;
        const label = it.length > 1 ? it[0] + ' 他' + (it.length - 1) + '件' : (it[0] || '');
        rows.push([d.date, d.vendor, accGroup(id), accName(id), label, grp[id].v, '', d.name]);
      });
    }
  } else {
    rows.push(['日付','取引先','中区分','勘定科目','内容・品目','数量','単位','単価','金額','備考','元ファイル']);
    for (const d of docs) for (const r of d.rows) {
      rows.push([d.date, d.vendor, accGroup(r.account), accName(r.account), r.item, r.qty, r.unit, r.price, r.amount, r.note, d.name]);
    }
  }
  return rows;
}

function buildCsv() {
  return buildTable().map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
// Excel や入力表への貼り付け用。タブ区切りならセルごとに分かれて入る
function buildTsv() {
  return buildTable().map(r => r.map(v => String(v == null ? '' : v).replace(/[\t\r\n]/g, ' ')).join('\t')).join('\r\n');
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
/* 会計ソフトにCSVの取り込み口がなくても使えるように、
   ①そのまま貼り付けられる形でクリップボードに入れる ②手入力用に印刷する */
async function copyTable() {
  const t = buildTsv();
  try {
    await navigator.clipboard.writeText(t);
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (!ok) { toast('コピーできませんでした'); return; }
  }
  toast('コピーしました。Excel や入力画面で貼り付け（Ctrl+V）してください');
}
$('#btn-copy').addEventListener('click', () => { if (docs.length) copyTable(); });

function printView() {
  const t = buildTable();
  const acc = {}, ord = [];
  docs.forEach(d => d.rows.forEach(r => {
    if (!(r.account in acc)) { acc[r.account] = 0; ord.push(r.account); }
    acc[r.account] += Number(r.amount) || 0;
  }));
  ord.sort((a, b) => acc[b] - acc[a]);
  const numCol = t[0].map(h => /金額|数量|単価/.test(h));
  const head = '<tr>' + t[0].map(h => '<th>' + esc(h) + '</th>').join('') + '</tr>';
  const body = t.slice(1).map(r => '<tr>' + r.map((c, i) =>
    '<td' + (numCol[i] ? ' class="n"' : '') + '>' + esc(numCol[i] && /金額|単価/.test(t[0][i]) ? yen(c) : c) + '</td>').join('') + '</tr>').join('');
  const tot = ord.map(id => '<tr><td>' + esc(accGroup(id)) + '</td><td>' + esc(accName(id)) +
    '</td><td class="n">' + yen(acc[id]) + ' 円</td></tr>').join('');
  const grand = ord.reduce((s, id) => s + acc[id], 0);
  const w = window.open('', '_blank');
  if (!w) { toast('印刷用の画面を開けませんでした。ポップアップの許可をご確認ください'); return; }
  w.document.write('<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>請求書 仕分け一覧</title><style>' +
    'body{font-family:"Hiragino Sans","Yu Gothic UI","Meiryo",sans-serif;font-size:11px;margin:14mm 10mm;color:#000}' +
    'h1{font-size:15px;margin:0 0 2px}p.sub{margin:0 0 12px;font-size:10px;color:#555}' +
    'h2{font-size:12px;margin:18px 0 4px}' +
    'table{width:100%;border-collapse:collapse;margin-bottom:6px}' +
    'th,td{border:1px solid #999;padding:3px 5px;text-align:left;vertical-align:top}' +
    'th{background:#eee;font-size:10px;white-space:nowrap}td.n{text-align:right;white-space:nowrap}' +
    'table.tot{width:auto;min-width:320px}tfoot td{font-weight:700;background:#f4f4f4}' +
    '@page{size:A4 landscape;margin:10mm}</style></head><body>' +
    '<h1>請求書 仕分け一覧</h1><p class="sub">作成 ' + new Date().toLocaleString('ja-JP') +
    '／請求書 ' + docs.length + '件・明細 ' + (t.length - 1) + '行／勘定科目は社会福祉法人会計基準による' +
    '<br>※ 読み取り結果です。会計処理の前に原本と照合してください。</p>' +
    '<table><thead>' + head + '</thead><tbody>' + body + '</tbody></table>' +
    '<h2>勘定科目別 集計</h2><table class="tot"><thead><tr><th>中区分</th><th>勘定科目</th><th>金額</th></tr></thead><tbody>' + tot +
    '</tbody><tfoot><tr><td colspan="2">合計</td><td class="n">' + yen(grand) + ' 円</td></tr></tfoot></table>' +
    '</body></html>');
  w.document.close();
  setTimeout(() => { try { w.focus(); w.print(); } catch (e) {} }, 300);
}
$('#btn-print').addEventListener('click', () => { if (docs.length) printView(); });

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
