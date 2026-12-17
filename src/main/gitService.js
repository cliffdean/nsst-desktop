const fs = require('fs');
const path = require('path');
const simpleGit = require('simple-git');
const { settingsStore } = require('./store');

// 依專案id找對應的本地git路徑，找不到就退回全域預設路徑
function resolveRepoPath(projectId) {
  const projectPaths = settingsStore.get('projectPaths') || {};
  const key = projectId === undefined || projectId === null ? '' : String(projectId);
  if (key && projectPaths[key]) {
    return projectPaths[key];
  }
  return settingsStore.get('gitRepoPath');
}

function repo(repoPath) {
  if (!repoPath) {
    throw new Error('這個專案尚未設定Git路徑，請先到工單詳情裡指定');
  }
  return simpleGit(repoPath);
}

// 抓「這次處理工單期間」的變更：已commit的(依起始時間)＋尚未commit的變更
async function collectChanges(sinceIso, projectId) {
  const repoPath = resolveRepoPath(projectId);
  const git = repo(repoPath);
  const status = await git.status();
  // core.quotePath=false：中文檔名不跳脫，AI與關鍵字篩選才比對得到
  const diffStaged = await git.raw(['-c', 'core.quotePath=false', 'diff', '--staged']);
  const diffUnstaged = await git.raw(['-c', 'core.quotePath=false', 'diff']);

  let log = [];
  if (sinceIso) {
    const logResult = await git.log(['--since', sinceIso]);
    log = logResult.all.map((c) => ({ hash: c.hash, message: c.message, body: (c.body || '').trim(), date: c.date }));
  }

  const branch = await git.revparse(['--abbrev-ref', 'HEAD']);

  return {
    repoPath,
    branch: branch.trim(),
    changedFiles: status.files.map((f) => f.path),
    diffStaged,
    diffUnstaged,
    // git diff不會包含尚未加入git的新檔案(例如新增的類別/服務)，要另外讀內容，不然AI完全看不到
    diffUntracked: readUntrackedFiles(repoPath, status.not_added || []),
    commitsSince: log,
  };
}

const UNTRACKED_MAX_FILES = 20;
const UNTRACKED_MAX_BYTES = 200 * 1024;

// 把未追蹤的新檔案包成類似diff的格式，二進位或過大的檔案只列檔名
function readUntrackedFiles(repoPath, files) {
  return files
    .slice(0, UNTRACKED_MAX_FILES)
    .map((file) => {
      const header = `diff --git a/${file} b/${file}\nnew file (尚未加入git)\n`;
      try {
        const full = path.join(repoPath, file);
        const stat = fs.statSync(full);
        if (!stat.isFile()) return header;
        if (stat.size > UNTRACKED_MAX_BYTES) return header + '(檔案過大，略過內容)\n';
        const content = fs.readFileSync(full);
        if (content.includes(0)) return header + '(二進位檔，略過內容)\n';
        return header + content.toString('utf8').split('\n').map((l) => '+' + l).join('\n') + '\n';
      } catch (e) {
        return header + `(讀取失敗：${e.message})\n`;
      }
    })
    .join('');
}

// 列出近期提交紀錄，給使用者勾選「工單其實已經commit過了，要用哪幾筆」
async function listCommits(projectId, limit) {
  const repoPath = resolveRepoPath(projectId);
  const git = repo(repoPath);
  const log = await git.log(['-n', String(limit || 30)]);
  return log.all.map((c) => ({
    hash: c.hash,
    shortHash: c.hash.slice(0, 7),
    date: c.date,
    author: c.author_name,
    message: c.message,
    body: (c.body || '').trim(), // git log的message只有標題行，內文在body；搜尋要涵蓋內文
  }));
}

const COMMIT_DIFF_MAX_CHARS = 1000000;

// 取選定commit(s)各自的完整訊息與diff，供AI生成回覆用(這些已經commit過了，不需要再產生新的commit訊息)
async function getCommitsDetail(projectId, hashes) {
  const repoPath = resolveRepoPath(projectId);
  const git = repo(repoPath);
  const commits = [];
  for (const hash of hashes) {
    const message = (await git.show(['-s', '--format=%B', hash])).trim();
    const diff = await git.raw(['-c', 'core.quotePath=false', 'show', '--format=', hash]);
    // 這裡只擋極端大的diff；送給AI前會依工單相關性篩選(diffFilter.js)，太早截斷會把相關修改切掉
    commits.push({ hash, message, diff: diff.slice(0, COMMIT_DIFF_MAX_CHARS) });
  }
  return { repoPath, commits };
}

const STATUS_LABELS = { A: '新增', M: '修改', D: '刪除', T: '型態變更' };

// 給畫面展開單筆commit用：完整訊息(含內文)＋涉及的檔案清單(狀態、新增/刪除行數)。
// 關掉rename偵測讓每個檔案各佔一行，路徑不引號跳脫才能正確顯示中文檔名
async function getCommitFiles(projectId, hash) {
  const git = repo(resolveRepoPath(projectId));
  const base = ['-c', 'core.quotePath=false', 'show', '--no-renames', '--format='];
  const message = (await git.show(['-s', '--format=%B', hash])).trim();
  const nameStatus = await git.raw([...base, '--name-status', hash]);
  const numstat = await git.raw([...base, '--numstat', hash]);

  const stats = {};
  numstat.split('\n').filter(Boolean).forEach((line) => {
    const [add, del, ...rest] = line.split('\t');
    stats[rest.join('\t')] = { additions: add === '-' ? null : Number(add), deletions: del === '-' ? null : Number(del) };
  });
  const files = nameStatus.split('\n').filter(Boolean).map((line) => {
    const [status, ...rest] = line.split('\t');
    const path = rest.join('\t');
    const s = stats[path] || {};
    return {
      path,
      status: status[0],
      statusLabel: STATUS_LABELS[status[0]] || status[0],
      additions: s.additions === undefined ? null : s.additions,
      deletions: s.deletions === undefined ? null : s.deletions,
    };
  });
  // %ci=提交時間(含時區，格式 2026-10-06 14:30:05 +0800)，只取到秒；%an=作者
  const meta = (await git.show(['-s', '--format=%ci%n%an', hash])).trim().split(/\r?\n/);
  return { message, files, date: (meta[0] || '').slice(0, 19), author: meta[1] || '' };
}

// 單一檔案在該commit的異動內容，點開檔案才讀取，避免一次撈全部diff太慢
async function getCommitFileDiff(projectId, hash, filePath) {
  const git = repo(resolveRepoPath(projectId));
  // 檔案清單裡的路徑一律是「從git倉庫根目錄算起」，但專案設定的git路徑可能是倉庫底下的子資料夾，
  // pathspec預設又是相對目前資料夾，兩邊對不上就會撈到空白diff；用:(top)明確指定從根目錄算，:(literal)避免檔名含*?[被當萬用字元
  const diff = await git.raw(['-c', 'core.quotePath=false', 'show', '--no-renames', '--format=', hash, '--', `:(top,literal)${filePath}`]);
  const limit = 200000;
  return diff.length > limit ? diff.slice(0, limit) + '\n...(內容過長，已截斷)' : diff;
}

// 實際執行commit：把目前所有未commit的變更加進去，用AI產生(或使用者編輯過)的訊息送出，
// 呼叫前renderer那邊一定要先讓使用者看過訊息、明確按下確認按鈕才會走到這裡
async function commitAll(projectId, message) {
  const repoPath = resolveRepoPath(projectId);
  const git = repo(repoPath);
  await git.add(['-A']);
  const result = await git.commit(message);
  // 回覆工單只填7碼短hash；沒有產生commit時不能拿HEAD充數
  const hash = result.commit ? (await git.revparse(['--short=7', 'HEAD'])).trim() : null;
  return { repoPath, commit: result.commit || null, hash, summary: result.summary };
}

module.exports = { collectChanges, resolveRepoPath, listCommits, getCommitsDetail, getCommitFiles, getCommitFileDiff, commitAll };
