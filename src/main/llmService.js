const OpenAI = require('openai');
const { settingsStore } = require('./store');
const { filterDiffs, DEFAULT_THRESHOLD } = require('./diffFilter');

function client() {
  const llm = settingsStore.get('llm');
  return new OpenAI({ baseURL: llm.baseURL, apiKey: llm.apiKey || 'not-needed' });
}

// LLM不知道「今天」是幾號，範本裡的送QC日期(如2026/06/11)只是範例格式，
// 一定要把實際日期傳進prompt，不然AI只能照抄範本日期或留空給使用者自己填
function formatToday() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
}

function formatDuration(durationSeconds) {
  return durationSeconds
    ? `${Math.floor(durationSeconds / 3600)}小時${Math.round((durationSeconds % 3600) / 60)}分鐘`
    : '未提供';
}

// diff總長有上限，但不能直接從頭截斷：檔案多時只會留下排在前面的幾個檔案(例如對講機相關)，
// 後面真正跟工單有關的修改全被切掉，AI就只能依前面的檔案瞎寫。
// 這裡把diff依檔案切開，用「平均分配、用不完的額度再分給其他檔案」的方式讓每個檔案都至少看得到開頭
function fitDiff(diffText, budget) {
  const text = diffText || '';
  if (text.length <= budget) return text;
  const chunks = text.split(/^(?=diff --git )/m).filter(Boolean);
  const alloc = new Array(chunks.length).fill(0);
  let remaining = budget;
  let pending = chunks.map((_, i) => i);
  while (pending.length && remaining > 0) {
    const share = Math.floor(remaining / pending.length);
    if (share <= 0) break;
    const next = [];
    for (const i of pending) {
      const need = chunks[i].length - alloc[i];
      const give = Math.min(need, share);
      alloc[i] += give;
      remaining -= give;
      if (alloc[i] < chunks[i].length) next.push(i);
    }
    pending = next;
  }
  return chunks
    .map((c, i) => (alloc[i] >= c.length ? c : c.slice(0, alloc[i]) + '\n...(此檔案diff過長，已節錄)\n'))
    .join('');
}

function uncommittedDiff(source) {
  return [source.diffStaged, source.diffUnstaged, source.diffUntracked].filter(Boolean).join('\n');
}

// 抓diff新增行裡的程式註解：註解寫的是「這段在做什麼」，比程式碼本身更貼近工單描述的功能
const COMMENT_MAX_CHARS = 3000;

function extractComments(diffText) {
  const found = new Set();
  let used = 0;
  for (const line of (diffText || '').split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const code = line.slice(1).trim();
    // 整行註解；行尾註解只收含中文的，避免把網址、字串裡的「//」誤認成註解
    const m = /^(?:\/\/+|\/\*+|\*(?=\s)|<!--|\{\{--|#(?=\s)|--(?=\s))(.*)$/.exec(code) || /\s\/\/(.*[一-鿿].*)$/.exec(code);
    if (!m) continue;
    const comment = m[1].replace(/(\*\/|-->|--\}\})\s*$/, '').trim();
    // 略過分隔線、PHPDoc/JSDoc標籤這類沒有說明意義的內容
    if (!/[A-Za-z一-鿿]{2}/.test(comment) || comment.startsWith('@') || found.has(comment)) continue;
    if (used + comment.length > COMMENT_MAX_CHARS) break;
    found.add(comment);
    used += comment.length;
  }
  return [...found].map((c) => `- ${c}`).join('\n');
}

// 兩種來源：commits=工單其實已經commit過了，選幾筆現有的commit來寫回覆(不需要再產生commit訊息);
// uncommitted=目前工作區還沒commit的變更，這就是這次要做的內容，還需要生成commit訊息
// 單張工單與批次工單共用同一套來源說明邏輯，只有前面包的工單資訊區塊不同
function buildSourceBlock(source) {
  // none=本次不涉及程式碼修改(設定調整、資料處理、確認回覆等)，沒有git來源，也不需要commit訊息
  const needCommitMessage = source.mode === 'uncommitted';
  let sourceText;
  if (source.mode === 'none') {
    sourceText =
      '【本次處理性質】本次不涉及任何程式碼修改，沒有git異動可參考，commitMessage請回空字串。\n' +
      '請完全依據【使用者補充說明／參考】與工單需求說明，整理出實際處理內容與結果，套用回覆範本格式並潤飾成正式語氣；\n' +
      '嚴禁捏造程式碼修改、檔案異動、git提交等內容，補充說明沒提到的處理動作不要自行編造；範本中專屬於程式修改的段落，若無對應內容，請簡短註明「本次無程式碼異動」。';
  } else if (source.mode === 'commits') {
    const label = (c, i) => `--- 提交${i + 1} (${c.hash.slice(0, 7)}) ---`;
    // 註解要在diff節錄之前抓，才不會跟著被切掉
    const comments = extractComments(source.commits.map((c) => c.diff || '').join('\n'));
    sourceText = `【第一優先依據：本次commit訊息(已經commit過了，不需要再產生commit訊息，commitMessage請回空字串)】
${source.commits.map((c, i) => `${label(c, i)}\n${c.message}`).join('\n\n')}

【第二優先依據：異動程式中的註解】
${comments || '(無)'}

【最後參考：程式碼diff(只用來確認與補充上面兩項${source.filtered ? '；diff過大，只保留依工單內容篩選出的相關片段' : ''})】
${source.commits
  .map((c, i) => `${label(c, i)}\n${source.filtered ? c.diff || '(沒有與工單相關的片段)' : source.full ? c.diff : fitDiff(c.diff, 6000)}`)
  .join('\n\n')}`;
  } else {
    const diffText = source.filtered ? source.filteredDiff : source.full ? uncommittedDiff(source) : fitDiff(uncommittedDiff(source), 16000);
    const commitsText = (source.commitsSince || []).map((c) => `- ${c.message}${c.body ? `\n${c.body}` : ''}`).join('\n');
    const comments = extractComments(source.filtered ? source.filteredDiff : uncommittedDiff(source));
    sourceText = `【目前git分支】${source.branch}
【變更的檔案】
${(source.changedFiles || []).join('\n') || '(無未commit變更)'}

【第一優先依據：期間內已commit的訊息】
${commitsText || '(無)'}

【第二優先依據：異動程式中的註解】
${comments || '(無)'}

【最後參考：尚未commit的程式碼diff(只用來確認與補充上面兩項；${source.filtered ? '過大，只保留依工單內容篩選出的相關片段' : '節錄'})】
${diffText || '(無)'}`;
  }
  return { sourceText, needCommitMessage };
}

// 回覆內容的取材順序與寫法，單張與批次共用
const PRIORITY_RULE =
  '【依據優先順序】撰寫reply時依序採用：\n' +
  '(1) commit訊息：以它描述的內容作為「我們實現了什麼」的主軸(只取與工單相關的部分)；\n' +
  '(2) 程式註解：用來補充commit訊息沒講到的功能行為與原因；\n' +
  '(3) 程式碼diff：只用來確認前兩者，或在前兩者沒有與工單相關的內容時才由此歸納。\n' +
  '請對照工單需求說明整體實現的功能與使用者看得到的效果，不要描述程式怎麼寫(函式、變數、檔案、程式結構)。\n';

// 範本裡「送QC/品保測試」這類日期只是範例格式，一律要求AI換成今天的實際日期，不要照抄或留占位文字給使用者填
// 輸出語言：一律台灣繁體中文，避免模型(尤其是中文模型)飄成簡體
const LANGUAGE_RULE =
  '【語言規定】reply與commitMessage內的中文一律使用「繁體中文(台灣用語)」，嚴禁出現任何簡體字(如：优化、修复、问题、检查、数据、导出)；程式碼、檔名、變數名稱與專有名詞維持原樣。\n' +
  '【JSON格式規定】輸出必須是合法JSON：字串內的反斜線一律寫成「\\\\」(例如 use App\\\\User;)，換行寫成「\\n」，雙引號寫成「\\"」。';

function buildTemplateBlock(templateText, todayDate, extraNote) {
  if (!templateText) return '';
  return (
    `
【回覆範本參考(reply必須嚴格沿用這份範本的段落標題、順序與格式)】
${templateText}
` +
    `【範本填寫規則】
` +
    `1. 範本裡括號內的提示文字(如「(需求描述)」)是占位符，必須替換成依工單需求與git異動歸納出的實際內容，不可原樣保留，且要連同包住提示文字的括號一起移除(只留內容本身，不要加括號)；
` +
    `2. 範本裡「送QC」「品保測試」等日期只是範例，一律換成今天日期「${todayDate}」，寫成完整一行如「${todayDate} 送QC」；
` +
    `3. 內容要精簡：只概述主要處理邏輯與做了什麼，讓其他人快速看懂即可，不要逐一列出欄位、參數、錯誤碼、檔名等實作細節，每個段落最多3~5點、每點一句話${extraNote || ''}`
  );
}

function buildPrompt({ ticket, source, durationSeconds, userNote, templateText, typeLabel, todayDate }) {
  const { sourceText, needCommitMessage } = buildSourceBlock(source);
  const template = parseTemplate(templateText, source, todayDate);
  const noCode = source.mode === 'none';

  const typeBlock = typeLabel ? `\n【工單類型】${typeLabel}` : '';
  const templateBlock = buildTemplateBlock(templateText, todayDate);
  const noteBlock = userNote
    ? `\n【使用者補充說明／參考】\n${userNote}\n(請把以上補充說明的重點融合進工單回覆${needCommitMessage ? '與commit訊息' : ''}中)`
    : '';

  return `你是資深工程師，要幫忙把下面的工單需求跟${noCode ? '使用者補充的處理說明' : '這次實際修改的程式碼'}，整理成「工單回覆」${needCommitMessage ? '與「git commit訊息」' : ''}。
${typeBlock}
【工單編號】${ticket.id}
【工單標題】${ticket.name || ''} / ${ticket.summary || ''}
【工單需求說明】
${ticket.description || '(無)'}

【本次實際耗時】${formatDuration(durationSeconds)}
【今天日期】${todayDate}
${sourceText}
${templateBlock}
${noteBlock}

${
    noCode
      ? '【範圍規定】本次無程式碼異動，reply只能依據工單需求與使用者補充說明撰寫，不可捏造任何程式修改內容。'
      : `【範圍規定】下面的git異動(commit/diff)可能一次包含多張工單的內容，你只負責「這一張工單」：
1. 先依工單標題與需求說明判斷範圍，只挑出與這張工單直接相關的檔案與異動來說明；
2. 與這張工單無關的異動(其他功能、其他工單、順手修改)一律不要寫進reply，也不要提到有其他異動；
3. 說明內容必須以git實際異動(commit訊息、註解、diff)為依據，不可憑空捏造沒有做過的內容；
4. 若git異動裡完全找不到與這張工單相關的內容，請在reply如實說明「本次提交未包含此工單相關異動」，不要硬湊；
5. 「根因／問題描述」要以工單需求說明為準(工單內已寫明檢測結果或原因時，必須依工單的說法歸納)，不可只憑某一個檔案的diff自行推論出另一個原因；
6. 「處理方式」要涵蓋所有與工單相關的功能異動，依功能歸納，不要逐檔說明，也不要只描述diff中排在前面或篇幅最大的某一部分。`
  }
${noCode ? '' : PRIORITY_RULE}${template ? SECTION_RULE : ''}${LANGUAGE_RULE}
請用以下JSON格式回覆，不要加其他說明文字、不要用markdown code block包起來：
{${replyFormat(template, `工單回覆內容，${
    templateText ? '必須嚴格依照上方【回覆範本參考】的段落標題、順序與格式輸出(保留範本的標題與編號)，內容填入本次實際處理結果' : '條列式說明做了什麼、驗證方式'
  }，語氣正式、給客戶或PM看`)}, "commitMessage": ${
    needCommitMessage ? '"一行的conventional commit訊息，例如 fix: xxx 或 feat: xxx，主題要圍繞這張工單"' : '""'
  }}`;
}

// 批次提交是「同一份回覆內容」分別存到選取的每一張工單，所以這裡請AI產生一份共用回覆，
// 但要求內容裡分段點名每一張工單各自對應到什麼，不要含糊帶過或漏掉任何一張
function buildTicketsBlock(tickets) {
  return tickets
    .map(
      (t, i) =>
        `--- 工單${i + 1} #${t.id} ---\n標題：${t.name || ''} / ${t.summary || ''}\n需求說明：\n${t.description || '(無)'}`
    )
    .join('\n\n');
}

function buildBatchPrompt({ tickets, source, durationSeconds, userNote, templateText, typeLabel, todayDate }) {
  const { sourceText, needCommitMessage } = buildSourceBlock(source);
  const template = parseTemplate(templateText, source, todayDate);

  const typeBlock = typeLabel ? `\n【回覆範本類型】${typeLabel}` : '';
  const templateBlock = buildTemplateBlock(
    templateText,
    todayDate,
    '；這份範本結構請套用在整份共用回覆上，不用每張工單各自重複一次範本的所有段落'
  );
  const noteBlock = userNote
    ? `\n【使用者補充說明／參考】\n${userNote}\n(請把以上補充說明的重點融合進工單回覆${needCommitMessage ? '與commit訊息' : ''}中)`
    : '';

  return `你是資深工程師，這次的git異動同時對應下面好幾張工單，批次提交時「同一份回覆內容」會分別存到每一張工單，
請整理成一份「共用工單回覆」，並在內容中用工單編號分段清楚點名各自對應做了什麼、如何驗證，不要漏掉任何一張工單。
${typeBlock}
【本次涉及的工單】
${buildTicketsBlock(tickets)}

【本次實際耗時(整批合計)】${formatDuration(durationSeconds)}
【今天日期】${todayDate}
${sourceText}
${templateBlock}
${noteBlock}

${template ? '【批次規定】sections內的實際處理內容需用工單編號分段，列出每一張工單各自做了什麼。\n' : ''}${source.mode === 'none' ? '' : PRIORITY_RULE}${template ? SECTION_RULE : ''}${LANGUAGE_RULE}
請用以下JSON格式回覆，不要加其他說明文字、不要用markdown code block包起來：
{${replyFormat(template, `共用工單回覆內容，${
    templateText ? '必須嚴格依照上方【回覆範本參考】的段落標題、順序與格式輸出，' : ''
  }需用工單編號分段列出每一張工單各自做了什麼、驗證方式，語氣正式、給客戶或PM看`)}, "commitMessage": ${
    needCommitMessage ? '"一行的conventional commit訊息，例如 fix: xxx 或 feat: xxx，主題要能涵蓋這幾張工單的共同異動"' : '""'
  }}`;
}

// 保險：LLM沒換掉範本範例日期時，把「yyyy/mm/dd 送QC」的日期改成今天
function fixQcDate(reply) {
  // 整行被全形/半形括號包住的行(範本占位符的括號被照抄)，去掉外層括號
  const unwrapped = (reply || '').replace(/^[ \t]*[（(]([^（）()\n]+)[）)][ \t]*$/gm, '$1');
  return unwrapped.replace(/\d{4}[\/-]\d{1,2}[\/-]\d{1,2}(\s*送QC)/g, `${formatToday()}$1`);
}

// 小模型照抄範本很不可靠(漏標題、把提示文字當成段落)，所以AI只負責寫各占位段落的內容，
// 標題、順序、固定文字與日期一律由程式依範本組裝。占位段落=整行被括號包住的行
function parseTemplate(templateText, source, todayDate) {
  const slots = [];
  const lines = (templateText || '').replace(/\r/g, '').split('\n').map((line) => {
    const m = /^[ \t]*[（(](.+)[）)][ \t]*$/.exec(line);
    if (!m) return line;
    if (m[1].includes('送QC')) return `${todayDate} 送QC`;
    if (/commit/i.test(m[1])) {
      if (source.mode === 'commits') return source.commits.map((c) => c.hash.slice(0, 7)).join('\n');
      return source.mode === 'none' ? '無' : '(尚未commit)';
    }
    const key = `s${slots.length + 1}`;
    slots.push({ key, hint: m[1] });
    return { key };
  });
  return slots.length ? { lines, slots } : null;
}

// 段落內容整理成「一點一行」並由程式編號，不靠模型自己換行。
// 模型可能回陣列、換行字串，或把「1. … 2. …」全擠在同一行，三種都要拆開
function formatPoints(raw, headings) {
  const lines = (Array.isArray(raw) ? raw : [raw])
    .flatMap((item) => {
      const text = String(item || '');
      // 同時出現1.與2.才視為擠在一起的條列，避免誤拆版本號或單一數字
      const crowded = /(^|\D)1[.、](?!\d)/.test(text) && /\D2[.、](?!\d)/.test(text);
      return text.split(crowded ? /\n|(?<=[\s：:；;。，,])(?=\d{1,2}[.、](?!\d))/ : /\n/);
    })
    .map((l) => l.trim().replace(/^(\d{1,2}[.、](?!\d)|[-•*‧・]\s)\s*/, '').replace(/[；;]$/, ''))
    .filter((l) => l && !headings.has(l.replace(/[:：]$/, '')));
  // 批次回覆的工單分段標題不編號，每張工單各自從1開始
  const isGroup = (l) => /^【?(工單\s*)?#\d+/.test(l);
  if (lines.filter((l) => !isGroup(l)).length < 2) return lines.join('\n');
  let n = 0;
  return lines
    .map((l) => {
      if (isGroup(l)) {
        n = 0;
        return l;
      }
      return `${++n}. ${l}`;
    })
    .join('\n');
}

function fillTemplate({ lines, slots }, sections) {
  const headings = new Set(lines.filter((l) => typeof l === 'string').map((l) => l.trim().replace(/[:：]$/, '')));
  const values = {};
  for (const { key } of slots) values[key] = formatPoints(sections[key], headings);
  return lines.map((l) => (typeof l === 'string' ? l : values[l.key])).join('\n').trim();
}

// reply欄位的輸出要求：有占位段落的範本改要sections，其餘維持reply
function replyFormat(template, fallback) {
  if (!template) return `"reply": "${fallback}"`;
  const fields = template.slots.map((x) => `"${x.key}": ["「${x.hint.replace(/"/g, "'")}」的第1個要點", "第2個要點"]`).join(', ');
  return `"sections": {${fields}}`;
}

const SECTION_RULE =
  '【分段輸出規定】範本的標題、順序與日期由系統自動組裝；sections的每個欄位是字串陣列，一個要點一個元素(只有一點就只放一個元素)，元素開頭不要加編號；只寫該段內容，不要重複段落標題，不要提到檔名、函式或API名稱。\n';

// LLM輸出的JSON常見毛病：內容含PHP命名空間(use App\User;)或Windows路徑，反斜線沒跳脫成「\\」，
// 導致「\U」這類非法跳脫讓JSON.parse失敗；或字串內直接放了實際換行/Tab。
// 這裡逐字掃描：字串內修補非法跳脫與控制字元；字串外補上漏掉的「]」「}」(例如 ["無"}, )
function repairJson(text) {
  let out = '';
  let inString = false;
  const closers = []; // 尚未閉合的括號，依序記下應該出現的結尾符號
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      if (ch === '"') inString = true;
      else if (ch === '{') closers.push('}');
      else if (ch === '[') closers.push(']');
      else if ((ch === '}' || ch === ']') && closers.includes(ch)) {
        while (closers[closers.length - 1] !== ch) out += closers.pop();
        closers.pop();
      }
      out += ch;
      continue;
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next !== undefined && '"\\/bfnrt'.includes(next)) {
        out += ch + next;
        i++;
      } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += text.slice(i, i + 6);
        i += 5;
      } else {
        out += '\\\\';
      }
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch < ' ') out += '';
    else out += ch;
  }
  if (!inString) out += closers.reverse().join(''); // 字串沒結束代表內容被截斷，不硬補
  return out;
}

function tryParseJson(text) {
  // 模型有時會在JSON前後多講幾句話，只取第一個「{」到最後一個「}」
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  const body = start >= 0 && end > start ? text.slice(start, end + 1) : text;
  for (const candidate of [body, repairJson(body)]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) {
      // 換下一個候選
    }
  }
  return null;
}

function parseResult(text, needCommitMessage = true, template = null) {
  const trimmed = text.trim().replace(/^```json/i, '').replace(/^```/, '').replace(/```$/, '').trim();
  const parsed = tryParseJson(trimmed);
  if (parsed) {
    const reply = template && parsed.sections ? fillTemplate(template, parsed.sections) : parsed.reply || trimmed;
    return {
      reply: fixQcDate(reply),
      commitMessage: needCommitMessage ? parsed.commitMessage || '' : '',
    };
  }
  // 壞掉的JSON貼進回覆沒有人看得懂，直接報錯讓使用者重新產生
  if (trimmed.startsWith('{')) throw new Error('AI回傳的格式錯誤，請再按一次產生');
  // LLM沒有照格式回，就整段當作回覆內容，commit訊息留空讓使用者自己補
  return { reply: fixQcDate(trimmed), commitMessage: '' };
}

// Ollama預設上下文只有4096 token，超過時會「默默」丟掉prompt開頭(工單標題、需求說明正好在開頭)，
// AI就只能瞎編。它的OpenAI相容介面(/v1)又不接受num_ctx，所以偵測到Ollama時改走原生/api/chat
const OLLAMA_CTX_STEPS = [16384, 24576, 32768]; // 固定級距，避免每次大小不同讓Ollama一直重新載入模型
const OUTPUT_RESERVE = 4096; // 留給模型思考與回覆的額度

// 寧可高估：中日韓文字與全形符號約1字1 token，英數程式碼約3字1 token
function estimateTokens(text) {
  const wide = (text.match(/[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/g) || []).length;
  return wide + Math.ceil((text.length - wide) / 3);
}

const ollamaCache = new Map();

async function ollamaOrigin(baseURL) {
  if (!ollamaCache.has(baseURL)) {
    let origin = null;
    try {
      const url = new URL(baseURL).origin;
      const res = await fetch(`${url}/api/version`, { signal: AbortSignal.timeout(3000) });
      if (res.ok && (await res.json()).version) origin = url;
    } catch (e) {
      return null; // 連不上時不快取，下次再偵測
    }
    ollamaCache.set(baseURL, origin);
  }
  return ollamaCache.get(baseURL);
}

async function callOllama(origin, model, messages) {
  const needed = estimateTokens(messages.map((m) => m.content).join('\n')) + OUTPUT_RESERVE;
  const numCtx = OLLAMA_CTX_STEPS.find((n) => n >= needed);
  if (!numCtx) throw new Error(`送給AI的內容過長(約${needed} token)，請減少勾選的commit或精簡工單內容`);
  // 用串流接收，生成時間較久時才不會因為遲遲收不到回應標頭而逾時
  const res = await fetch(`${origin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 兩種用途(產生回覆、關鍵字聯想)都要JSON，由Ollama限制輸出語法
    body: JSON.stringify({ model, messages, stream: true, format: 'json', options: { num_ctx: numCtx, temperature: 0.3 } }),
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`Ollama回應錯誤 ${res.status}：${await res.text()}`);
  let content = '';
  for (const line of (await res.text()).split('\n')) {
    if (!line.trim()) continue;
    const data = JSON.parse(line);
    if (data.error) throw new Error(`Ollama回應錯誤：${data.error}`);
    content += (data.message && data.message.content) || '';
  }
  return content;
}

async function callLlm(prompt) {
  const llm = settingsStore.get('llm');
  const messages = [
    { role: 'system', content: '你是台灣的資深工程師，所有中文輸出一律使用繁體中文(台灣用語)，絕對不可使用簡體字。' },
    { role: 'user', content: prompt },
  ];
  const origin = await ollamaOrigin(llm.baseURL);
  if (origin) return callOllama(origin, llm.model, messages);
  const completion = await client().chat.completions.create({ model: llm.model, messages, temperature: 0.3 });
  return completion.choices[0].message.content || '';
}

// embedding模型是選填：沒設定就只用關鍵字篩選。有另外指定embedding位址時不帶聊天用的API Key，避免金鑰送到別的主機
function embedder() {
  const llm = settingsStore.get('llm');
  if (!llm.embedModel) return null;
  const api = llm.embedBaseURL ? new OpenAI({ baseURL: llm.embedBaseURL, apiKey: 'not-needed' }) : client();
  return async (input) => {
    const res = await api.embeddings.create({ model: llm.embedModel, input, encoding_format: 'float' });
    return res.data.map((d) => d.embedding);
  };
}

// diff太大時先依工單內容篩選，回傳篩選後的source與給畫面顯示的摘要
async function narrowSource(source, tickets, userNote) {
  if (source.mode === 'none') return { source };
  const isCommits = source.mode === 'commits';
  const groups = isCommits ? source.commits : [{ diff: uncommittedDiff(source) }];
  const threshold = Number(settingsStore.get('llm').filterThreshold) || DEFAULT_THRESHOLD;
  // 沒超過閾值：完整diff直接生成，不多花一次AI呼叫
  if (groups.reduce((sum, g) => sum + (g.diff || '').length, 0) <= threshold) {
    return { source: { ...source, full: true } };
  }
  const result = await filterDiffs({
    budget: threshold,
    groups,
    title: tickets.map((t) => `${t.name || ''} ${t.summary || ''}`).join('\n'),
    // 需求說明可能含HTML標籤，拿掉才不會變成關鍵字
    text: [...tickets.map((t) => t.description || ''), userNote || ''].join('\n').replace(/<[^>]*>|&[a-z]+;/gi, ' '),
    askLlm: async (prompt) => tryParseJson(await callLlm(prompt)),
    embed: embedder(),
  });
  if (!result) return { source };
  const narrowed = isCommits
    ? { ...source, filtered: true, commits: source.commits.map((c, i) => ({ ...c, diff: result.diffs[i] })) }
    : { ...source, filtered: true, filteredDiff: result.diffs[0] };
  const { files, totalFiles, usedVector, warnings } = result;
  return { source: narrowed, filterInfo: { files, totalFiles, usedVector, warnings } };
}

async function generateTicketReply({ ticket, source, durationSeconds, userNote, templateText, typeLabel }) {
  const { source: narrowed, filterInfo } = await narrowSource(source, [ticket], userNote);
  const prompt = buildPrompt({ ticket, source: narrowed, durationSeconds, userNote, templateText, typeLabel, todayDate: formatToday() });
  const text = await callLlm(prompt);
  const template = parseTemplate(templateText, source, formatToday());
  return { ...parseResult(text, source.mode === 'uncommitted', template), filterInfo };
}

// 批次提交專用：tickets是這次一起選取、要套用同一份回覆的工單陣列(同一個專案)
async function generateBatchReply({ tickets, source, durationSeconds, userNote, templateText, typeLabel }) {
  const { source: narrowed, filterInfo } = await narrowSource(source, tickets, userNote);
  const prompt = buildBatchPrompt({ tickets, source: narrowed, durationSeconds, userNote, templateText, typeLabel, todayDate: formatToday() });
  const text = await callLlm(prompt);
  const template = parseTemplate(templateText, source, formatToday());
  return { ...parseResult(text, source.mode === 'uncommitted', template), filterInfo };
}

module.exports = { generateTicketReply, generateBatchReply };
