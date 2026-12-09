// diff太大時，依工單內容挑出相關的片段再送給AI。
// 三種訊號加總：1.關鍵字比對(LLM依工單聯想＋工單文字本身) 2.LLM從檔案清單挑出的檔案 3.向量相似度(有設定embedding模型才用)
// LLM與embedding都由呼叫端注入，任何一個失敗都只是少一種訊號，不會讓產生回覆失敗

const DEFAULT_THRESHOLD = 20000; // diff總字數超過這個值才做兩段式篩選，篩選後也以此為上限
const PIECE_MAX = 3000; // 單一片段上限，大檔案切成多段才能只挑相關的部分
const EMBED_MAX_PIECES = 400;
const EMBED_TEXT_MAX = 2000;
const EMBED_BATCH = 32;
const FILE_LIST_MAX = 200;

function splitByLines(text, max) {
  const out = [];
  let buf = '';
  for (const line of text.split(/(?<=\n)/)) {
    if (buf && buf.length + line.length > max) {
      out.push(buf);
      buf = '';
    }
    buf += line.length > max ? line.slice(0, max) + '\n' : line; // 壓縮過的單行檔案
  }
  if (buf) out.push(buf);
  return out;
}

// groups: [{ diff, message }]，一個group是一筆commit(未提交模式只有一個group)
function splitPieces(groups) {
  const pieces = [];
  groups.forEach((group, groupIndex) => {
    for (const fileDiff of (group.diff || '').split(/^(?=diff --git )/m)) {
      if (!fileDiff.trim()) continue;
      const m = /^diff --git a\/(.*?) b\/(.*)$/m.exec(fileDiff);
      const file = m ? m[2].trim() : '';
      const hunkAt = fileDiff.search(/^@@/m);
      let header;
      let hunks;
      if (hunkAt >= 0) {
        header = fileDiff.slice(0, hunkAt);
        hunks = fileDiff.slice(hunkAt).split(/^(?=@@)/m);
      } else {
        // 新檔案(未追蹤)或二進位檔沒有@@，第一行當標頭
        const nl = fileDiff.indexOf('\n') + 1;
        header = fileDiff.slice(0, nl || fileDiff.length);
        hunks = [fileDiff.slice(header.length)];
      }
      for (const hunk of hunks) {
        for (const body of splitByLines(hunk, PIECE_MAX)) {
          pieces.push({ groupIndex, file, header, body, message: group.message || '', order: pieces.length });
        }
      }
      if (!hunks.some(Boolean)) pieces.push({ groupIndex, file, header, body: '', message: group.message || '', order: pieces.length });
    }
  });
  return pieces;
}

// 不靠LLM的基本關鍵字：工單裡出現的英數識別字，加上標題的中文雙字詞(可比對到程式註解與畫面文字)
function basicKeywords(title, text) {
  const words = `${title}\n${text}`.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || [];
  const stop = new Set(['http', 'https', 'www', 'com', 'nbsp', 'div', 'span', 'style', 'br', 'src', 'img', 'the', 'and']);
  const bigrams = [];
  for (const run of title.match(/[一-鿿]+/g) || []) {
    for (let i = 0; i + 2 <= run.length; i++) bigrams.push(run.slice(i, i + 2));
  }
  return [...words.filter((w) => !stop.has(w.toLowerCase())), ...bigrams].slice(0, 60);
}

function keywordScores(pieces, keywords) {
  const terms = [...new Set(keywords.map((k) => String(k).trim().toLowerCase()).filter((k) => k.length >= 2))];
  const docs = pieces.map((p) => ({ file: p.file.toLowerCase(), body: p.body.toLowerCase(), message: p.message.toLowerCase() }));
  const scores = new Array(pieces.length).fill(0);
  for (const term of terms) {
    const hits = docs.map((d) => (d.file.includes(term) ? 3 : 0) + (d.body.includes(term) ? 1 : 0) + (d.message.includes(term) ? 0.3 : 0));
    const df = hits.filter(Boolean).length;
    if (!df) continue;
    const idf = Math.log(1 + pieces.length / df); // 到處都出現的字(例如id、data)權重自然變低
    hits.forEach((h, i) => { scores[i] += h * idf; });
  }
  return scores;
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

// 回傳0~1的相似度分數；片段太多時只算關鍵字分數較高的前幾百個
async function vectorScores(pieces, query, kwScores, embed) {
  const picked = pieces.map((_, i) => i).sort((a, b) => kwScores[b] - kwScores[a]).slice(0, EMBED_MAX_PIECES);
  const inputs = [query, ...picked.map((i) => `${pieces[i].file}\n${pieces[i].body}`)].map((t) => t.slice(0, EMBED_TEXT_MAX));
  const vectors = [];
  for (let i = 0; i < inputs.length; i += EMBED_BATCH) {
    vectors.push(...(await embed(inputs.slice(i, i + EMBED_BATCH))));
  }
  const sims = picked.map((_, i) => cosine(vectors[0], vectors[i + 1]));
  const min = Math.min(...sims);
  const range = Math.max(...sims) - min;
  const scores = new Array(pieces.length).fill(0);
  if (range > 0) picked.forEach((p, i) => { scores[p] = (sims[i] - min) / range; });
  return scores;
}

// 請LLM依工單聯想程式裡可能出現的字，並從實際的檔案清單挑相關檔案
function buildKeywordPrompt(query, files, messages) {
  return `下面是一張工單，以及這次git異動的檔案清單。工單多半用中文描述，程式碼用英文命名，請幫忙找出兩邊的對應。

【工單內容】
${query.slice(0, 3000)}

【commit訊息】
${messages.join('\n').slice(0, 1500) || '(無)'}

【異動檔案】
${files.slice(0, FILE_LIST_MAX).join('\n')}

只回傳JSON，不要其他文字：
{"keywords": ["程式碼中可能出現的英文識別字、資料表或欄位名稱、畫面上的中文詞，10~25個"], "files": ["從上面清單挑出與工單相關的檔案路徑，照抄"]}`;
}

function render(selected) {
  const byGroup = new Map();
  [...selected].sort((a, b) => a.order - b.order).forEach((p) => {
    const list = byGroup.get(p.groupIndex) || [];
    const prev = list[list.length - 1];
    if (prev && prev.file === p.file) prev.text += p.body;
    else list.push({ file: p.file, text: p.header + p.body });
    byGroup.set(p.groupIndex, list);
  });
  return (groupIndex) => (byGroup.get(groupIndex) || []).map((f) => (f.text.endsWith('\n') ? f.text : f.text + '\n')).join('');
}

/**
 * @returns null=diff沒超過上限或完全沒有可用訊號(呼叫端照原本方式處理)；
 *   否則 { diffs: 每個group篩選後的diff, files: 挑中的檔案, totalFiles, usedVector, warnings }
 */
async function filterDiffs({ groups, title, text, askLlm, embed, budget = DEFAULT_THRESHOLD }) {
  if (groups.reduce((sum, g) => sum + (g.diff || '').length, 0) <= budget) return null;
  const pieces = splitPieces(groups);
  const files = [...new Set(pieces.map((p) => p.file))];
  const query = `${title}\n${text}`;
  const warnings = [];

  let keywords = basicKeywords(title, text);
  let llmFiles = new Set();
  try {
    const answer = await askLlm(buildKeywordPrompt(query, files, [...new Set(groups.map((g) => g.message).filter(Boolean))]));
    if (!answer) throw new Error('回傳格式不是JSON');
    if (Array.isArray(answer.keywords)) keywords = keywords.concat(answer.keywords);
    if (Array.isArray(answer.files)) llmFiles = new Set(answer.files.map(String));
  } catch (e) {
    warnings.push(`AI關鍵字聯想失敗：${e.message}`);
  }

  const kw = keywordScores(pieces, keywords);
  const maxKw = Math.max(...kw);
  let vec = null;
  if (embed) {
    try {
      vec = await vectorScores(pieces, query, kw, embed);
    } catch (e) {
      warnings.push(`向量篩選失敗：${e.message}`);
    }
  }

  const scores = pieces.map((p, i) => (maxKw ? kw[i] / maxKw : 0) + (llmFiles.has(p.file) ? 1 : 0) + (vec ? vec[i] : 0));
  const max = Math.max(...scores);
  if (!max) return null;

  // 依分數由高到低放入，分數太低的寧可不放，避免無關內容干擾AI
  const selected = [];
  const seenHeaders = new Set();
  let used = 0;
  for (const i of pieces.map((_, n) => n).sort((a, b) => scores[b] - scores[a])) {
    if (scores[i] < max * 0.25) break;
    const p = pieces[i];
    const key = `${p.groupIndex}\n${p.file}`;
    const size = p.body.length + (seenHeaders.has(key) ? 0 : p.header.length);
    if (used + size > budget) continue;
    seenHeaders.add(key);
    selected.push(p);
    used += size;
  }

  const diffOf = render(selected);
  return {
    diffs: groups.map((_, i) => diffOf(i)),
    files: [...new Set(selected.map((p) => p.file))],
    totalFiles: files.length,
    usedVector: !!vec,
    warnings,
  };
}

module.exports = { filterDiffs, DEFAULT_THRESHOLD };
