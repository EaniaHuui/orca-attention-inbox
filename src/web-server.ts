import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import type { InboxSnapshot } from './types'
import type { DecisionAnswerInput } from './protocol'

export interface WebDashboardBridge {
  getSnapshot: (refresh?: boolean) => Promise<InboxSnapshot>
  openItem: (itemId: string) => Promise<{ ok: boolean; message?: string }>
  readFull: (itemId: string) => Promise<{ content: string; source: string }>
  reply: (itemId: string, text: string) => Promise<{ ok: boolean; message?: string; snapshot?: InboxSnapshot }>
  decide: (
    itemId: string,
    answers: DecisionAnswerInput[],
    comment?: string
  ) => Promise<{ ok: boolean; message?: string; snapshot?: InboxSnapshot }>
  setState: (input: {
    itemId: string
    action: 'archive' | 'review' | 'todo' | 'snooze' | 'unsnooze'
    snoozeUntil?: number
    note?: string
  }) => Promise<InboxSnapshot>
  setNote: (itemId: string, note: string) => Promise<InboxSnapshot>
  todoAdd: (input: {
    title: string
    note?: string
    hostId?: string
    hostName?: string
    project?: string
    workspaceId?: string | null
    botName?: string | null
    remindAt?: number | null
  }) => Promise<InboxSnapshot>
  todoDelete: (todoId: string) => Promise<InboxSnapshot>
  setPinSidebar: (pinned: boolean) => Promise<InboxSnapshot>
}

export interface LocalWebServerHandle {
  url: string
  broadcast: (snapshot: InboxSnapshot) => void
  close: () => Promise<void>
}

export function openUrlInBrowser(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cmd =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'cmd'
          : 'xdg-open'
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
    execFile(cmd, args, { windowsHide: true }, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > 1024 * 1024) throw new Error('Body too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as Record<string, unknown>
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>专注收件箱 · Orca 独立看板</title>
  <style>
    :root {
      --bg: #0e1117;
      --surface: #161b22;
      --surface-2: #1d2430;
      --border: #2a3342;
      --text: #e6edf3;
      --text-soft: #9aa7b8;
      --text-muted: #708096;
      --accent: #58a6ff;
      --accent-bg: rgba(88, 166, 255, 0.14);
      --danger: #f85149;
      --danger-bg: rgba(248, 81, 73, 0.14);
      --warning: #e3b341;
      --warning-bg: rgba(227, 179, 65, 0.15);
      --success: #3fb950;
      --success-bg: rgba(63, 185, 80, 0.15);
      --purple: #bc8cff;
      --purple-bg: rgba(188, 140, 255, 0.14);
      --radius: 10px;
      --shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
    }
    @media (prefers-color-scheme: light) {
      :root:not([data-theme="dark"]) {
        --bg: #f5f7fb;
        --surface: #ffffff;
        --surface-2: #f0f3f8;
        --border: #dce3ee;
        --text: #141c27;
        --text-soft: #4b586c;
        --text-muted: #738297;
        --accent: #0969da;
        --accent-bg: rgba(9, 105, 218, 0.1);
        --danger: #cf222e;
        --danger-bg: rgba(207, 34, 46, 0.1);
        --warning: #9a6700;
        --warning-bg: rgba(212, 167, 44, 0.16);
        --success: #1a7f37;
        --success-bg: rgba(26, 127, 55, 0.12);
        --purple: #8250df;
        --purple-bg: rgba(130, 80, 223, 0.1);
        --shadow: 0 1px 4px rgba(16, 24, 40, 0.06);
      }
    }
    :root[data-theme="light"] {
      --bg: #f5f7fb;
      --surface: #ffffff;
      --surface-2: #f0f3f8;
      --border: #dce3ee;
      --text: #141c27;
      --text-soft: #4b586c;
      --text-muted: #738297;
      --accent: #0969da;
      --accent-bg: rgba(9, 105, 218, 0.1);
      --danger: #cf222e;
      --danger-bg: rgba(207, 34, 46, 0.1);
      --warning: #9a6700;
      --warning-bg: rgba(212, 167, 44, 0.16);
      --success: #1a7f37;
      --success-bg: rgba(26, 127, 55, 0.12);
      --purple: #8250df;
      --purple-bg: rgba(130, 80, 223, 0.1);
      --shadow: 0 1px 4px rgba(16, 24, 40, 0.06);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      font-size: 14px;
    }
    .app {
      max-width: 980px;
      margin: 0 auto;
      padding: 16px 18px 48px;
    }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--bg);
      padding: 8px 0 12px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
    }
    .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .between { justify-content: space-between; }
    .title { font-size: 18px; font-weight: 700; letter-spacing: -0.01em; display: flex; align-items: center; gap: 8px; }
    .live-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--success); display: inline-block; }
    .live-dot.off { background: var(--danger); }
    .stats { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; align-items: center; }
    .pill {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600;
      background: var(--surface-2); color: var(--text-soft); border: 1px solid transparent;
    }
    .pill.danger { background: var(--danger-bg); color: var(--danger); }
    .pill.warning { background: var(--warning-bg); color: var(--warning); }
    .pill.accent { background: var(--accent-bg); color: var(--accent); }
    .pill.purple { background: var(--purple-bg); color: var(--purple); }
    .pill.success { background: var(--success-bg); color: var(--success); }
    .btn {
      appearance: none; border: 1px solid var(--border); background: var(--surface);
      color: var(--text); border-radius: 7px; padding: 5px 10px; font-size: 12px;
      font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;
      transition: background 0.12s, border-color 0.12s;
    }
    .btn:hover { background: var(--surface-2); }
    .btn.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    .btn.primary:hover { filter: brightness(1.08); }
    .btn.success { background: var(--success-bg); color: var(--success); border-color: transparent; }
    .btn.success:hover { border-color: var(--success); }
    .btn.warning { background: var(--warning-bg); color: var(--warning); border-color: transparent; }
    .btn.danger { background: var(--danger-bg); color: var(--danger); border-color: transparent; }
    .btn.ghost { background: transparent; border-color: transparent; color: var(--text-soft); }
    .btn.ghost:hover { background: var(--surface-2); color: var(--text); }
    .btn.active { background: var(--accent-bg); color: var(--accent); border-color: var(--accent); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .controls { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    input[type="search"], input[type="text"], select, textarea {
      background: var(--surface); color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 6px 10px; font-size: 13px; font-family: inherit;
    }
    input[type="search"] { flex: 1; min-width: 200px; }
    textarea { width: 100%; resize: vertical; }
    .tabs { display: inline-flex; background: var(--surface-2); padding: 3px; border-radius: 8px; gap: 2px; }
    .tab { border: none; background: transparent; color: var(--text-soft); padding: 4px 10px; border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .tab.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow); }
    .section { margin-bottom: 18px; }
    .section-head {
      display: flex; align-items: center; justify-content: space-between;
      padding: 6px 2px; cursor: pointer; user-select: none;
    }
    .section-title { font-size: 13px; font-weight: 700; color: var(--text-soft); display: flex; align-items: center; gap: 8px; }
    .cards { display: flex; flex-direction: column; gap: 10px; margin-top: 6px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-left: 4px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
      box-shadow: var(--shadow);
    }
    .card.bucket-decision { border-left-color: var(--danger); }
    .card.bucket-review { border-left-color: var(--warning); }
    .card.bucket-todo { border-left-color: var(--accent); }
    .card.bucket-working { border-left-color: var(--purple); }
    .card.bucket-archived { opacity: 0.78; }
    .card-meta { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
    .card-headline { font-size: 15px; font-weight: 700; color: var(--text); margin: 0 0 6px; word-break: break-word; }
    .card-asked {
      font-size: 12.5px; color: var(--text-soft);
      border-left: 2px solid var(--border); padding-left: 8px; margin: 0 0 8px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .md-box {
      background: var(--surface-2);
      border-radius: 8px;
      padding: 8px 11px;
      margin: 6px 0 10px;
      font-size: 13px;
      color: var(--text);
      overflow-wrap: anywhere;
    }
    .md-box h1, .md-box h2, .md-box h3, .md-box h4 {
      margin: 6px 0 4px; font-size: 13.5px; font-weight: 700; color: var(--accent);
    }
    .md-box p { margin: 4px 0; }
    .md-box ul, .md-box ol { margin: 4px 0; padding-left: 18px; }
    .md-box li { margin: 2px 0; }
    .md-box code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      background: rgba(127, 127, 127, 0.18); padding: 1px 5px; border-radius: 4px; font-size: 12px;
    }
    .md-box pre {
      background: rgba(0, 0, 0, 0.28); padding: 8px 10px; border-radius: 6px; overflow-x: auto; font-size: 12px;
    }
    .md-box strong { color: var(--text); font-weight: 700; }
    .md-box a { color: var(--accent); text-decoration: none; }
    .md-box a:hover { text-decoration: underline; }
    .note-banner {
      background: var(--accent-bg); color: var(--accent); border-radius: 6px;
      padding: 5px 9px; font-size: 12.5px; font-weight: 500; margin-bottom: 8px;
    }
    .drawer {
      margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--border);
      display: flex; flex-direction: column; gap: 8px;
    }
    .decision-box {
      background: var(--warning-bg); border: 1px solid var(--warning);
      border-radius: 8px; padding: 10px 12px; margin: 8px 0;
    }
    .decision-q { font-weight: 700; font-size: 13px; margin-bottom: 6px; }
    .decision-opt { display: flex; gap: 6px; align-items: flex-start; margin: 4px 0; font-size: 13px; cursor: pointer; }
    .add-todo-box {
      background: var(--surface); border: 1px solid var(--accent);
      border-radius: var(--radius); padding: 12px; margin-bottom: 14px;
      display: flex; flex-direction: column; gap: 8px;
    }
    .toast {
      position: fixed; right: 16px; bottom: 16px; z-index: 40;
      background: var(--surface); border: 1px solid var(--accent);
      color: var(--text); padding: 8px 14px; border-radius: 8px;
      box-shadow: var(--shadow); font-size: 13px;
    }
    .empty { text-align: center; padding: 40px 16px; color: var(--text-muted); }
    .muted { color: var(--text-muted); font-size: 12px; }
  </style>
</head>
<body>
  <div class="app" id="app">正在连接 Orca 专注收件箱…</div>
  <div id="toast" class="toast" style="display:none"></div>
  <script>
    const state = {
      snapshot: null,
      connected: false,
      viewMode: localStorage.getItem('inbox.viewMode') || 'queue',
      sourceFilter: localStorage.getItem('inbox.sourceFilter') || 'all',
      hostFilter: localStorage.getItem('inbox.hostFilter') || 'all',
      query: '',
      theme: localStorage.getItem('inbox.theme') || 'auto',
      showAddTodo: false,
      collapsed: { working: true, archived: true },
      expandedMore: {},
      fullContent: {},
      replyOpen: {},
      replyDraft: {},
      noteOpen: {},
      noteDraft: {},
      decisionPick: {},
      decisionComment: {},
      todoDraft: { title: '', note: '', link: 'current', remind: 'none' }
    };

    if (state.theme !== 'auto') document.documentElement.dataset.theme = state.theme;

    function toast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.display = 'block';
      clearTimeout(toast._t);
      toast._t = setTimeout(() => { el.style.display = 'none'; }, 2800);
    }

    function esc(s) {
      return String(s || '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function renderMd(raw) {
      if (!raw) return '';
      const safe = esc(raw).replace(/\\r\\n/g, '\\n');
      const codeBlocks = [];
      let text = safe.replace(/\`\`\`([\\s\\S]*?)\`\`\`/g, (_, body) => {
        const idx = codeBlocks.length;
        codeBlocks.push('<pre><code>' + body.trim() + '</code></pre>');
        return '@@CODEBLOCK_' + idx + '@@';
      });
      const inline = (line) => line
        .replace(/\`([^\`]+)\`/g, '<code>$1</code>')
        .replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>')
        .replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^)\\s]+)\\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');

      const lines = text.split('\\n');
      const out = [];
      let inList = false;
      for (const line of lines) {
        const t = line.trim();
        if (!t) {
          if (inList) { out.push('</ul>'); inList = false; }
          continue;
        }
        if (t.startsWith('@@CODEBLOCK_')) {
          if (inList) { out.push('</ul>'); inList = false; }
          out.push(t);
          continue;
        }
        const hm = /^(#{1,4})\\s+(.+)$/.exec(t);
        if (hm) {
          if (inList) { out.push('</ul>'); inList = false; }
          out.push('<h3>' + inline(hm[2]) + '</h3>');
          continue;
        }
        const lm = /^(?:[-*•]|\\d+\\.)\\s+(.+)$/.exec(t);
        if (lm) {
          if (!inList) { out.push('<ul>'); inList = true; }
          out.push('<li>' + inline(lm[1]) + '</li>');
          continue;
        }
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<p>' + inline(t) + '</p>');
      }
      if (inList) out.push('</ul>');
      let html = out.join('');
      codeBlocks.forEach((b, i) => { html = html.replace('@@CODEBLOCK_' + i + '@@', b); });
      return html;
    }

    function relTime(ts) {
      if (!ts) return '';
      const diff = Math.max(0, Date.now() - ts);
      const min = Math.floor(diff / 60000);
      if (min < 1) return '刚刚';
      if (min < 60) return min + ' 分钟前';
      const h = Math.floor(min / 60);
      if (h < 24) return h + ' 小时前';
      return Math.floor(h / 24) + ' 天前';
    }

    function clockLabel(ts) {
      const d = new Date(ts);
      const pad = (n) => String(n).padStart(2, '0');
      const now = new Date();
      const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
      if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
      return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
    }

    function isGenericTitle(item) {
      const t = (item.title || '').trim().toLowerCase();
      if (!t || t === 'home' || t === 'home 主对话' || t === '未命名会话' || t === '未命名对话') return true;
      if (item.botName && t === item.botName.toLowerCase()) return true;
      if (item.project && t === item.project.toLowerCase()) return true;
      return false;
    }

    function smartHeadline(item) {
      if (!isGenericTitle(item)) {
        return item.title.length > 56 ? item.title.slice(0, 55) + '…' : item.title;
      }
      const asked = (item.lastAsked || '').replace(/\\s+/g, ' ').trim();
      if (asked) return asked.length > 56 ? asked.slice(0, 55) + '…' : asked;
      const firstLine = (item.lastSaid || '').split('\\n').map(s => s.replace(/^[#*>-]+\\s*/, '').replace(/\\*\\*/g, '').trim()).find(Boolean);
      if (firstLine) return firstLine.length > 56 ? firstLine.slice(0, 55) + '…' : firstLine;
      return item.title || item.project;
    }

    function snoozeTs(preset) {
      const now = Date.now();
      if (preset === '30m') return now + 30 * 60000;
      if (preset === '2h') return now + 120 * 60000;
      const d = new Date(now);
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
      return d.getTime();
    }

    async function api(path, body) {
      const res = await fetch(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return res.json();
    }

    function filteredItems() {
      const snap = state.snapshot;
      if (!snap) return [];
      const q = state.query.trim().toLowerCase();
      return snap.items.filter((it) => {
        if (state.hostFilter !== 'all' && it.hostId !== state.hostFilter) return false;
        if (state.sourceFilter === 'projects' && it.sourceKind !== 'workspace-agent') return false;
        if (state.sourceFilter === 'bots' && it.sourceKind !== 'bot-chat' && it.sourceKind !== 'bot-decision') return false;
        if (state.sourceFilter === 'todos' && it.bucket !== 'todo' && it.sourceKind !== 'custom-todo') return false;
        if (!q) return true;
        return [it.hostName, it.project, it.worktreeName || '', it.branch || '', it.botName || '', it.title, it.lastAsked, it.lastSaid, it.note]
          .join(' ').toLowerCase().includes(q);
      });
    }

    function renderCard(item, showHost) {
      const headline = smartHeadline(item);
      const showAsked = item.lastAsked && !headline.startsWith(item.lastAsked.slice(0, 20));
      const moreOpen = !!state.expandedMore[item.id];
      const full = state.fullContent[item.id];
      const replyOpen = !!state.replyOpen[item.id];
      const noteOpen = !!state.noteOpen[item.id];
      const now = Date.now();
      const canJump = !!(item.workspaceId || (item.botName && item.botChatId) || item.terminalId);
      const canReply = item.sourceKind !== 'custom-todo' && !!(item.orcaSessionId || (item.sessionKind === 'terminal' && item.terminalId));

      const badges = [];
      if (showHost || item.hostId !== 'local') badges.push('<span class="pill">🖥 ' + esc(item.hostName) + '</span>');
      if (item.sourceKind === 'bot-chat' || item.sourceKind === 'bot-decision') {
        badges.push('<span class="pill purple">🤖 ' + esc(item.botName || item.project) + '</span>');
      } else if (item.sourceKind === 'custom-todo') {
        badges.push('<span class="pill accent">📌 ' + esc(item.project || '个人待办') + '</span>');
      } else {
        const label = item.worktreeName && item.worktreeName !== item.project
          ? item.project + ' / ' + item.worktreeName
          : item.project;
        badges.push('<span class="pill accent">📁 ' + esc(label) + '</span>');
        if (item.branch && !label.includes(item.branch)) badges.push('<span class="pill">' + esc(item.branch) + '</span>');
      }
      if (item.escalated) badges.push('<span class="pill danger">超时未处理</span>');
      if (item.reminderDue) badges.push('<span class="pill danger">提醒到点</span>');
      if (item.isBubbledSubagent) badges.push('<span class="pill danger">子任务阻塞</span>');
      if (item.snoozedUntil && item.snoozedUntil > now) badges.push('<span class="pill warning">⏰ ' + esc(clockLabel(item.snoozedUntil)) + '</span>');
      if (item.subagents && item.subagents.length > 0) {
        badges.push('<span class="pill">' + (item.activeSubagentCount > 0 ? '等 ' + item.activeSubagentCount + '/' + item.subagents.length + ' 子任务' : '含 ' + item.subagents.length + ' 子任务') + '</span>');
      }

      let decisionHtml = '';
      if (item.sourceKind === 'bot-decision' && item.decisionQuestions && item.decisionQuestions.length > 0) {
        const picks = state.decisionPick[item.id] || {};
        decisionHtml = '<div class="decision-box">' + item.decisionQuestions.map((q) => {
          const cur = picks[q.prompt] || (q.options.find(o => o.recommended) ? [q.options.find(o => o.recommended).label] : []);
          const opts = q.options.map((o) => {
            const checked = cur.includes(o.label) ? 'checked' : '';
            const type = q.multi ? 'checkbox' : 'radio';
            return '<label class="decision-opt"><input type="' + type + '" name="dec-' + esc(item.id + '-' + q.prompt) + '" ' + checked + ' data-dec-item="' + esc(item.id) + '" data-dec-q="' + esc(q.prompt) + '" data-dec-opt="' + esc(o.label) + '" data-dec-multi="' + (q.multi ? '1' : '0') + '" /><span><strong>' + esc(o.label) + (o.recommended ? ' ★推荐' : '') + '</strong>' + (o.detail ? ' — ' + esc(o.detail) : '') + '</span></label>';
          }).join('');
          return '<div class="decision-q">' + esc(q.prompt) + '</div>' + opts;
        }).join('') +
        '<div class="row" style="margin-top:8px"><input type="text" style="flex:1" placeholder="可选：补充批复意见..." value="' + esc(state.decisionComment[item.id] || '') + '" data-dec-comment="' + esc(item.id) + '" /><button class="btn warning" data-act="decide" data-id="' + esc(item.id) + '">一键批复</button></div></div>';
      }

      const primaryButtons = [];
      if (canJump) primaryButtons.push('<button class="btn primary" data-act="open" data-id="' + esc(item.id) + '">↗ 直达</button>');
      if (item.bucket === 'decision' && canReply && (!item.decisionQuestions || item.decisionQuestions.length === 0)) {
        primaryButtons.push('<button class="btn warning" data-act="toggle-reply" data-id="' + esc(item.id) + '">回复</button>');
      }
      if (item.bucket !== 'archived' && item.bucket !== 'working') {
        primaryButtons.push('<button class="btn success" data-act="archive" data-id="' + esc(item.id) + '">' + (item.sourceKind === 'custom-todo' ? '✓ 完成' : '✓ 验收') + '</button>');
      } else if (item.bucket === 'archived') {
        primaryButtons.push('<button class="btn" data-act="restore" data-id="' + esc(item.id) + '">↩ 恢复</button>');
      }
      primaryButtons.push('<button class="btn ghost" data-act="toggle-more" data-id="' + esc(item.id) + '">' + (moreOpen ? '收起 ▴' : '更多 ▾') + '</button>');

      let moreHtml = '';
      if (moreOpen) {
        const extraBtns = [];
        if (item.sourceKind !== 'custom-todo') extraBtns.push('<button class="btn" data-act="full" data-id="' + esc(item.id) + '">' + (full ? '收起全文' : '看全文') + '</button>');
        if (canReply) extraBtns.push('<button class="btn" data-act="toggle-reply" data-id="' + esc(item.id) + '">原地回复</button>');
        if (item.bucket === 'review' || item.bucket === 'decision') extraBtns.push('<button class="btn" data-act="todo" data-id="' + esc(item.id) + '">📌 转待办</button>');
        if (item.bucket !== 'archived' && item.bucket !== 'working') {
          extraBtns.push('<button class="btn" data-act="snooze-30m" data-id="' + esc(item.id) + '">⏰ 30m</button>');
          extraBtns.push('<button class="btn" data-act="snooze-2h" data-id="' + esc(item.id) + '">⏰ 2h</button>');
          extraBtns.push('<button class="btn" data-act="snooze-tom" data-id="' + esc(item.id) + '">⏰ 明早9点</button>');
          if (item.snoozedUntil) extraBtns.push('<button class="btn ghost" data-act="unsnooze" data-id="' + esc(item.id) + '">取消延后</button>');
        }
        extraBtns.push('<button class="btn" data-act="toggle-note" data-id="' + esc(item.id) + '">📝 备忘</button>');
        if (item.sourceKind === 'custom-todo') extraBtns.push('<button class="btn danger" data-act="delete-todo" data-id="' + esc(item.id) + '">删除</button>');
        moreHtml = '<div class="drawer"><div class="row">' + extraBtns.join('') + '</div></div>';
      }

      const fullHtml = full
        ? '<div class="md-box" style="border:1px solid var(--border)">' + (full.loading ? '正在加载完整回复…' : renderMd(full.content || '')) + '</div>'
        : '';

      const replyHtml = replyOpen
        ? '<div class="drawer"><textarea rows="2" placeholder="直接发送回复给该会话..." data-reply-input="' + esc(item.id) + '">' + esc(state.replyDraft[item.id] || '') + '</textarea><div class="row" style="justify-content:flex-end"><button class="btn ghost" data-act="toggle-reply" data-id="' + esc(item.id) + '">取消</button><button class="btn primary" data-act="send-reply" data-id="' + esc(item.id) + '">发送回复</button></div></div>'
        : '';

      const noteHtml = noteOpen
        ? '<div class="drawer"><div class="row"><input type="text" style="flex:1" placeholder="写一句备忘（例如：等接口部署完再验）" value="' + esc(state.noteDraft[item.id] ?? item.note) + '" data-note-input="' + esc(item.id) + '" /><button class="btn primary" data-act="save-note" data-id="' + esc(item.id) + '">保存</button></div></div>'
        : '';

      return '<div class="card bucket-' + item.bucket + '">' +
        '<div class="card-meta"><div class="row">' + badges.join('') + '</div><span class="muted">' + esc(relTime(item.bucket === 'decision' ? item.enteredBucketAt : item.lastActivityAt)) + '</span></div>' +
        '<h4 class="card-headline">' + esc(headline) + '</h4>' +
        (showAsked ? '<div class="card-asked">💬 上次问：' + esc(item.lastAsked) + '</div>' : '') +
        (item.note ? '<div class="note-banner">📝 备忘：' + esc(item.note) + '</div>' : '') +
        (item.lastSaid ? '<div class="md-box">' + renderMd(item.lastSaid) + '</div>' : '') +
        decisionHtml + fullHtml + replyHtml + noteHtml +
        '<div class="row">' + primaryButtons.join('') + '</div>' + moreHtml +
        '</div>';
    }

    function render() {
      const app = document.getElementById('app');
      const snap = state.snapshot;
      if (!snap) {
        app.innerHTML = '<div class="empty">正在加载跨机器项目与 Bot 数据…</div>';
        return;
      }
      const hosts = snap.hosts || [];
      const showHost = hosts.length > 1;
      const offline = hosts.filter(h => h.status === 'offline');
      const items = filteredItems();
      const buckets = [
        { key: 'decision', title: '🔴 待拍板（阻塞 / 决策）', items: items.filter(i => i.bucket === 'decision') },
        { key: 'review', title: '🟡 待验收（刚跑完未确认）', items: items.filter(i => i.bucket === 'review') },
        { key: 'todo', title: '📌 我的待办（标记 / 稍后提醒）', items: items.filter(i => i.bucket === 'todo') },
        { key: 'working', title: '🔵 进行中', items: items.filter(i => i.bucket === 'working') },
        { key: 'archived', title: '✅ 已归档', items: items.filter(i => i.bucket === 'archived') }
      ];

      let bodyHtml = '';
      if (state.viewMode === 'queue') {
        const activeCount = buckets[0].items.length + buckets[1].items.length + buckets[2].items.length + buckets[3].items.length;
        if (activeCount === 0) bodyHtml += '<div class="empty">🎉 当前全部清空，没有待拍板或待验收事项。</div>';
        for (const b of buckets) {
          if (b.items.length === 0) continue;
          const isCollapsed = !!state.collapsed[b.key];
          bodyHtml += '<div class="section"><div class="section-head" data-toggle-sec="' + b.key + '"><div class="section-title">' + (isCollapsed ? '▸ ' : '▾ ') + b.title + ' <span class="pill">' + b.items.length + '</span></div></div>' +
            (isCollapsed ? '' : '<div class="cards">' + b.items.map(it => renderCard(it, showHost)).join('') + '</div>') +
            '</div>';
        }
      } else {
        const map = new Map();
        for (const it of items.filter(i => i.bucket !== 'archived')) {
          const k = it.hostId + '::' + it.project;
          if (!map.has(k)) map.set(k, { key: k, hostName: it.hostName, project: it.project, items: [] });
          map.get(k).items.push(it);
        }
        const groups = Array.from(map.values()).sort((a, b) => a.project.localeCompare(b.project, 'zh-CN'));
        if (groups.length === 0) bodyHtml = '<div class="empty">当前筛选条件下暂无活跃项目或 Bot。</div>';
        for (const g of groups) {
          const isCollapsed = !!state.collapsed['grp:' + g.key];
          const label = showHost ? '[' + g.hostName + '] ' + g.project : g.project;
          bodyHtml += '<div class="section"><div class="section-head" data-toggle-sec="grp:' + esc(g.key) + '"><div class="section-title">' + (isCollapsed ? '▸ ' : '▾ ') + esc(label) + ' <span class="pill">' + g.items.length + '</span></div></div>' +
            (isCollapsed ? '' : '<div class="cards">' + g.items.map(it => renderCard(it, false)).join('') + '</div>') +
            '</div>';
        }
      }

      const addTodoHtml = state.showAddTodo
        ? '<div class="add-todo-box"><div class="row between"><strong>新建自由待办</strong><button class="btn ghost" data-act="toggle-add">关闭</button></div>' +
          '<input type="text" id="todo-title" placeholder="记一件怕忘的事..." value="' + esc(state.todoDraft.title) + '" />' +
          '<input type="text" id="todo-note" placeholder="补充备注（可选）" value="' + esc(state.todoDraft.note) + '" />' +
          '<div class="row"><select id="todo-link"><option value="current"' + (state.todoDraft.link === 'current' ? ' selected' : '') + '>关联当前工作区' + (snap.focusedWorkspace ? '（' + esc(snap.focusedWorkspace.botName ? 'Bot·' + snap.focusedWorkspace.botName : snap.focusedWorkspace.project || snap.focusedWorkspace.displayName) + '）' : '') + '</option><option value="none"' + (state.todoDraft.link === 'none' ? ' selected' : '') + '>不关联（个人待办）</option></select>' +
          '<select id="todo-remind"><option value="none">不设提醒</option><option value="30m">30 分钟后</option><option value="2h">2 小时后</option><option value="tomorrow9">明天 09:00</option></select>' +
          '<button class="btn primary" data-act="save-todo">保存待办</button></div></div>'
        : '';

      const hostOpts = '<option value="all">全部机器（' + hosts.length + '）</option>' +
        hosts.map(h => '<option value="' + esc(h.id) + '"' + (state.hostFilter === h.id ? ' selected' : '') + '>' + esc(h.name) + (h.status === 'offline' ? '（离线）' : '') + '</option>').join('');

      app.innerHTML =
        '<div class="topbar">' +
          '<div class="row between">' +
            '<div class="title"><span class="live-dot ' + (state.connected ? '' : 'off') + '"></span>专注收件箱 · 独立看板</div>' +
            '<div class="row">' +
              '<button class="btn ' + (snap.pinSidebar ? 'active' : '') + '" data-act="toggle-pin" title="切换工作区时让 Orca 右侧栏自动保持在本插件">📌 ' + (snap.pinSidebar ? '右侧栏已钉住' : '钉住右侧栏') + '</button>' +
              '<button class="btn primary" data-act="toggle-add">+ 记待办</button>' +
              '<button class="btn" data-act="refresh">↻ 刷新</button>' +
              '<button class="btn ghost" data-act="toggle-theme" title="切换明暗主题">◐</button>' +
            '</div>' +
          '</div>' +
          '<div class="stats">' +
            '<span class="pill ' + (snap.counts.decision > 0 ? 'danger' : '') + '">🔴 拍板 ' + snap.counts.decision + '</span>' +
            '<span class="pill ' + (snap.counts.review > 0 ? 'warning' : '') + '">🟡 待验 ' + snap.counts.review + '</span>' +
            '<span class="pill ' + (snap.counts.todo > 0 ? 'accent' : '') + '">📌 待办 ' + snap.counts.todo + '</span>' +
            '<span class="pill purple">🔵 运行 ' + snap.counts.working + '</span>' +
            '<span class="muted">更新于 ' + esc(relTime(snap.updatedAt)) + '</span>' +
            (offline.length ? '<span class="muted">· 离线：' + esc(offline.map(h => h.name).join('、')) + '</span>' : '') +
          '</div>' +
          '<div class="controls">' +
            '<div class="tabs"><button class="tab ' + (state.viewMode === 'queue' ? 'active' : '') + '" data-view="queue">按行动队列</button><button class="tab ' + (state.viewMode === 'grouped' ? 'active' : '') + '" data-view="grouped">按项目 / Bot 分组</button></div>' +
            '<input type="search" id="search-input" placeholder="搜项目、Worktree、Bot、机器或回复内容..." value="' + esc(state.query) + '" />' +
            '<select id="source-select"><option value="all"' + (state.sourceFilter === 'all' ? ' selected' : '') + '>全部来源</option><option value="projects"' + (state.sourceFilter === 'projects' ? ' selected' : '') + '>仅项目 & Worktree</option><option value="bots"' + (state.sourceFilter === 'bots' ? ' selected' : '') + '>仅 Bot & 决策</option><option value="todos"' + (state.sourceFilter === 'todos' ? ' selected' : '') + '>仅我的待办</option></select>' +
            (hosts.length > 1 ? '<select id="host-select">' + hostOpts + '</select>' : '') +
          '</div>' +
        '</div>' +
        addTodoHtml + bodyHtml;
    }

    document.addEventListener('input', (e) => {
      const t = e.target;
      if (t.id === 'search-input') { state.query = t.value; render(); document.getElementById('search-input')?.focus(); return; }
      if (t.id === 'todo-title') { state.todoDraft.title = t.value; return; }
      if (t.id === 'todo-note') { state.todoDraft.note = t.value; return; }
      if (t.dataset.replyInput) { state.replyDraft[t.dataset.replyInput] = t.value; return; }
      if (t.dataset.noteInput) { state.noteDraft[t.dataset.noteInput] = t.value; return; }
      if (t.dataset.decComment) { state.decisionComment[t.dataset.decComment] = t.value; return; }
    });

    document.addEventListener('change', (e) => {
      const t = e.target;
      if (t.id === 'source-select') { state.sourceFilter = t.value; localStorage.setItem('inbox.sourceFilter', t.value); render(); return; }
      if (t.id === 'host-select') { state.hostFilter = t.value; localStorage.setItem('inbox.hostFilter', t.value); render(); return; }
      if (t.id === 'todo-link') { state.todoDraft.link = t.value; return; }
      if (t.id === 'todo-remind') { state.todoDraft.remind = t.value; return; }
      if (t.dataset.decItem) {
        const id = t.dataset.decItem, q = t.dataset.decQ, opt = t.dataset.decOpt, multi = t.dataset.decMulti === '1';
        state.decisionPick[id] = state.decisionPick[id] || {};
        if (multi) {
          const prev = state.decisionPick[id][q] || [];
          state.decisionPick[id][q] = t.checked ? [...prev.filter(x => x !== opt), opt] : prev.filter(x => x !== opt);
        } else {
          state.decisionPick[id][q] = [opt];
        }
      }
    });

    document.addEventListener('click', async (e) => {
      const viewBtn = e.target.closest('[data-view]');
      if (viewBtn) { state.viewMode = viewBtn.dataset.view; localStorage.setItem('inbox.viewMode', state.viewMode); render(); return; }

      const sec = e.target.closest('[data-toggle-sec]');
      if (sec) { const k = sec.dataset.toggleSec; state.collapsed[k] = !state.collapsed[k]; render(); return; }

      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const id = btn.dataset.id;

      if (act === 'toggle-theme') {
        state.theme = state.theme === 'dark' ? 'light' : 'dark';
        localStorage.setItem('inbox.theme', state.theme);
        document.documentElement.dataset.theme = state.theme;
        return;
      }
      if (act === 'toggle-add') { state.showAddTodo = !state.showAddTodo; render(); return; }
      if (act === 'refresh') { state.snapshot = await api('/api/snapshot?refresh=1'); toast('已刷新全部机器与 Bot'); render(); return; }
      if (act === 'toggle-pin') {
        state.snapshot = await api('/api/set-pin', { pinned: !state.snapshot.pinSidebar });
        toast(state.snapshot.pinSidebar ? '已开启：切换会话自动钉住右侧栏' : '已取消右侧栏自动钉住');
        render(); return;
      }
      if (act === 'save-todo') {
        const title = state.todoDraft.title.trim();
        if (!title) { toast('请先输入待办内容'); return; }
        const fw = state.snapshot?.focusedWorkspace;
        const linkCurrent = state.todoDraft.link === 'current' && fw;
        const remindAt = state.todoDraft.remind === 'none' ? null : snoozeTs(state.todoDraft.remind);
        state.snapshot = await api('/api/todo-add', {
          title,
          note: state.todoDraft.note.trim(),
          hostId: linkCurrent ? fw.hostId : 'local',
          hostName: linkCurrent ? fw.hostName : '本机',
          project: linkCurrent ? (fw.botName ? 'Bot · ' + fw.botName : fw.project || fw.displayName) : '个人待办',
          workspaceId: linkCurrent ? fw.workspaceId : null,
          botName: linkCurrent ? fw.botName : null,
          remindAt
        });
        state.todoDraft = { title: '', note: '', link: 'current', remind: 'none' };
        state.showAddTodo = false;
        toast('已加入「📌 我的待办」');
        render(); return;
      }
      if (act === 'open') {
        const res = await api('/api/open', { itemId: id });
        toast(res.ok ? '已跳转到 Orca 目标会话' : (res.message || '跳转失败'));
        return;
      }
      if (act === 'toggle-more') { state.expandedMore[id] = !state.expandedMore[id]; render(); return; }
      if (act === 'toggle-reply') { state.replyOpen[id] = !state.replyOpen[id]; render(); return; }
      if (act === 'toggle-note') { state.noteOpen[id] = !state.noteOpen[id]; render(); return; }
      if (act === 'full') {
        if (state.fullContent[id]) { delete state.fullContent[id]; render(); return; }
        state.fullContent[id] = { loading: true }; render();
        const res = await api('/api/read-full', { itemId: id });
        state.fullContent[id] = { loading: false, content: res.content || res.error || '加载失败' };
        render(); return;
      }
      if (act === 'send-reply') {
        const text = (state.replyDraft[id] || '').trim();
        if (!text) return;
        const res = await api('/api/reply', { itemId: id, text });
        if (res.ok) {
          state.replyDraft[id] = '';
          state.replyOpen[id] = false;
          if (res.snapshot) state.snapshot = res.snapshot;
          toast('已发送回复');
          render();
        } else {
          toast(res.message || '发送失败');
        }
        return;
      }
      if (act === 'decide') {
        const item = state.snapshot.items.find(x => x.id === id);
        if (!item) return;
        const picks = state.decisionPick[id] || {};
        const answers = (item.decisionQuestions || []).map(q => ({
          prompt: q.prompt,
          selected: picks[q.prompt] || (q.options.find(o => o.recommended) ? [q.options.find(o => o.recommended).label] : [])
        }));
        const comment = (state.decisionComment[id] || '').trim();
        const res = await api('/api/decide', { itemId: id, answers, ...(comment ? { comment } : {}) });
        if (res.ok) {
          state.decisionComment[id] = '';
          if (res.snapshot) state.snapshot = res.snapshot;
          toast('已提交批复');
          render();
        } else {
          toast(res.message || '批复失败');
        }
        return;
      }
      if (act === 'save-note') {
        state.snapshot = await api('/api/set-note', { itemId: id, note: state.noteDraft[id] || '' });
        state.noteOpen[id] = false;
        toast('已保存备忘');
        render(); return;
      }
      if (act === 'archive') { state.snapshot = await api('/api/set-state', { itemId: id, action: 'archive' }); toast('已验收归档'); render(); return; }
      if (act === 'restore') {
        const item = state.snapshot.items.find(x => x.id === id);
        state.snapshot = await api('/api/set-state', { itemId: id, action: item?.sourceKind === 'custom-todo' ? 'todo' : 'review' });
        toast('已恢复'); render(); return;
      }
      if (act === 'todo') { state.snapshot = await api('/api/set-state', { itemId: id, action: 'todo' }); toast('已转入「📌 我的待办」'); render(); return; }
      if (act === 'snooze-30m') { state.snapshot = await api('/api/set-state', { itemId: id, action: 'snooze', snoozeUntil: snoozeTs('30m') }); toast('已延后 30 分钟提醒'); render(); return; }
      if (act === 'snooze-2h') { state.snapshot = await api('/api/set-state', { itemId: id, action: 'snooze', snoozeUntil: snoozeTs('2h') }); toast('已延后 2 小时提醒'); render(); return; }
      if (act === 'snooze-tom') { state.snapshot = await api('/api/set-state', { itemId: id, action: 'snooze', snoozeUntil: snoozeTs('tomorrow9') }); toast('已延后至明天 09:00 提醒'); render(); return; }
      if (act === 'unsnooze') { state.snapshot = await api('/api/set-state', { itemId: id, action: 'unsnooze' }); toast('已取消延后'); render(); return; }
      if (act === 'delete-todo') { state.snapshot = await api('/api/todo-delete', { todoId: id }); toast('已删除待办'); render(); return; }
    });

    async function boot() {
      try {
        state.snapshot = await api('/api/snapshot');
        state.connected = true;
        render();
      } catch {
        toast('连接失败，正在重试...');
      }
      const es = new EventSource('/api/events');
      es.onopen = () => { state.connected = true; render(); };
      es.onerror = () => { state.connected = false; render(); };
      es.onmessage = (ev) => {
        try {
          state.snapshot = JSON.parse(ev.data);
          state.connected = true;
          render();
        } catch {}
      };
    }
    boot();
  </script>
</body>
</html>`
}

export async function startLocalWebServer(
  preferredPort: number,
  bridge: WebDashboardBridge
): Promise<LocalWebServerHandle> {
  const sseClients = new Set<ServerResponse>()

  const server: Server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
      const path = urlObj.pathname

      if (req.method === 'GET' && path === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        res.end(renderDashboardHtml())
        return
      }

      if (req.method === 'GET' && path === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
        res.write(': connected\n\n')
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      if (req.method === 'GET' && path === '/api/snapshot') {
        const refresh = urlObj.searchParams.get('refresh') === '1'
        const snap = await bridge.getSnapshot(refresh)
        sendJson(res, 200, snap)
        return
      }

      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        if (path === '/api/open') {
          sendJson(res, 200, await bridge.openItem(String(body.itemId || '')))
          return
        }
        if (path === '/api/read-full') {
          sendJson(res, 200, await bridge.readFull(String(body.itemId || '')))
          return
        }
        if (path === '/api/reply') {
          sendJson(res, 200, await bridge.reply(String(body.itemId || ''), String(body.text || '')))
          return
        }
        if (path === '/api/decide') {
          sendJson(
            res,
            200,
            await bridge.decide(
              String(body.itemId || ''),
              Array.isArray(body.answers) ? (body.answers as DecisionAnswerInput[]) : [],
              typeof body.comment === 'string' ? body.comment : undefined
            )
          )
          return
        }
        if (path === '/api/set-state') {
          sendJson(
            res,
            200,
            await bridge.setState({
              itemId: String(body.itemId || ''),
              action: body.action as 'archive' | 'review' | 'todo' | 'snooze' | 'unsnooze',
              snoozeUntil: typeof body.snoozeUntil === 'number' ? body.snoozeUntil : undefined,
              note: typeof body.note === 'string' ? body.note : undefined
            })
          )
          return
        }
        if (path === '/api/set-note') {
          sendJson(res, 200, await bridge.setNote(String(body.itemId || ''), String(body.note || '')))
          return
        }
        if (path === '/api/todo-add') {
          sendJson(
            res,
            200,
            await bridge.todoAdd({
              title: String(body.title || ''),
              note: typeof body.note === 'string' ? body.note : undefined,
              hostId: typeof body.hostId === 'string' ? body.hostId : undefined,
              hostName: typeof body.hostName === 'string' ? body.hostName : undefined,
              project: typeof body.project === 'string' ? body.project : undefined,
              workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : null,
              botName: typeof body.botName === 'string' ? body.botName : null,
              remindAt: typeof body.remindAt === 'number' ? body.remindAt : null
            })
          )
          return
        }
        if (path === '/api/todo-delete') {
          sendJson(res, 200, await bridge.todoDelete(String(body.todoId || '')))
          return
        }
        if (path === '/api/set-pin') {
          sendJson(res, 200, await bridge.setPinSidebar(Boolean(body.pinned)))
          return
        }
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  const bindPort = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        const addr = server.address()
        resolve(typeof addr === 'object' && addr ? addr.port : port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })

  let actualPort: number
  try {
    actualPort = await bindPort(preferredPort)
  } catch {
    // Port in use: fall back to an ephemeral free localhost port
    actualPort = await bindPort(0)
  }

  const url = `http://127.0.0.1:${actualPort}`

  return {
    url,
    broadcast(snapshot: InboxSnapshot) {
      const line = `data: ${JSON.stringify(snapshot)}\n\n`
      for (const client of sseClients) {
        try {
          client.write(line)
        } catch {
          sseClients.delete(client)
        }
      }
    },
    async close() {
      for (const client of sseClients) {
        try {
          client.end()
        } catch {
          // ignore
        }
      }
      sseClients.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
