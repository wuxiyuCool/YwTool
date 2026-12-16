/**
 * 安全运维 · 网络安全工作台
 * 五个视图：
 *   请求构造 —— 类 Postman：任意 method/URL/headers/body 发送、修改后重发、收藏为案例、curl 双向解析
 *   抓包代理 —— 类 BurpSuite(HTTP)：127.0.0.1 本地代理，流水实时刷新，断点改包重放，系统代理接管
 *   流量分析 —— 类 Wireshark：本地 .pcap/.pcapng 解析、实时抓包、显示过滤、协议树/十六进制/TCP 流跟踪
 *   案例库   —— 保存的请求定义（含 headers/body），可载入重放
 *   历史     —— 手工发送与抓包记录的滚动历史（200 条），可载入重放
 * 边界说明：HTTPS 走 CONNECT 隧道直通（仅记录域名与流量），不做 MITM 解密。
 *
 * UI 内核迁移：模块级 root/currentTab/cases/history/packets/bpQueue/pcap 等状态与订阅 全部收进
 * mount 的 createScope；4 个手写 modal 换抽屉，2 处 window.confirm 换内核 ask；
 * 状态换形状+文字+颜色三重编码；3 个实时订阅用 scope.defer 统一退订。
 */
import { api, demoMode } from '../api.js';
import { esc, toast, demoBanner, emptyRow, guardAdmin, applyReadonly } from '../ui.js';
import { createScope, drawer, confirm as ask, prompt as askPrompt, status, tag } from '../kit/index.js';

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
const TABS = [
    { id: 'send', label: '请求构造' },
    { id: 'proxy', label: '抓包代理' },
    { id: 'pcap', label: '流量分析' },
    { id: 'cases', label: '案例库' },
    { id: 'history', label: '历史' }
];

const statusBadge = st => {
    const v = String(st === undefined || st === null ? '' : st);
    if (v === 'error' || v === 'dropped' || Number(v) >= 400) return status('danger', v || '失败');
    if (v === 'tunnel') return status('neutral', '隧道');
    if (Number(v) >= 200 && Number(v) < 400) return status('ok', v);
    return status('info', v || '-');
};

/* ---------------- 纯函数（无状态，保留模块级） ---------------- */

/** Shell 风格切词：单引号原文、双引号内反转义、裸反斜杠转义下一字符 */
function tokenizeShell(input) {
    const tokens = [];
    let cur = '', has = false;
    for (let i = 0; i < input.length; i++) {
        const c = input[i];
        if (c === '\\') { if (i + 1 < input.length) { cur += input[++i]; has = true; } continue; }
        if (c === "'") {
            let j = i + 1;
            while (j < input.length && input[j] !== "'") cur += input[j++];
            has = true; i = j; continue;
        }
        if (c === '"') {
            let j = i + 1;
            while (j < input.length && input[j] !== '"') { if (input[j] === '\\' && j + 1 < input.length) j++; cur += input[j++]; }
            has = true; i = j; continue;
        }
        if (/\s/.test(c)) { if (has) { tokens.push(cur); cur = ''; has = false; } continue; }
        cur += c; has = true;
    }
    if (has) tokens.push(cur);
    return tokens;
}

const CURL_VALUE_FLAGS = {
    '-X': 'method', '--request': 'method',
    '-H': 'header', '--header': 'header',
    '-d': 'data', '--data': 'data', '--data-raw': 'data', '--data-binary': 'data', '--data-ascii': 'data', '--data-urlencode': 'data',
    '-u': 'user', '--user': 'user', '-b': 'cookie', '--cookie': 'cookie', '--url': 'url',
    '-A': 'ua', '--user-agent': 'ua', '-e': 'referer', '--referer': 'referer',
    '-o': 'skip', '--output': 'skip', '-m': 'skip', '--max-time': 'skip', '--connect-timeout': 'skip',
    '-x': 'skip', '--proxy': 'skip', '--cacert': 'skip', '--cert': 'skip', '--key': 'skip', '-T': 'skip', '--upload-file': 'skip',
    '--resolve': 'skip', '--interface': 'skip', '--max-filesize': 'skip'
};
const CURL_BOOL_FLAGS = new Set(['-s', '--silent', '-S', '--show-error', '-L', '--location', '-k', '--insecure',
    '--compressed', '-i', '-I', '-v', '--verbose', '-N', '--no-buffer', '-g', '--globoff', '--http2', '--http1.1',
    '--anyauth', '-j', '--junk-session-cookies', '--fail', '-r', '--ssl-no-revoke']);
const textToB64 = text => { try { return btoa(unescape(encodeURIComponent(text))); } catch (e) { return ''; } };
const b64ToText = b64 => { try { return decodeURIComponent(escape(atob(b64))); } catch (e) { return ''; } };

function parseCurl(text) {
    const tokens = tokenizeShell(String(text || '').replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' '));
    const headers = {}, datas = [], warnings = [];
    let method = '', url = '';
    if (!tokens.length || !/^curl$/i.test(tokens[0])) warnings.push('未以 curl 开头，按 curl 参数尽力解析');
    for (let i = tokens.length && /^curl$/i.test(tokens[0]) ? 1 : 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (!t) continue;
        if (/^https?:\/\//i.test(t)) { if (!url) url = t; else warnings.push(`忽略多余的位置参数「${t.slice(0, 40)}」`); continue; }
        if (t[0] !== '-') { warnings.push(`忽略无法识别的参数「${t.slice(0, 40)}」`); continue; }
        const kind = CURL_VALUE_FLAGS[t];
        if (!kind) { if (!CURL_BOOL_FLAGS.has(t)) warnings.push(`忽略未知选项 ${t}`); continue; }
        const val = tokens[++i];
        if (val === undefined) { warnings.push(`选项 ${t} 缺少参数`); continue; }
        if (kind === 'method') method = val.toUpperCase();
        else if (kind === 'url') url = val;
        else if (kind === 'data') datas.push(val);
        else if (kind === 'header') {
            const idx = val.indexOf(':');
            if (idx > 0) headers[val.slice(0, idx).trim()] = val.slice(idx + 1).trim();
            else warnings.push(`Header 缺少冒号：${val.slice(0, 40)}`);
        }
        else if (kind === 'user') headers.Authorization = `Basic ${textToB64(val)}`;
        else if (kind === 'cookie') headers.Cookie = val;
        else if (kind === 'ua') headers['User-Agent'] = val;
        else if (kind === 'referer') headers.Referer = val;
    }
    return { method: method || (datas.length ? 'POST' : 'GET'), url, headers, body: datas.join('&'), warnings };
}
const curlQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
function buildCurl(req) {
    const method = req.method || 'GET';
    const lines = [`curl -X ${method} ${curlQuote(req.url)}`];
    Object.entries(req.headers || {}).forEach(([k, v]) => lines.push(`  -H ${curlQuote(`${k}: ${v}`)}`));
    if (req.body && method !== 'GET' && method !== 'HEAD') lines.push(`  --data-raw ${curlQuote(req.body)}`);
    return lines.join(' \\\n');
}

const PROTO_BADGE = { HTTP: 'ok', DNS: 'info', TLS: 'warn', TCP: 'neutral', UDP: 'neutral', ARP: 'warn', ICMP: 'warn' };
const fmtClock = ts => {
    if (!ts) return '';
    const d = new Date(ts), p = (n, w) => String(n).padStart(w, '0');
    return `${p(d.getHours(), 2)}:${p(d.getMinutes(), 2)}:${p(d.getSeconds(), 2)}.${p(d.getMilliseconds(), 3)}`;
};
function matchPcapFilter(p, tokens) {
    return tokens.every(tok => {
        if (['tcp', 'udp', 'http', 'dns', 'tls', 'arp', 'icmp'].includes(tok)) return p.proto.toLowerCase() === tok;
        let m = /^ip\.addr=(.+)$/i.exec(tok);
        if (m) return p.src.includes(m[1]) || p.dst.includes(m[1]);
        m = /^port=(\d+)$/i.exec(tok);
        if (m) return (p.info || '').includes(':' + m[1]) || (p.info || '').includes(m[1] + ' ') || p.src.endsWith(':' + m[1]) || p.dst.endsWith(':' + m[1]) || (p.info || '').includes(m[1] + '→') || (p.info || '').includes('→' + m[1]);
        m = /^len>(\d+)$/i.exec(tok);
        if (m) return p.len > Number(m[1]);
        return `${p.src} ${p.dst} ${p.proto} ${p.info}`.toLowerCase().includes(tok.toLowerCase());
    });
}

/* ==================================================================
 * 视图骨架
 * ================================================================== */

function sendPane() {
    return `<div class="pane" data-tab="send">
        <div class="kt-toolbar">
            <select class="select" id="ns-method" style="width:110px">${METHODS.map(m => `<option>${m}</option>`).join('')}</select>
            <input class="input mono" id="ns-url" placeholder="http://127.0.0.1:8080/api/status" style="flex:1;min-width:260px">
            <input class="input" id="ns-timeout" type="number" min="1000" step="1000" value="30000" title="超时（毫秒）" style="width:92px">
            <div class="kt-toolbar-right">
                <button type="button" class="btn btn-ghost" id="ns-curl-parse" title="粘贴 curl 命令，反向解析为请求">解析 curl</button>
                <button type="button" class="btn btn-ghost" id="ns-curl-gen" title="把当前请求导出为 curl 命令">生成 curl</button>
                <button type="button" class="btn btn-ghost" id="ns-save-case" data-write title="把当前请求收藏为案例">收藏</button>
                <button type="button" class="btn btn-primary" data-write id="ns-send">发送</button>
            </div>
        </div>
        <div class="grid-2" style="align-items:start">
            <div>
                <div class="form-item"><label for="ns-headers">Headers（JSON 对象）</label>
                    <textarea class="textarea code-input" id="ns-headers" rows="6" spellcheck="false" placeholder='{"Content-Type": "application/json", "Authorization": "***"}'></textarea></div>
                <div class="form-item"><label for="ns-body">Body（GET/HEAD 自动忽略）</label>
                    <textarea class="textarea code-input" id="ns-body" rows="8" spellcheck="false" placeholder='{"key": "value"}'></textarea></div>
            </div>
            <div>
                <div class="card-title" style="margin-bottom:8px">响应</div>
                <div id="ns-resp-meta" class="muted env-path" role="status">尚未发送</div>
                <pre class="code-output" id="ns-resp-body">—</pre>
                <details style="margin-top:8px"><summary class="muted env-path">响应头</summary>
                    <pre class="code-output" id="ns-resp-headers" style="margin-top:6px">—</pre></details>
            </div>
        </div>
        <div class="form-hint">提示：修改参数后再次点击「发送」即为重放；「抓包代理」断点里被暂存的请求也在这里改包重放。</div>
    </div>`;
}

function proxyPane() {
    return `<div class="pane" data-tab="proxy" hidden>
        <div class="kt-notice kt-notice-info"><span>把待调试应用的 HTTP(S) 代理指向 <strong class="mono">127.0.0.1:端口</strong> 即可捕获流量（或打开「接管系统代理」让全局 WinINET 流量进来）。明文 HTTP 可断点改包重放；HTTPS 仅建立隧道（记录域名与字节数，不解密内容）。请求已标注发起进程。</span></div>
        <div class="kt-toolbar">
            <label class="muted env-path">端口</label>
            <input class="input" id="np-port" type="number" min="1024" max="65535" value="8899" style="width:96px">
            <label class="switch" title="开启后 HTTP 请求先暂停，等待你在界面里修改/放行"><input type="checkbox" id="np-breakpoints"><span class="track"></span></label>
            <span class="muted env-path">断点改包</span>
            <label class="switch" title="写入 HKCU 注册表把系统代理指向本代理；停止代理或关闭开关时自动恢复"><input type="checkbox" id="np-sysproxy"><span class="track"></span></label>
            <span class="muted env-path">接管系统代理</span>
            <div class="kt-toolbar-right">
                <span class="muted env-path" id="np-stats" role="status"></span>
                <button type="button" class="btn btn-ghost btn-sm" id="np-clear">清屏</button>
                <button type="button" class="btn btn-ghost btn-sm" id="np-stop" disabled>停止</button>
                <button type="button" class="btn btn-primary btn-sm" data-write id="np-start">启动代理</button>
            </div>
        </div>
        <div class="table-wrap" style="max-height:440px;overflow:auto"><table class="table">
            <thead><tr><th style="width:120px">时间</th><th style="width:64px">方法</th><th>URL / 域名</th><th style="width:72px">状态</th><th style="width:64px">耗时</th><th style="width:80px">大小</th><th style="width:130px">进程</th></tr></thead>
            <tbody id="np-tbody">${emptyRow(7, '代理未启动')}</tbody>
        </table></div>
    </div>`;
}

function trafficPane() {
    return `<div class="pane" data-tab="pcap" hidden>
        <div class="kt-toolbar">
            <select class="select" id="na-iface" style="width:230px" title="实时抓包网卡"></select>
            <input class="input mono" id="na-filter" placeholder="显示过滤：http / tcp / dns / ip.addr=10.0.0.9 / port=8080 / 关键字" style="flex:1;min-width:200px">
            <div class="kt-toolbar-right">
                <span class="muted env-path" id="na-stats" style="white-space:nowrap"></span>
                <button type="button" class="btn btn-ghost btn-sm" data-write id="na-live">实时抓包</button>
                <button type="button" class="btn btn-primary btn-sm" data-write id="na-open" title="解析本地 .pcap/.pcapng 文件">打开流量包</button>
            </div>
        </div>
        <div class="kt-notice kt-notice-warn" id="na-hint" hidden></div>
        <div class="na-split">
            <div class="table-wrap na-list"><table class="table">
                <thead><tr><th style="width:56px">No.</th><th style="width:100px">时间</th><th style="width:120px">源</th><th style="width:120px">目的</th><th style="width:56px">协议</th><th style="width:60px">长度</th><th>信息</th></tr></thead>
                <tbody id="na-tbody">${emptyRow(7, '打开 .pcap/.pcapng 流量包，或选择网卡启动实时抓包')}</tbody>
            </table></div>
            <div class="na-detail">
                <div class="kt-toolbar" style="margin:0 0 6px">
                    <span class="muted env-path" id="na-detail-title" style="margin-right:auto">选中报文查看协议树与十六进制</span>
                    <button type="button" class="btn btn-ghost btn-sm" id="na-follow" disabled>跟踪 TCP 流</button>
                </div>
                <div class="na-tree" id="na-tree"></div>
                <pre class="code-output na-hex" id="na-hex"></pre>
            </div>
        </div>
    </div>`;
}

function casesPane() {
    return `<div class="pane" data-tab="cases" hidden>
        <div class="table-wrap"><table class="table">
            <thead><tr><th>名称</th><th style="width:80px">方法</th><th>URL</th><th style="width:150px">更新时间</th><th style="width:120px">操作</th></tr></thead>
            <tbody id="nc-tbody">${emptyRow(5, '暂无案例')}</tbody>
        </table></div>
    </div>`;
}

function historyPane() {
    return `<div class="pane" data-tab="history" hidden>
        <div class="kt-toolbar"><div class="kt-toolbar-right">
            <button type="button" class="btn btn-ghost btn-sm" data-write id="nh-clear">清空历史</button>
        </div></div>
        <div class="table-wrap"><table class="table">
            <thead><tr><th style="width:140px">时间</th><th style="width:70px">来源</th><th style="width:80px">方法</th><th>URL</th><th style="width:80px">状态</th><th style="width:80px">耗时</th><th style="width:110px">操作</th></tr></thead>
            <tbody id="nh-tbody">${emptyRow(7, '暂无记录')}</tbody>
        </table></div>
    </div>`;
}

export function render() {
    return `${demoBanner(demoMode)}
    <div class="page">
        <header class="page-head"><div class="page-head-titles">
            <h2>网络安全工作台</h2>
            <p>请求构造重放（类 Postman）· 本地抓包代理与断点改包（类 BurpSuite）· 流量分析 · 仅本机 127.0.0.1，操作均记审计</p>
        </div></header>
        <section class="kt-card">
            <div class="kt-card-body">
                <div class="kt-seg kt-seg-md" id="ns-tabs" role="tablist">
                    ${TABS.map(t => `<button type="button" role="tab" class="kt-seg-opt${t.id === 'send' ? ' active' : ''}" data-tab="${t.id}">${t.label}</button>`).join('')}
                </div>
                ${sendPane()}${proxyPane()}${trafficPane()}${casesPane()}${historyPane()}
            </div>
        </section>
    </div>`;
}

/* ==================================================================
 * 挂载：全部状态与订阅收在 scope 内
 * ================================================================== */

export function mount(root) {
    const scope = createScope();
    const q = sel => root.querySelector(sel);
    const alive = () => !scope.isDisposed();
    const on = (sel, type, fn) => scope.on(q(sel), type, fn);
    const onAll = (sel, type, fn) => root.querySelectorAll(sel).forEach(el => scope.on(el, type, () => fn(el)));
    const failure = err => ({ ok: false, message: err && err.message });

    let currentTab = 'send';
    let cases = [], history = [], packets = [];
    let bpQueue = [], bpShowing = false;
    let pcapAll = [], pcapView = [], pcapFirstTs = 0, pcapSelected = 0, liveOn = false;
    let curlMode = 'parse';
    let activeDrawer = null;       // 当前抽屉
    let pkCurrent = null;          // 流水详情当前记录

    function showTab(id) {
        currentTab = id;
        root.querySelectorAll('#ns-tabs [data-tab]').forEach(t => t.classList.toggle('active', t.dataset.tab === id));
        root.querySelectorAll('.pane').forEach(p => { p.hidden = p.dataset.tab !== id; });
    }

    function collectRequest() {
        let headers = {};
        const raw = q('#ns-headers').value.trim();
        if (raw) { try { headers = JSON.parse(raw); } catch (e) { throw new Error('Headers 不是合法 JSON'); } }
        return {
            method: q('#ns-method').value, url: q('#ns-url').value.trim(), headers,
            body: q('#ns-body').value, timeoutMs: Number(q('#ns-timeout').value) || 30000
        };
    }
    const b64n = n => esc((n / 1024).toFixed(1));

    async function doSend() {
        if (!guardAdmin('发送外部请求', 'netsec')) return;
        let req;
        try { req = collectRequest(); } catch (err) { toast(err.message, 'warn'); return; }
        if (!req.url) { toast('请输入 URL', 'warn'); return; }
        const btn = q('#ns-send'), meta = q('#ns-resp-meta');
        btn.disabled = true; btn.textContent = '发送中...'; meta.textContent = '请求中...';
        try {
            const res = await api.netsec.send(req);
            if (!alive()) return;
            if (res && res.ok) {
                meta.innerHTML = `${statusBadge(res.status)} <span class="muted">${esc(res.durationMs)} ms · ${b64n(res.sizeBytes || 0)} KB${res.truncated ? ' · 超过 5MB 已截断' : ''}</span>`;
                let body = String(res.body || '');
                if (/json/i.test(String((res.headers || {})['content-type'] || ''))) {
                    try { body = JSON.stringify(JSON.parse(body), null, 2); } catch (e) { /* 原样 */ }
                }
                q('#ns-resp-body').textContent = body || '(空响应体)';
                q('#ns-resp-headers').textContent = JSON.stringify(res.headers || {}, null, 2);
            } else {
                meta.innerHTML = `${status('danger', '失败')} <span class="muted">${esc((res && res.message) || '未知错误')}</span>`;
                q('#ns-resp-body').textContent = '—'; q('#ns-resp-headers').textContent = '—';
            }
            loadHistory();
        } finally { btn.disabled = false; btn.textContent = '发送'; }
    }

    async function saveCase() {
        if (!guardAdmin('保存请求案例', 'netsec')) return;
        let req;
        try { req = collectRequest(); } catch (err) { toast(err.message, 'warn'); return; }
        if (!req.url) { toast('请输入 URL', 'warn'); return; }
        const name = await askPrompt({ title: '案例名称', label: '案例名称', value: `${req.method} ${req.url.slice(0, 40)}` });
        if (!name || !alive()) return;
        const res = await api.netsec.cases.save({ name, ...req, headers: JSON.stringify(req.headers || {}, null, 2) });
        if (!alive()) return;
        toast(res && res.ok ? '案例已保存' : ((res && res.message) || '保存失败'), res && res.ok ? 'success' : 'danger');
        loadCases();
    }

    function fillForm(req) {
        q('#ns-method').value = METHODS.includes(req.method) ? req.method : 'GET';
        q('#ns-url').value = req.url || '';
        q('#ns-headers').value = typeof req.headers === 'string' ? req.headers : JSON.stringify(req.headers || {}, null, 2);
        q('#ns-body').value = req.body || '';
        showTab('send');
    }

    /* ---- curl 抽屉（解析 / 生成） ---- */
    function openCurl(mode) {
        curlMode = mode;
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({
            title: mode === 'gen' ? '当前请求 → curl 命令' : 'curl 命令 → 请求',
            width: 680,
            onClose: () => { if (activeDrawer === d) activeDrawer = null; }
        });
        d.body.innerHTML = `<div class="form-item"><textarea class="textarea code-input" id="cm-text" rows="12" spellcheck="false"></textarea></div>
            <div class="form-hint" id="cm-hint"></div>`;
        const ta = d.body.querySelector('#cm-text');
        if (mode === 'gen') {
            let req;
            try { req = collectRequest(); } catch (err) { toast(err.message, 'warn'); return; }
            if (!req.url) { toast('请先填写 URL', 'warn'); return; }
            ta.value = buildCurl(req); ta.readOnly = true;
            d.body.querySelector('#cm-hint').textContent = '已按请求生成（body 用 --data-raw 原样携带），可直接复制到终端执行。';
        } else {
            ta.value = ''; ta.readOnly = false;
            ta.placeholder = "粘贴 curl 命令，例如：\ncurl -X POST 'http://127.0.0.1:8080/api/v1/chat' \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"msg\":\"hi\"}'";
            d.body.querySelector('#cm-hint').textContent = '支持 -X/-H/-d 系列/-u/-b/--url 等常用参数；-L/-k/--compressed 等开关自动忽略。';
        }
        d.setFooter([
            { label: '取消', onClick: d.requestClose },
            { label: mode === 'gen' ? '复制命令' : '解析并填入', key: 'ok', primary: true, onClick: () => {
                if (curlMode === 'gen') {
                    if (!navigator.clipboard || !navigator.clipboard.writeText) { toast('复制失败，请手动选中复制', 'warn'); return; }
                    navigator.clipboard.writeText(ta.value)
                        .then(() => { toast('curl 命令已复制', 'success'); d.close(); })
                        .catch(() => toast('复制失败，请手动选中复制', 'warn'));
                    return;
                }
                const res = parseCurl(ta.value);
                if (!res.url) { toast('未解析出 URL，请检查命令', 'warn'); return; }
                fillForm(res); d.close();
                const bits = [res.method, `${Object.keys(res.headers).length} 个头`, res.body ? '含 Body' : '无 Body'];
                toast(res.warnings.length ? `已解析（${bits.join('，')}）；${res.warnings.length} 条提示见控制台` : `已解析填入：${bits.join('，')}`, res.warnings.length ? 'warn' : 'success');
                if (res.warnings.length) console.warn('curl 解析提示：\n' + res.warnings.join('\n'));
            }}
        ]);
        d.open();
    }

    /* ---- 案例 / 历史 ---- */
    async function loadCases() {
        try { const r = await api.netsec.cases.list(); cases = Array.isArray(r) ? r : []; } catch (err) { cases = []; }
        if (!alive()) return;
        q('#nc-tbody').innerHTML = cases.length ? cases.map(c => `
            <tr data-id="${esc(c.id)}">
                <td><strong>${esc(c.name)}</strong></td>
                <td>${tag(c.method || 'GET', 'info')}</td>
                <td class="mono env-path" style="word-break:break-all">${esc(c.url)}</td>
                <td class="muted env-path">${esc(c.updatedAt || '')}</td>
                <td><button type="button" class="btn-link" data-act="load">载入</button>
                    <button type="button" class="btn-link danger" data-act="del" data-write>删除</button></td>
            </tr>`).join('') : emptyRow(5, '暂无案例，在「请求构造」里点收藏');
        applyReadonly(q('#nc-tbody'));
    }
    async function loadHistory() {
        try { const r = await api.netsec.history(200); history = Array.isArray(r) ? r : []; } catch (err) { history = []; }
        if (!alive()) return;
        q('#nh-tbody').innerHTML = history.length ? history.map(h => `
            <tr data-method="${esc(h.method)}" data-url="${esc(h.url)}">
                <td class="muted env-path">${esc(h.at || '')}</td>
                <td>${tag(h.source === 'proxy' ? '抓包' : '发送', h.source === 'proxy' ? 'warn' : 'neutral')}</td>
                <td>${esc(h.method || '')}</td>
                <td class="mono env-path" style="word-break:break-all">${esc(h.url)}</td>
                <td>${statusBadge(h.status)}</td>
                <td class="muted">${esc(h.durationMs || 0)} ms</td>
                <td><button type="button" class="btn-link" data-act="replay">载入重放</button></td>
            </tr>`).join('') : emptyRow(7, '暂无记录');
    }

    /* ---- 抓包代理 ---- */
    function paintPackets() {
        q('#np-tbody').innerHTML = packets.length ? packets.slice(0, 100).map((p, i) => `
            <tr data-idx="${i}" title="点击查看请求/响应详情并重发">
                <td class="muted env-path">${esc(p.at || '')}</td>
                <td>${esc(p.method || '')}</td>
                <td class="mono env-path" style="word-break:break-all">${esc(p.url)}</td>
                <td>${statusBadge(p.status || p.result || '')}</td>
                <td class="muted">${esc(p.durationMs || '')} ms</td>
                <td class="muted">${p.sizeBytes ? esc(b64n(p.sizeBytes)) + ' KB' : '-'}</td>
                <td class="muted env-path" title="${p.proc ? 'PID ' + p.proc.pid : ''}">${esc(p.proc ? p.proc.name.replace(/\.exe$/i, '') : '-')}</td>
            </tr>`).join('') : emptyRow(7, '等待流量...');
    }
    async function refreshProxyStatus() {
        const st = await api.netsec.proxy.status();
        if (!st || !alive()) return;
        q('#np-start').disabled = !!st.running;
        q('#np-stop').disabled = !st.running;
        q('#np-breakpoints').checked = !!st.breakpoints;
        q('#np-stats').innerHTML = st.running
            ? `${status('ok', `运行中 :${st.port}`)} · 请求 ${esc(st.stats.requests)} · 隧道 ${esc(st.stats.tunnels)} · ${(st.stats.bytes / 1024).toFixed(0)} KB`
            : status('neutral', '未启动');
    }

    /* ---- 流水详情抽屉 ---- */
    function openPacketDetail(idx) {
        const p = packets[idx];
        if (!p || p.id === 'sys_stop') return;
        pkCurrent = p;
        const isHttp = p.kind !== 'connect';
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({
            title: isHttp ? `${p.method} 详情` : 'CONNECT 隧道详情',
            subtitle: `${p.at || ''}${p.proc ? ` · ${p.proc.name}(${p.proc.pid})` : ''}`,
            width: 880,
            onClose: () => { if (activeDrawer === d) activeDrawer = null; pkCurrent = null; }
        });
        d.body.innerHTML = `
            <div class="form-row">
                <div class="form-item" style="flex:0 0 110px"><label>方法（可改）</label><input class="input mono" id="pk-method"></div>
                <div class="form-item" style="flex:1"><label>URL（可改）</label><input class="input mono" id="pk-url"></div>
            </div>
            <div class="form-item"><label>请求 Headers（JSON，可改后重发）</label><textarea class="textarea code-input" id="pk-headers" rows="6" spellcheck="false"></textarea></div>
            <div class="form-item"><label>请求 Body（可改后重发）</label><textarea class="textarea code-input" id="pk-body" rows="5" spellcheck="false"></textarea></div>
            <div class="form-hint" id="pk-res-meta">响应</div>
            <div class="form-item"><label>响应 Headers</label><pre class="code-output" id="pk-res-headers">—</pre></div>
            <div class="form-item"><label>响应 Body <span class="muted" id="pk-res-note"></span></label><pre class="code-output" id="pk-res-body">—</pre></div>`;
        const f = s => d.body.querySelector(s);
        f('#pk-method').value = p.method || ''; f('#pk-url').value = p.url || '';
        f('#pk-method').disabled = !isHttp; f('#pk-url').disabled = !isHttp;
        f('#pk-headers').value = isHttp ? JSON.stringify(p.headers || {}, null, 2) : '（隧道连接不解析内容）';
        f('#pk-body').value = isHttp && p.body ? b64ToText(p.body) : '';
        const meta = [];
        if (p.status) meta.push(statusBadge(p.status), esc(String(p.statusText || p.resStatusText || '')));
        if (p.durationMs) meta.push(`<span class="muted">${esc(p.durationMs)} ms</span>`);
        if (p.sizeBytes) meta.push(`<span class="muted">${b64n(p.sizeBytes)} KB</span>`);
        if (p.result && p.result !== 'forwarded') meta.push(`<span class="muted">${esc(p.result)}</span>`);
        f('#pk-res-meta').innerHTML = meta.length ? `响应：${meta.join(' ')}` : '响应：—';
        f('#pk-res-headers').textContent = p.resHeaders ? JSON.stringify(p.resHeaders, null, 2) : '（无快照：CONNECT 隧道、失败请求或本功能上线前的记录）';
        const resText = p.resBody ? b64ToText(p.resBody) : '';
        let shown = resText || '—';
        if (resText && /json/i.test(String((p.resHeaders || {})['content-type'] || ''))) {
            try { shown = JSON.stringify(JSON.parse(resText), null, 2); } catch (e) { /* 原样 */ }
        }
        f('#pk-res-body').textContent = shown;
        f('#pk-res-note').textContent = p.resTruncated ? '（前 64KB 快照，已截断）' : '';
        const buttons = [
            { label: '复制 curl', onClick: () => {
                let headers = {};
                try { headers = JSON.parse(f('#pk-headers').value || '{}'); } catch (e) { toast('请求 Headers 不是合法 JSON', 'warn'); return; }
                const cmd = buildCurl({ method: f('#pk-method').value.trim().toUpperCase(), url: f('#pk-url').value.trim(), headers, body: f('#pk-body').value });
                if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(cmd).then(() => toast('curl 命令已复制', 'success')).catch(() => toast('复制失败', 'danger'));
            }},
            { label: '载入请求构造', onClick: () => {
                let headers = {};
                try { headers = JSON.parse(f('#pk-headers').value || '{}'); } catch (e) { toast('请求 Headers 不是合法 JSON', 'warn'); return; }
                fillForm({ method: f('#pk-method').value.trim().toUpperCase(), url: f('#pk-url').value.trim(), headers, body: f('#pk-body').value });
                d.close(); toast('已填入请求构造', 'info');
            }},
            { label: '关闭', onClick: d.close }
        ];
        if (isHttp) buttons.push({ label: '修改后重发', key: 'replay', primary: true, busyText: '发送中…', onClick: () => packetReplay(d, f) });
        d.setFooter(buttons);
        d.open();
    }

    async function packetReplay(d, f) {
        if (!guardAdmin('重放请求', 'netsec')) return;
        let headers;
        try { headers = JSON.parse(f('#pk-headers').value || '{}'); } catch (e) { toast('请求 Headers 不是合法 JSON', 'warn'); return; }
        const req = { method: f('#pk-method').value.trim().toUpperCase(), url: f('#pk-url').value.trim(), headers, body: f('#pk-body').value, timeoutMs: 30000 };
        if (!req.url) { toast('URL 不能为空', 'warn'); return; }
        const meta = f('#pk-res-meta');
        try {
            const res = await api.netsec.send(req);
            if (!alive()) return;
            if (res && res.ok) {
                meta.innerHTML = `响应（本次重发）：${statusBadge(res.status)} <span class="muted">${esc(res.statusText || '')} · ${esc(res.durationMs)} ms · ${b64n(res.sizeBytes || 0)} KB${res.truncated ? ' · 超 5MB 截断' : ''}</span>`;
                f('#pk-res-headers').textContent = JSON.stringify(res.headers || {}, null, 2);
                let body = String(res.body || '');
                if (/json/i.test(String((res.headers || {})['content-type'] || ''))) { try { body = JSON.stringify(JSON.parse(body), null, 2); } catch (e) {} }
                f('#pk-res-body').textContent = body || '(空响应体)'; f('#pk-res-note').textContent = '';
                toast('重发完成，响应已更新', 'success');
            } else meta.innerHTML = `响应（本次重发）：${status('danger', '失败')} <span class="muted">${esc((res && res.message) || '未知错误')}</span>`;
            loadHistory();
        } catch (err) { toast((err && err.message) || '重发失败', 'danger'); }
    }

    /* ---- 流量分析 ---- */
    function renderPcapRows() {
        const shown = pcapView.slice(0, 3000);
        q('#na-tbody').innerHTML = shown.length ? shown.map(p => `
            <tr data-no="${p.no}" class="${p.no === pcapSelected ? 'na-sel' : ''}">
                <td class="muted">${p.no}</td><td class="mono env-path">${fmtClock(p.ts)}</td>
                <td class="mono env-path" style="word-break:break-all">${esc(p.src)}</td>
                <td class="mono env-path" style="word-break:break-all">${esc(p.dst)}</td>
                <td>${tag(p.proto, PROTO_BADGE[p.proto] || 'neutral')}</td>
                <td class="muted">${p.len}</td><td class="mono env-path" style="word-break:break-all">${esc(p.info)}</td>
            </tr>`).join('') : emptyRow(7, pcapAll.length ? '无匹配报文' : '打开 .pcap/.pcapng 流量包，或选择网卡启动实时抓包');
        const more = pcapView.length > 3000 ? `（仅显示前 3000 / 命中 ${pcapView.length}）` : '';
        q('#na-stats').textContent = pcapAll.length ? `${pcapAll.length} 报文${more ? ' ' + more : ''}` : '';
    }
    function applyPcapFilter() {
        const text = (q('#na-filter').value || '').trim().toLowerCase();
        const tokens = text.split(/\s+and\s+|\s+/).filter(Boolean);
        pcapView = tokens.length ? pcapAll.filter(p => matchPcapFilter(p, tokens)) : pcapAll.slice();
        renderPcapRows();
    }
    async function refreshPcapList() {
        const res = await api.pcap.list();
        if (!alive()) return;
        if (!res || !res.ok) { if (res && res.message && !/尚未/.test(res.message)) toast(res.message, 'warn'); return; }
        pcapAll = res.packets || []; pcapFirstTs = pcapAll.length ? pcapAll[0].ts : 0;
        if (res.truncated) toast('报文过多，已截断解析（上限 5 万）', 'warn');
        applyPcapFilter();
    }
    async function showPcapDetail(no) {
        pcapSelected = no; renderPcapRows();
        const res = await api.pcap.detail(no);
        if (!alive() || !res || !res.ok) return;
        q('#na-detail-title').textContent = `No.${no} · ${res.meta.src} → ${res.meta.dst} · ${res.meta.proto}`;
        q('#na-tree').innerHTML = res.tree.map(layer => `
            <div class="na-layer"><strong>${esc(layer.name)}</strong>
                ${layer.fields.map(f => `<div class="na-field"><span>${esc(f.k)}</span><span class="mono">${esc(f.v)}</span></div>`).join('')}
            </div>`).join('');
        q('#na-hex').textContent = res.hex;
        q('#na-follow').disabled = !(res.meta.flow || '').startsWith('T:');
    }
    function openStream(res) {
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({ title: `TCP 流 · ${res.a.from} ⇄ ${res.b.from}`, width: 860,
            onClose: () => { if (activeDrawer === d) activeDrawer = null; } });
        d.body.innerHTML = `
            <div class="form-item"><label id="sm-label-a">${esc(`${res.a.from} → ${res.a.to}（${res.a.bytes}B${res.a.capped ? ' 已截断' : ''}）`)}</label>
                <pre class="code-output">${esc(res.a.text || '(无数据)')}</pre></div>
            <div class="form-item"><label id="sm-label-b">${esc(`${res.b.from} → ${res.b.to}（${res.b.bytes}B${res.b.capped ? ' 已截断' : ''}）`)}</label>
                <pre class="code-output">${esc(res.b.text || '(无数据)')}</pre></div>`;
        d.setFooter([{ label: '关闭', onClick: d.close }]);
        d.open();
    }
    async function followTcpStream() {
        if (!pcapSelected) return;
        const res = await api.pcap.stream(pcapSelected);
        if (!alive()) return;
        if (!res || !res.ok) { toast((res && res.message) || '跟踪失败', 'warn'); return; }
        openStream(res);
    }
    async function toggleLive() {
        if (!guardAdmin('实时抓包', 'netsec')) return;
        if (liveOn) {
            const res = await api.pcap.liveStop();
            if (!alive()) return;
            liveOn = false; q('#na-live').textContent = '实时抓包';
            toast(`已停止抓包（共 ${res.count || 0} 报文）`, 'info');
            refreshPcapList(); return;
        }
        const iface = q('#na-iface').value;
        const res = await api.pcap.liveStart({ iface: iface ? Number(iface) : undefined, bpf: '' });
        if (!alive()) return;
        if (!res || !res.ok) { toast((res && res.message) || '启动失败', 'danger'); return; }
        liveOn = true; pcapAll = []; renderPcapRows();
        q('#na-live').textContent = '停止抓包';
        toast(`实时抓包已启动（${res.tool}，输出有数秒缓冲延迟）`, 'success');
    }
    async function initTrafficTab() {
        try {
            const tool = await api.pcap.tool();
            if (!alive()) return;
            if (tool && tool.ok && !tool.tool) { const h = q('#na-hint'); h.hidden = false; h.innerHTML = `<span>${esc(tool.hint)}</span>`; }
            const ifaces = await api.pcap.ifaces();
            if (!alive()) return;
            q('#na-iface').innerHTML = (ifaces && ifaces.ok ? ifaces.ifaces : [])
                .map(i => `<option value="${i.idx}">${esc(i.idx + '. ' + (i.desc || i.name).slice(0, 34))}</option>`).join('') || '<option value="">无可用网卡</option>';
        } catch (e) { /* 静默 */ }
        refreshPcapList().catch(() => {});
    }

    /* ---- 断点抽屉 ---- */
    function showNextBreakpoint() {
        if (bpShowing || !bpQueue.length || !alive()) return;
        const { id, record } = bpQueue.shift();
        bpShowing = true;
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({
            title: `断点：${record.method} ${record.url.length > 60 ? record.url.slice(0, 60) + '…' : record.url}`,
            subtitle: bpQueue.length ? `队列还有 ${bpQueue.length} 个` : '',
            width: 820,
            onClose: () => {
                if (activeDrawer === d) activeDrawer = null;
                bpShowing = false;
                scope.setTimeout(showNextBreakpoint, 50);
            }
        });
        d.body.innerHTML = `
            <div class="form-row">
                <div class="form-item" style="flex:0 0 110px"><label>方法</label><input class="input mono" id="bp-method"></div>
                <div class="form-item" style="flex:1"><label>URL</label><input class="input mono" id="bp-url"></div>
            </div>
            <div class="form-item"><label>Headers（JSON）</label><textarea class="textarea code-input" id="bp-headers" rows="6" spellcheck="false"></textarea></div>
            <div class="form-item"><label>Body（UTF-8 文本；二进制内容请勿改动后转发）</label><textarea class="textarea code-input" id="bp-body" rows="6" spellcheck="false"></textarea></div>
            <div class="form-hint" id="bp-hint"></div>`;
        d.body.dataset.bpId = id;
        const f = s => d.body.querySelector(s);
        f('#bp-method').value = record.method; f('#bp-url').value = record.url;
        f('#bp-headers').value = JSON.stringify(record.headers || {}, null, 2);
        const text = b64ToText(record.body || '');
        f('#bp-body').value = text;
        f('#bp-hint').textContent = (record.body && !text) ? 'Body 非 UTF-8 文本（可能是二进制/压缩），请选择「原样放行」。' : '';
        const decide = async (action, useEditor) => {
            const bpId = d.body.dataset.bpId;
            if (!bpId) return;
            const payload = { id: bpId, action };
            if (useEditor) {
                let headers;
                try { headers = JSON.parse(f('#bp-headers').value || '{}'); } catch (e) { toast('Headers 不是合法 JSON', 'warn'); return; }
                payload.modified = { method: f('#bp-method').value.trim().toUpperCase(), url: f('#bp-url').value.trim(), headers, body: textToB64(f('#bp-body').value) };
            }
            const res = await api.netsec.decision(payload);
            if (!alive()) return;
            if (res && !res.ok) toast(res.message, 'warn');
            d.close();
        };
        d.setFooter([
            { label: '丢弃请求', danger: true, onClick: () => decide('drop', false) },
            { label: '原样放行', onClick: () => decide('forward', false) },
            { label: '修改后重放', key: 'modified', primary: true, onClick: () => decide('forward', true) }
        ]);
        d.open();
    }

    /* ---- 事件绑定（全部经 scope） ---- */
    on('#ns-tabs', 'click', e => { const tab = e.target.closest('[data-tab]'); if (tab) showTab(tab.dataset.tab); });
    on('#ns-send', 'click', doSend);
    on('#ns-save-case', 'click', saveCase);
    on('#ns-curl-parse', 'click', () => openCurl('parse'));
    on('#ns-curl-gen', 'click', () => openCurl('gen'));

    on('#np-start', 'click', async () => {
        if (!guardAdmin('启动抓包代理', 'netsec')) return;
        const res = await api.netsec.proxy.start({ port: Number(q('#np-port').value) || 8899, breakpoints: q('#np-breakpoints').checked });
        if (!alive()) return;
        toast(res && res.ok ? `代理已启动：127.0.0.1:${res.port}` : ((res && res.message) || '启动失败'), res && res.ok ? 'success' : 'danger');
        refreshProxyStatus();
    });
    on('#np-stop', 'click', async () => {
        if (!guardAdmin('停止抓包代理', 'netsec')) return;
        await api.netsec.proxy.stop();
        if (!alive()) return;
        packets.unshift({ id: 'sys_stop', at: new Date().toLocaleString('zh-CN', { hour12: false }), method: '—', url: '代理已停止（下表为此前抓到的记录，启动后继续刷新）', result: 'stopped' });
        paintPackets(); refreshProxyStatus();
    });
    on('#np-clear', 'click', () => { packets = []; paintPackets(); });
    on('#np-breakpoints', 'change', async e => {
        const on_ = e.target.checked;
        if (!guardAdmin('切换断点模式', 'netsec')) { e.target.checked = !on_; return; }
        const res = await api.netsec.proxy.setBreakpoints(on_);
        if (!alive()) return;
        if (!res || !res.ok) { e.target.checked = !on_; toast((res && res.message) || '切换失败', 'warn'); return; }
        toast(res.breakpoints ? '断点已开启：下一个明文 HTTP 请求将弹出改包窗口' : '断点已关闭：请求直接转发', 'info');
    });
    on('#np-sysproxy', 'change', async e => {
        const on_ = e.target.checked;
        if (!guardAdmin('接管系统代理', 'netsec')) { e.target.checked = !on_; return; }
        const res = await api.netsec.sysproxy({ action: on_ ? 'on' : 'off' });
        if (!alive()) return;
        if (!res || !res.ok) { e.target.checked = !on_; toast((res && res.message) || '操作失败', 'danger'); return; }
        toast(on_ ? `系统代理已接管 → ${res.server}（${res.note || '部分应用需重启生效'}）` : '系统代理已恢复原设置', 'success');
    });
    api.netsec.sysproxy({ action: 'status' }).then(st => { if (alive() && st && st.ok) q('#np-sysproxy').checked = !!st.enabled; }).catch(() => {});

    scope.delegate(q('#np-tbody'), 'click', 'tr[data-idx]', (e, tr) => openPacketDetail(Number(tr.dataset.idx)));
    on('#na-open', 'click', async () => {
        if (!guardAdmin('打开流量包', 'netsec')) return;
        const res = await api.pcap.open();
        if (!alive() || !res || res.canceled) return;
        if (res.ok) { toast(`已解析 ${res.file}：${res.count} 报文 · 跨度 ${res.spanSec}s`, 'success'); refreshPcapList(); }
        else toast(res.message, 'danger');
    });
    on('#na-live', 'click', toggleLive);
    on('#na-filter', 'input', applyPcapFilter);
    scope.delegate(q('#na-tbody'), 'click', 'tr[data-no]', (e, tr) => showPcapDetail(Number(tr.dataset.no)));
    on('#na-follow', 'click', followTcpStream);

    scope.delegate(q('#nc-tbody'), 'click', '[data-act]', async (e, btn) => {
        const item = cases.find(c => c.id === btn.closest('tr').dataset.id);
        if (!item) return;
        if (btn.dataset.act === 'load') { fillForm(item); return; }
        if (!guardAdmin('删除请求案例', 'netsec')) return;
        if (!await ask({ message: `删除案例「${item.name}」？`, danger: true, confirmText: '删除' })) return;
        await api.netsec.cases.remove(item.id);
        if (alive()) loadCases();
    });
    scope.delegate(q('#nh-tbody'), 'click', '[data-act="replay"]', (e, btn) => {
        const tr = btn.closest('tr');
        fillForm({ method: tr.dataset.method, url: tr.dataset.url, headers: '', body: '' });
    });
    on('#nh-clear', 'click', async () => {
        if (!guardAdmin('清空历史', 'netsec')) return;
        if (!await ask({ message: '清空网络安全工作台的全部历史记录？', danger: true, confirmText: '清空' })) return;
        await api.netsec.clearHistory();
        if (alive()) loadHistory();
    });

    /* ---- 实时订阅：scope.defer 统一退订，切页不泄漏 ---- */
    scope.defer(api.netsec.onPacket(packet => {
        if (!alive()) return;
        packets.unshift(packet);
        if (packets.length > 300) packets.length = 300;
        if (currentTab === 'proxy') paintPackets();
        refreshProxyStatus().catch(() => {});
    }));
    scope.defer(api.netsec.onBreakpoint(entry => {
        if (!alive()) return;
        bpQueue.push(entry); showNextBreakpoint();
    }));
    scope.defer(api.pcap.onLive(entry => {
        if (!alive() || !entry) return;
        if (entry.added && entry.added.length) {
            pcapAll = pcapAll.concat(entry.added);
            if (!pcapFirstTs) pcapFirstTs = pcapAll[0].ts;
            if (currentTab === 'pcap') applyPcapFilter();
        } else if (entry.finished && currentTab === 'pcap') applyPcapFilter();
    }));
    scope.defer(() => { if (activeDrawer) activeDrawer.destroy(); });

    Promise.all([loadCases(), loadHistory(), refreshProxyStatus(), paintPackets(), initTrafficTab()])
        .then(() => { if (alive()) applyReadonly(root); })
        .catch(() => {});
    return scope.dispose;
}
