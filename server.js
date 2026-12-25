const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || '*';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const usePostgres = Boolean(process.env.DATABASE_URL);
const isRenderEnvironment = Boolean(
    process.env.RENDER ||
    process.env.RENDER_SERVICE_ID ||
    process.env.RENDER_EXTERNAL_URL
);
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DATABASE_FILE = path.join(DATA_DIR, 'messages.db');

let database;
let pool;
let legacyNameColumn = false;
let postgresMessageColumns = new Set();

async function initializeDatabase() {
    if (!usePostgres && isRenderEnvironment) {
        throw new Error('Render 环境必须配置 DATABASE_URL，不能使用临时 SQLite 存储留言');
    }

    if (usePostgres) {
        pool = new Pool({
            connectionString: process.env.DATABASE_URL,
            ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false }
        });
        await pool.query(`
            CREATE TABLE IF NOT EXISTS messages (
                id SERIAL PRIMARY KEY,
                company_name TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `);
        // 健壮迁移：兼容历史遗留表。先确认 name 列是否存在再回填，
        // 否则纯 company_name 结构的新表会因引用不存在的列而启动失败。
        const { rows: legacyNameRows } = await pool.query(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_name = 'messages' AND column_name = 'name'
        `);
        const hasLegacyNameColumn = legacyNameRows.length > 0;
        await pool.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS company_name TEXT');
        if (hasLegacyNameColumn) {
            await pool.query('UPDATE messages SET company_name = name WHERE company_name IS NULL AND name IS NOT NULL');
        }
        await pool.query("UPDATE messages SET company_name = '未知' WHERE company_name IS NULL");
        await pool.query('ALTER TABLE messages ALTER COLUMN company_name SET NOT NULL');
        await pool.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS phone TEXT');
        await pool.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS source TEXT');
        await pool.query("UPDATE messages SET source = 'main' WHERE source IS NULL");
        await pool.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS status TEXT');
        await pool.query("UPDATE messages SET status = 'new' WHERE status IS NULL");
        const currentColumns = await pool.query(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_name = 'messages' AND column_name IN ('name', 'company_name')
        `);
        postgresMessageColumns = new Set(currentColumns.rows.map(row => row.column_name));
        legacyNameColumn = postgresMessageColumns.has('name');
        await backfillPhoneFromContent();
        return;
    }

    fs.mkdirSync(DATA_DIR, { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    database = new DatabaseSync(DATABASE_FILE);
    database.exec(`
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_name TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    const columns = database.prepare('PRAGMA table_info(messages)').all();
    const hasCompanyName = columns.some(column => column.name === 'company_name');
    const hasLegacyName = columns.some(column => column.name === 'name');
    const hasPhone = columns.some(column => column.name === 'phone');
    legacyNameColumn = hasLegacyName;
    if (hasLegacyName && !hasCompanyName) {
        database.exec('ALTER TABLE messages ADD COLUMN company_name TEXT');
        database.exec('UPDATE messages SET company_name = name WHERE company_name IS NULL');
    }
    if (!hasPhone) {
        database.exec('ALTER TABLE messages ADD COLUMN phone TEXT');
    }
    const hasSource = columns.some(column => column.name === 'source');
    if (!hasSource) {
        database.exec('ALTER TABLE messages ADD COLUMN source TEXT');
    }
    database.exec("UPDATE messages SET source = 'main' WHERE source IS NULL");
    const hasStatus = columns.some(column => column.name === 'status');
    if (!hasStatus) {
        database.exec('ALTER TABLE messages ADD COLUMN status TEXT');
    }
    database.exec("UPDATE messages SET status = 'new' WHERE status IS NULL");
    await backfillPhoneFromContent();
}

// 一次性历史数据修复：旧版前端把电话拼进了 content（"电话：xxx\n正文"）而 phone 列为空。
// 把电话拆回 phone 列、content 仅保留正文。幂等：只处理 phone 为空且 content 以"电话："开头的行。
async function backfillPhoneFromContent() {
    const rows = usePostgres
        ? (await pool.query("SELECT id, content FROM messages WHERE (phone IS NULL OR phone = '') AND content LIKE '电话：%'")).rows
        : database.prepare("SELECT id, content FROM messages WHERE (phone IS NULL OR phone = '') AND content LIKE '电话：%'").all();
    let fixed = 0;
    for (const row of rows) {
        const m = /^电话：\s*([^\n]+)\n?([\s\S]*)$/.exec(row.content);
        if (!m) continue;
        const phone = m[1].trim();
        const rest = m[2].trim();
        if (!phone) continue;
        if (usePostgres) {
            await pool.query('UPDATE messages SET phone = $1, content = $2 WHERE id = $3', [phone, rest, row.id]);
        } else {
            database.prepare('UPDATE messages SET phone = ?, content = ? WHERE id = ?').run(phone, rest, row.id);
        }
        fixed++;
    }
    if (fixed) console.log(`历史留言电话字段修复：${fixed} 条`);
}

async function getMessages() {
    if (usePostgres) {
        const result = await pool.query(`
            SELECT id, company_name, phone, content, created_at, source, status
            FROM messages
            ORDER BY id DESC
        `);
        return result.rows;
    }

    return database.prepare(`
        SELECT id, company_name, phone, content, created_at, source, status
        FROM messages
        ORDER BY id DESC
    `).all();
}

async function saveMessage(companyName, content, phone, source) {
    if (usePostgres) {
        // 动态 INSERT：根据当前实际表结构构建，兼容任意历史改造过的表。
        // 有 name 列时同步写入，保证历史兼容查询仍可用。
        const { rows: columns } = await pool.query(`
            SELECT column_name, is_nullable, column_default
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'messages'
            ORDER BY ordinal_position
        `);

        const insertColumns = [];
        const insertValues = [];
        for (const column of columns) {
            if (column.column_name === 'id') continue;
            if (column.column_name === 'company_name' || column.column_name === 'name') {
                insertColumns.push(column.column_name);
                insertValues.push(companyName);
                continue;
            }
            if (column.column_name === 'content') {
                insertColumns.push(column.column_name);
                insertValues.push(content);
                continue;
            }
            if (column.column_name === 'phone') {
                insertColumns.push(column.column_name);
                insertValues.push(phone || null);
                continue;
            }
            if (column.column_name === 'source') {
                insertColumns.push(column.column_name);
                insertValues.push(source || 'main');
                continue;
            }
            if (column.column_name === 'status') {
                insertColumns.push(column.column_name);
                insertValues.push('new');
                continue;
            }
            // 未识别的列：仅当必填且无默认值时干预，否则交给数据库默认值填
            if (column.is_nullable === 'NO' && !column.column_default) {
                throw new Error(`messages 表存在未知必填字段：${column.column_name}，请人工处理`);
            }
        }

        const placeholders = insertValues.map((_, index) => `$${index + 1}`).join(', ');
        const result = await pool.query(
            `INSERT INTO messages (${insertColumns.join(', ')})
             VALUES (${placeholders}) RETURNING id`,
            insertValues
        );
        return result.rows[0].id;
    }

    const insertCols = ['company_name', 'content', 'phone', 'source', 'status'];
    const insertVals = [companyName, content, phone || null, source || 'main', 'new'];
    if (legacyNameColumn) {
        insertCols.unshift('name');
        insertVals.unshift(companyName);
    }
    const placeholders = insertCols.map(() => '?').join(', ');
    const result = database.prepare(
        `INSERT INTO messages (${insertCols.join(', ')}) VALUES (${placeholders})`
    ).run(...insertVals);
    return Number(result.lastInsertRowid);
}

// POST 防刷限流：按客户端 IP 的滑动窗口（单实例内存，留言板流量小足够）
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = Number(process.env.RATE_LIMIT_MAX || 5);
const rateBuckets = new Map();
function getClientIp(request) {
    const fwd = String(request.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return fwd || (request.socket && request.socket.remoteAddress) || 'unknown';
}
function isRateLimited(ip) {
    const now = Date.now();
    const list = (rateBuckets.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
    if (list.length >= RATE_MAX) { rateBuckets.set(ip, list); return true; }
    list.push(now);
    rateBuckets.set(ip, list);
    return false;
}

async function deleteMessage(id) {
    if (usePostgres) {
        const r = await pool.query('DELETE FROM messages WHERE id = $1 RETURNING id', [id]);
        return r.rows.length > 0;
    }
    const r = database.prepare('DELETE FROM messages WHERE id = ?').run(id);
    return Number(r.changes) > 0;
}

async function updateMessageStatus(id, status) {
    if (usePostgres) {
        const r = await pool.query('UPDATE messages SET status = $1 WHERE id = $2 RETURNING id', [status, id]);
        return r.rows.length > 0;
    }
    const r = database.prepare('UPDATE messages SET status = ? WHERE id = ?').run(status, id);
    return Number(r.changes) > 0;
}

function buildMessagesCsv(messages) {
    const headers = ['id', 'company_name', 'phone', 'content', 'source', 'status', 'created_at'];
    const esc = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s; };
    const lines = [headers.join(',')];
    for (const m of messages) {
        lines.push([m.id, m.company_name, m.phone ?? '', m.content, m.source ?? 'main', m.status ?? 'new', formatTimestamp(m.created_at)].map(esc).join(','));
    }
    return '\ufeff' + lines.join('\r\n');
}

function sendAdminUnauthorized(request, response) {
    response.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'WWW-Authenticate': 'Basic realm="message-admin"',
        'Cache-Control': 'no-store'
    });
    response.end(JSON.stringify({ error: '未授权' }));
}

function sendJson(response, statusCode, payload) {
    const body = JSON.stringify(payload);
    response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': FRONTEND_ORIGIN,
        'Vary': 'Origin',
        'Cache-Control': 'no-store'
    });
    response.end(body);
}

function escapeHtml(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function sourceLabel(value) {
    if (String(value || 'main') === 'ai') {
        return '<span style="padding:2px 8px;border-radius:999px;background:#ede9fe;color:#6d28d9;font-size:12px;">AI 主页</span>';
    }
    return '<span style="padding:2px 8px;border-radius:999px;background:#e0f2fe;color:#075985;font-size:12px;">主站</span>';
}

function statusBadge(value) {
    if (String(value || 'new') === 'done') {
        return '<span style="padding:2px 8px;border-radius:999px;background:#dcfce7;color:#166534;font-size:12px;">已处理</span>';
    }
    return '<span style="padding:2px 8px;border-radius:999px;background:#fef9c3;color:#854d0e;font-size:12px;">待处理</span>';
}

function getRequestPath(request) {
    try {
        const pathname = new URL(request.url, 'http://localhost').pathname;
        return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
    } catch {
        return request.url;
    }
}

// 浏览器地址栏访问会带 text/html（此时渲染表格页）；前端 fetch / curl 默认是 */*（继续返回 JSON）。
function wantsHtml(request) {
    const accept = String(request.headers.accept || '').toLowerCase();
    return accept.includes('text/html') || accept.includes('application/xhtml+xml');
}

function formatTimestamp(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value ?? '');
    return date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function hasBasicAdminAccess(request) {
    const authorization = request.headers.authorization || '';
    if (!authorization.startsWith('Basic ')) return false;

    const credentials = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
    const separator = credentials.indexOf(':');
    if (separator < 0) return false;

    const user = credentials.slice(0, separator);
    const pass = credentials.slice(separator + 1);
    return Boolean(ADMIN_PASS) && user === ADMIN_USER && pass === ADMIN_PASS;
}

const ADMIN_PAGE_STYLE = `
        :root { color-scheme: light; }
        body { margin: 0; padding: 32px; color: #222; background: #f4f6f8; font: 14px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
        main { max-width: 1200px; margin: 0 auto; }
        h1 { margin: 0; font-size: 22px; }
        p { color: #667085; margin: 0; }
        .toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin: 16px 0; }
        .toolbar .stats { margin-right: auto; color: #475467; }
        .btn { display: inline-block; padding: 7px 14px; color: #344054; background: #fff; border: 1px solid #d0d5dd; border-radius: 8px; text-decoration: none; font-size: 13px; }
        .btn:hover { background: #f9fafb; }
        .table-wrap { overflow-x: auto; background: #fff; border: 1px solid #dfe3e8; border-radius: 10px; box-shadow: 0 4px 16px rgba(16, 24, 40, .06); }
        table { width: 100%; border-collapse: collapse; min-width: 720px; }
        th, td { padding: 14px 16px; text-align: left; vertical-align: top; border-bottom: 1px solid #eaecf0; }
        th { color: #344054; background: #f9fafb; font-weight: 600; white-space: nowrap; }
        td:nth-child(1) { color: #98a2b3; }
        td:nth-child(3) { white-space: nowrap; color: #475467; }
        td:nth-child(4) { white-space: nowrap; }
        td:nth-child(6) { color: #667085; white-space: nowrap; }
        td:nth-child(7) { white-space: nowrap; }
        td.actions { white-space: nowrap; }
        .mini { padding: 4px 10px; margin-right: 6px; font-size: 12px; color: #344054; background: #fff; border: 1px solid #d0d5dd; border-radius: 6px; cursor: pointer; }
        .mini:hover { background: #f9fafb; }
        .mini.danger { color: #b42318; border-color: #f4a4a0; }
        .mini.danger:hover { background: #fef3f2; }
        tbody tr:hover { background: #fcfcfd; }
        tbody tr:last-child td { border-bottom: 0; }
        pre { margin: 0; white-space: pre-wrap; word-break: break-word; font: inherit; color: #344054; }
        .empty { padding: 40px; text-align: center; color: #98a2b3; }
        .notice { max-width: 680px; padding: 28px 32px; background: #fff; border: 1px solid #dfe3e8; border-radius: 12px; }
        .notice h1 { margin-bottom: 12px; }
        .notice p { line-height: 1.8; }
        .notice.error h1 { color: #b42318; }
        code { padding: 2px 6px; background: #f2f4f7; border-radius: 6px; font-size: 13px; }
`;

function sendAdminPage(response, statusCode, title, contentHtml, extraHeaders = {}) {
    const body = `<!doctype html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <style>${ADMIN_PAGE_STYLE}</style>
</head>
<body>
    <main>
${contentHtml}
    </main>
</body>
</html>`;
    response.writeHead(statusCode, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        ...extraHeaders
    });
    response.end(body);
}

function sendMessagesTable(response, messages) {
    const rows = messages.map(message => `        <tr>
            <td>${escapeHtml(message.id)}</td>
            <td>${escapeHtml(message.company_name)}</td>
            <td>${escapeHtml(message.phone)}</td>
            <td>${sourceLabel(message.source)}</td>
            <td><pre>${escapeHtml(message.content)}</pre></td>
            <td>${escapeHtml(formatTimestamp(message.created_at))}</td>
            <td>${statusBadge(message.status)}</td>
            <td class="actions">
                <button class="mini" onclick="toggleStatus(${message.id}, '${escapeHtml(message.status || 'new')}')">${message.status === 'done' ? '标记未处理' : '标记已处理'}</button>
                <button class="mini danger" onclick="delMsg(${message.id})">删除</button>
            </td>
        </tr>`).join('\n');

    const content = `        <h1>留言管理</h1>
        <div class="toolbar">
            <span class="stats">共 ${messages.length} 条留言 · 待处理 ${messages.filter(m => (m.status || 'new') !== 'done').length} · 按提交时间倒序</span>
            <a class="btn" href="/admin/export.csv">导出 CSV</a>
            <a class="btn" href="/admin">刷新</a>
            <a class="btn" href="/">返回主页</a>
        </div>
        <div class="table-wrap">
            <table>
                <thead><tr><th>ID</th><th>公司名</th><th>电话</th><th>来源</th><th>留言内容</th><th>提交时间</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
${rows || '            <tr><td class="empty" colspan="8">暂无留言</td></tr>'}
                </tbody>
            </table>
        </div>
        <script>
        async function delMsg(id){ if(!confirm('确定删除留言 #'+id+' ？此操作不可恢复。')) return; const r=await fetch('/api/admin/messages/'+id,{method:'DELETE'}); if(r.ok){location.reload();}else{alert('删除失败');} }
        async function toggleStatus(id,cur){ const next=cur==='done'?'new':'done'; const r=await fetch('/api/admin/messages/'+id+'/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({status:next})}); if(r.ok){location.reload();}else{alert('操作失败');} }
        </script>`;

    sendAdminPage(response, 200, '留言管理 · 个人主页后台', content);
}

// 未认证时必须给出 HTML 401，浏览器才会弹出登录框并在通过后渲染表格。
function sendAdminLoginChallenge(response, wrongCredentials = false) {
    const hint = wrongCredentials
        ? `用户名默认 <code>${escapeHtml(ADMIN_USER)}</code>，密码为 Render 环境变量 <code>ADMIN_PASS</code> 的值。`
        : `在弹出的登录框中输入用户名 <code>${escapeHtml(ADMIN_USER)}</code> 和 <code>ADMIN_PASS</code> 密码，即可查看留言表格。`;
    const notConfigured = ADMIN_PASS
        ? ''
        : `<p><strong>注意：</strong>当前服务未检测到 <code>ADMIN_PASS</code> 环境变量，任何密码都无法通过校验。请在 Render 服务的 Environment 中配置 <code>ADMIN_PASS</code> 后重新部署。</p>`;

    const content = `        <div class="notice${wrongCredentials ? ' error' : ''}">
            <h1>${wrongCredentials ? '账号或密码错误' : '需要登录'}</h1>
            <p>留言板后台需要 Basic 认证。${hint}</p>
            ${notConfigured}
            <p><a class="btn" href="/">返回主页</a></p>
        </div>`;

    sendAdminPage(
        response,
        401,
        wrongCredentials ? '登录失败' : '留言后台登录',
        content,
        wrongCredentials ? {} : { 'WWW-Authenticate': 'Basic realm="message-admin"' }
    );
}

function serveIndex(response) {
    fs.readFile(path.join(ROOT_DIR, 'index.html'), (error, content) => {
        if (error) {
            sendJson(response, 500, { error: '主页加载失败' });
            return;
        }

        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(content);
    });
}

function readRequestBody(request) {
    return new Promise((resolve, reject) => {
        let body = '';

        request.setEncoding('utf8');
        request.on('data', chunk => {
            body += chunk;
            if (body.length > 100 * 1024) {
                reject(new Error('请求内容过大'));
                request.destroy();
            }
        });
        request.on('end', () => resolve(body));
        request.on('error', reject);
    });
}

async function handleRequest(request, response) {
    const pathname = getRequestPath(request);

    if (request.method === 'GET' && pathname === '/health') {
        sendJson(response, 200, { ok: true });
        return;
    }

    if (request.method === 'OPTIONS') {
        response.writeHead(204, {
            'Access-Control-Allow-Origin': FRONTEND_ORIGIN,
            'Vary': 'Origin',
            'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        response.end();
        return;
    }

    // 后台 JSON 数据（供程序调用）
    if (request.method === 'GET' && pathname === '/api/admin/messages') {
        if (!hasBasicAdminAccess(request)) {
            if (wantsHtml(request)) {
                sendAdminLoginChallenge(response, (request.headers.authorization || '').startsWith('Basic '));
                return;
            }
            response.writeHead(401, {
                'Content-Type': 'application/json; charset=utf-8',
                'WWW-Authenticate': 'Basic realm="message-admin"',
                'Cache-Control': 'no-store'
            });
            response.end(JSON.stringify({ error: '未授权' }));
            return;
        }

        sendJson(response, 200, await getMessages());
        return;
    }

    // 后台：删除单条留言
    const adminMsgMatch = pathname.match(/^\/api\/admin\/messages\/(\d+)$/);
    if (adminMsgMatch && request.method === 'DELETE') {
        if (!hasBasicAdminAccess(request)) { sendAdminUnauthorized(request, response); return; }
        const ok = await deleteMessage(Number(adminMsgMatch[1]));
        sendJson(response, ok ? 200 : 404, ok ? { deleted: true } : { error: '留言不存在' });
        return;
    }

    // 后台：切换处理状态
    const adminStatusMatch = pathname.match(/^\/api\/admin\/messages\/(\d+)\/status$/);
    if (adminStatusMatch && request.method === 'POST') {
        if (!hasBasicAdminAccess(request)) { sendAdminUnauthorized(request, response); return; }
        let body;
        try { body = JSON.parse(await readRequestBody(request)); } catch { body = {}; }
        const status = body.status === 'done' ? 'done' : 'new';
        const ok = await updateMessageStatus(Number(adminStatusMatch[1]), status);
        sendJson(response, ok ? 200 : 404, ok ? { status } : { error: '留言不存在' });
        return;
    }

    // 后台：导出 CSV
    if (pathname === '/admin/export.csv' && request.method === 'GET') {
        if (!hasBasicAdminAccess(request)) { sendAdminUnauthorized(request, response); return; }
        const csv = buildMessagesCsv(await getMessages());
        response.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="messages.csv"',
            'Cache-Control': 'no-store'
        });
        response.end(csv);
        return;
    }

    // 后台入口：仅 /admin，需 Basic 认证 → 渲染 HTML 留言表格页（不再对外提供公开 JSON）
    if (request.method === 'GET' && pathname === '/admin') {
        const sentCredentials = (request.headers.authorization || '').startsWith('Basic ');

        if (sentCredentials) {
            if (!hasBasicAdminAccess(request)) {
                if (wantsHtml(request)) {
                    sendAdminLoginChallenge(response, true);
                    return;
                }
                response.writeHead(401, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'WWW-Authenticate': 'Basic realm="message-admin"',
                    'Cache-Control': 'no-store'
                });
                response.end(JSON.stringify({ error: '账号密码错误' }));
                return;
            }

            sendMessagesTable(response, await getMessages());
            return;
        }

        sendAdminLoginChallenge(response, false);
        return;
    }

    if (request.method === 'POST' && pathname === '/api/messages') {
        try {
            if (isRateLimited(getClientIp(request))) {
                sendJson(response, 429, { error: '提交过于频繁，请稍后再试' });
                return;
            }
            const rawBody = await readRequestBody(request);
            const contentType = String(request.headers['content-type'] || '').toLowerCase();
            let body;
            if (contentType.includes('application/x-www-form-urlencoded')) {
                body = Object.fromEntries(new URLSearchParams(rawBody).entries());
            } else {
                body = JSON.parse(rawBody);
            }
            const source = body.source === 'ai' ? 'ai' : 'main';

            let companyName, phone, content;
            if (source === 'ai') {
                // AI 主页咨询表单：称呼可选，联系方式可为微信/手机/邮箱，需求必填
                companyName = String(body.companyName || body.company || body.name || '').trim();
                phone = String(body.phone || body.contact || '').trim();
                content = String(body.content || body.message || '').trim();
                if (!content) { sendJson(response, 400, { error: '需求描述不能为空' }); return; }
                if (!phone) { sendJson(response, 400, { error: '请填写联系方式，方便回复您' }); return; }
                if (!companyName) { companyName = '（未填称呼）'; }
            } else {
                companyName = String(body.companyName || body.company || '').trim();
                phone = String(body.phone || '').trim();
                content = String(body.content || '').trim();
                if (!companyName || !phone || !content) {
                    sendJson(response, 400, { error: '公司名称、联系电话和咨询需求不能为空' });
                    return;
                }
                if (!/^[\d+\-\s()]{5,30}$/.test(phone)) {
                    sendJson(response, 400, { error: '联系电话格式不正确' });
                    return;
                }
            }
            if (companyName.length > 100 || phone.length > 60 || content.length > 5000) {
                sendJson(response, 400, { error: '字段长度超出限制' });
                return;
            }

            const id = await saveMessage(companyName, content, phone, source);
            sendJson(response, 201, {
                id,
                message: '留言提交成功'
            });
        } catch (error) {
            const isBadJson = error instanceof SyntaxError;
            if (!isBadJson) console.error('保存留言失败：', error);
            sendJson(response, isBadJson ? 400 : 500, {
                error: isBadJson ? '请求格式不正确' : '留言保存失败'
            });
        }
        return;
    }

    if (request.method === 'GET' && pathname === '/main.js') {
        fs.readFile(path.join(ROOT_DIR, 'main.js'), (error, content) => {
            if (error) { sendJson(response, 404, { error: 'not found' }); return; }
            response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
            response.end(content);
        });
        return;
    }

    if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        serveIndex(response);
        return;
    }

    sendJson(response, 404, { error: '接口不存在' });
}

const server = http.createServer((request, response) => {
    handleRequest(request, response).catch(() => {
        if (!response.headersSent) sendJson(response, 500, { error: '服务器内部错误' });
    });
});

async function start() {
    await initializeDatabase();
    server.listen(PORT, () => {
        console.log(`留言板已启动：http://localhost:${PORT}`);
        console.log(`数据库：${usePostgres ? 'Render PostgreSQL' : DATABASE_FILE}`);
    });
}

function closeServer() {
    const closeDatabase = pool ? pool.end() : Promise.resolve(database?.close());
    closeDatabase.finally(() => server.close(() => process.exit(0)));
}

process.on('SIGINT', closeServer);
process.on('SIGTERM', closeServer);
start().catch(error => {
    console.error('数据库初始化失败：', error.message);
    process.exit(1);
});