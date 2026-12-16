/**
 * 系统运维 · 凭据台账（凭证中心，仅系统管理员）
 * 数据流：ledger:list（聚合掩码列表）· ledger:unlock|lock|status（Vault 式解锁会话）
 *        ledger:reveal（解锁期内免口令解密，锁定态强制登录口令二次校验）· audit:query（解密留痕）
 *        新增登记走各来源模块通道（accounts/dbconfig/hosts/docker:host:save），与源模块实时联动
 *        备份与迁移（system:backup:*）与外置密钥（system:secrets:*）自原「备份与密钥」页并入
 *
 * UI 内核迁移：模块级 root/rows/filter/expireFilter/keyword/revealed/unlockInfo/unlockTimer/
 * hotkeyHandler 全部收进 mount 的 createScope；口令确认与快速登记 2 个手写 modal 换抽屉，
 * 导入确认换内核确认框；状态换形状+文字+颜色三重编码；列表走 resource；卸载自动清定时器、
 * 撤销明文、摘除快捷键监听。
 * 安全语义不变：列表接口永不明文下发；查看明文走 ledger.reveal 专门通道并审计；
 * 明文只存内存 Map、30 秒自动回隐；上锁/切页立即清空明文。
 */
import { api, demoMode } from '../api.js';
import { esc, toast, demoBanner, emptyRow, loadingRow, guardAdmin } from '../ui.js';
import { createScope, resource, drawer, confirm as ask, segmented, searchBox, status, tag } from '../kit/index.js';

const KIND_TONE = { account: 'info', db: 'ok', host: 'warn', docker: 'neutral' };
const KIND_FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'account', label: '业务系统' },
    { id: 'db', label: '数据源' },
    { id: 'host', label: '主机 SSH' },
    { id: 'docker', label: 'Docker 端点' }
];
/** 快速登记支持的类型 → 来源模块保存通道（与源模块数据同源，天然联动） */
const ADD_KINDS = [
    { id: 'account', label: '业务系统账号', api: 'accounts' },
    { id: 'db', label: '数据库数据源', api: 'db' },
    { id: 'host', label: 'SSH 主机', api: 'host' },
    { id: 'docker', label: 'Docker 端点', api: 'docker' }
];
const AUTO_HIDE_MS = 30000;
const UNLOCK_POLL_MS = 10000;

const rowKey = r => `${r.kind}:${r.id}`;

/* ---------------- 到期计算（纯函数） ---------------- */

function expireState(r) {
    if (!r.expiresAt) return null;
    const today = new Date();
    const target = new Date(`${r.expiresAt}T23:59:59`);
    if (Number.isNaN(target.getTime())) return null;
    const days = Math.ceil((target - today) / 86400000);
    if (days < 0) return { text: `已过期 ${-days} 天`, tone: 'danger', days };
    if (days <= 7) return { text: `${days} 天后到期`, tone: 'warn', days };
    return { text: r.expiresAt, tone: 'ok', days };
}

/* ---------------- 随机口令 / 强度（纯函数） ---------------- */

const CHARSET = {
    lower: 'abcdefghijkmnopqrstuvwxyz',
    upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ',
    digit: '23456789',
    symbol: '!@#$%^&*()-_=+'
};

function genPassword(len, sets) {
    const pool = sets.map(s => CHARSET[s]).join('');
    if (!pool) return '';
    const bytes = new Uint32Array(len);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => pool[b % pool.length]).join('');
}

/** 粗略强度：字符集种类 × 长度熵 */
function strengthOf(pwd) {
    if (!pwd) return { score: 0, label: '—', tone: 'neutral' };
    let pool = 0;
    if (/[a-z]/.test(pwd)) pool += 26;
    if (/[A-Z]/.test(pwd)) pool += 26;
    if (/[0-9]/.test(pwd)) pool += 10;
    if (/[^A-Za-z0-9]/.test(pwd)) pool += 20;
    const entropy = pwd.length * Math.log2(pool || 1);
    if (entropy >= 90) return { score: 4, label: '很强', tone: 'ok' };
    if (entropy >= 65) return { score: 3, label: '强', tone: 'ok' };
    if (entropy >= 45) return { score: 2, label: '中等', tone: 'warn' };
    return { score: 1, label: '弱', tone: 'danger' };
}

/** 各类型的专属字段（名称/账号/口令为公共字段） */
const ADD_FIELDS = {
    account: [
        { id: 'url', label: '地址', placeholder: 'https://...' },
        { id: 'expiresAt', label: '有效期（可选，到期提醒）', type: 'date' }
    ],
    db: [
        { id: 'type', label: '数据库类型', type: 'select', options: [['mysql', 'MySQL'], ['oracle', 'Oracle'], ['postgres', 'PostgreSQL']] },
        { id: 'host', label: '主机', placeholder: '10.0.0.1' },
        { id: 'port', label: '端口', placeholder: '1521' },
        { id: 'database', label: '库名/SID', placeholder: 'orcl' }
    ],
    host: [
        { id: 'ip', label: 'IP 地址 *', placeholder: '10.0.12.11' },
        { id: 'port', label: 'SSH 端口', placeholder: '22' }
    ],
    docker: [
        { id: 'connKind', label: '连接方式', type: 'select', options: [['pipe', '本机 socket'], ['tcp', 'TCP（需 token）']] },
        { id: 'host', label: 'TCP 主机', placeholder: 'connKind=tcp 时填写' },
        { id: 'port', label: 'TCP 端口', placeholder: '2375' }
    ]
};

/* ---------------- 视图 ---------------- */

export function render() {
    return `${demoBanner(demoMode)}
    <div class="page">
        <header class="page-head">
            <div class="page-head-titles">
                <h2>凭据台账</h2>
                <p>业务系统 / 数据源 / 主机 SSH / Docker 端点统一台账，与源模块实时联动 · AES-256-GCM 加密存储 · 仅系统管理员可解密查看</p>
            </div>
        </header>

        <div class="kt-notice kt-notice-info">
            <span>列表接口永不下发明文口令；查看明文经专门通道并写入审计日志，30 秒后自动隐藏；上锁或切页立即隐藏全部明文。</span>
        </div>

        <section class="kt-card">
            <div class="kt-toolbar">
                <div class="kt-toolbar-left" id="ledger-search-host"></div>
                <div class="kt-toolbar-right">
                    <button type="button" class="btn btn-ghost btn-sm" id="ledger-refresh">刷新</button>
                    <button type="button" class="btn btn-primary btn-sm" data-write id="ledger-quick-add">+ 登记凭据</button>
                </div>
            </div>
            <div class="kt-toolbar">
                <div class="kt-toolbar-left">
                    <span id="ld-unlock" class="row-center" role="status"></span>
                </div>
                <div class="kt-toolbar-right">
                    <label class="muted env-path" for="ledger-expire-filter">到期状态</label>
                    <select class="select" id="ledger-expire-filter" style="width:150px">
                        <option value="all">全部</option>
                        <option value="expired">已过期</option>
                        <option value="soon">7 日内到期</option>
                        <option value="set">设置了有效期</option>
                    </select>
                </div>
            </div>
            <div class="kt-toolbar">
                <div class="kt-toolbar-left" id="ledger-kind-tabs"></div>
            </div>
            <div class="table-wrap">
                <table class="table">
                    <thead><tr>
                        <th>类型</th><th>名称</th><th>地址</th><th>账号</th><th>口令</th><th>有效期</th><th>备注</th><th>操作</th>
                    </tr></thead>
                    <tbody id="ledger-tbody">${loadingRow(8)}</tbody>
                </table>
            </div>
            <div class="form-hint" id="ledger-summary"></div>
        </section>

        <div class="grid-2">
            <section class="kt-card">
                <header class="kt-card-head">
                    <div>
                        <h3 class="kt-card-title">备份与迁移</h3>
                        <p class="kt-card-desc">全量配置（含台账凭据密文）导出为口令加密文件 · scrypt + AES-256-GCM</p>
                    </div>
                </header>
                <div class="kt-card-body">
                    <div class="form-item">
                        <label for="bk-export-pass">备份口令（至少 8 位）</label>
                        <input class="input" type="password" id="bk-export-pass" autocomplete="new-password" placeholder="用于加密备份文件，导入时需要输入">
                    </div>
                    <div class="form-item">
                        <label for="bk-export-pass2">确认口令</label>
                        <input class="input" type="password" id="bk-export-pass2" autocomplete="new-password">
                    </div>
                    <label class="check-item"><input type="checkbox" id="bk-include-users" checked>
                        <div><strong>包含用户与权限矩阵</strong><span class="muted" style="font-size:11.5px">登录口令为 scrypt 哈希，可跨机恢复</span></div>
                    </label>
                    <label class="check-item"><input type="checkbox" id="bk-include-history">
                        <div><strong>包含执行历史</strong><span class="muted" style="font-size:11.5px">任务 / SQL / ETL 记录与告警（体积较大，默认不含）</span></div>
                    </label>
                    <div class="kt-toolbar">
                        <div class="kt-toolbar-left"><span class="muted env-path" id="bk-export-msg"></span></div>
                        <div class="kt-toolbar-right">
                            <button type="button" class="btn btn-primary btn-sm" data-write id="btn-bk-export">导出备份…</button>
                        </div>
                    </div>
                    <div class="form-item">
                        <label for="bk-import-pass">导入：备份口令</label>
                        <input class="input" type="password" id="bk-import-pass" autocomplete="off" placeholder="输入导出时设置的口令">
                    </div>
                    <div class="form-item">
                        <label for="bk-import-mode">导入模式</label>
                        <select class="select" id="bk-import-mode" style="width:100%">
                            <option value="merge">合并（同 id 覆盖，其余追加）</option>
                            <option value="replace">替换（集合整体覆盖）</option>
                        </select>
                        <div class="form-hint">导入前自动保留当前库快照（.pre-import-*）；「替换」会覆盖同名集合，执行前请确认</div>
                    </div>
                    <div class="kt-toolbar">
                        <div class="kt-toolbar-left"><span class="muted env-path" id="bk-import-msg"></span></div>
                        <div class="kt-toolbar-right">
                            <button type="button" class="btn btn-danger btn-sm" data-write id="btn-bk-import">选择备份文件并导入…</button>
                        </div>
                    </div>
                </div>
            </section>

            <section class="kt-card">
                <header class="kt-card-head">
                    <div>
                        <h3 class="kt-card-title">外置密钥配置</h3>
                        <p class="kt-card-desc">敏感数据由 gitignore 外置文件注入（配置外挂），修改后自动生效无需重启</p>
                    </div>
                    <div class="kt-card-actions"><span id="sk-state" role="status">检查中</span></div>
                </header>
                <div class="kt-card-body">
                    <div class="form-item">
                        <label for="sk-file">当前生效文件</label>
                        <input class="input mono" id="sk-file" readonly placeholder="—">
                        <div class="form-hint">查找顺序：SGOPS_SECRETS_FILE 环境变量 → exe 同目录 sgops.secrets.json → 数据目录；键格式：db:源ID / host:主机ID / docker:端点ID / ledger:条目ID / acc:账号ID</div>
                    </div>
                    <label class="check-item" style="margin-bottom:12px">
                        <input type="checkbox" id="sk-autosync">
                        <div><strong>自动同步</strong><span class="muted" style="font-size:11.5px">应用内保存/删除凭据时自动写入或移除外置文件对应键（v1: 本机密文）</span></div>
                    </label>
                    <div class="kt-toolbar">
                        <div class="kt-toolbar-left"><span class="muted env-path" id="sk-msg"></span></div>
                        <div class="kt-toolbar-right">
                            <button type="button" class="btn btn-ghost btn-sm" data-write id="btn-sk-refresh">刷新状态</button>
                            <button type="button" class="btn btn-primary btn-sm" data-write id="btn-sk-template">生成模板文件</button>
                        </div>
                    </div>
                    <div class="form-item" style="margin-top:10px">
                        <label for="sk-plain">加密工具（明文 → v1: 本机密文）</label>
                        <div class="row-center">
                            <input class="input" id="sk-plain" type="password" placeholder="输入要加密的密钥/口令" style="flex:1">
                            <button type="button" class="btn btn-ghost btn-sm" data-write id="btn-sk-encrypt">加密</button>
                        </div>
                        <textarea class="textarea mono" id="sk-cipher" rows="2" readonly placeholder="生成的 v1:... 密文（仅本机可解密）" style="margin-top:8px;font-size:11.5px"></textarea>
                    </div>
                </div>
            </section>
        </div>

        <section class="kt-card">
            <header class="kt-card-head">
                <div>
                    <h3 class="kt-card-title">解密留痕</h3>
                    <p class="kt-card-desc">解锁 / 查看明文 / 校验失败均记录于审计日志（点「刷新」重新拉取）</p>
                </div>
                <div class="kt-card-actions">
                    <button type="button" class="btn btn-ghost btn-sm" id="ld-log-refresh">刷新</button>
                </div>
            </header>
            <div class="kt-card-body" id="ld-reveal-log"><div class="empty">展开后加载</div></div>
        </section>
    </div>`;
}

/* ---------------- 挂载 ---------------- */

export function mount(root) {
    const scope = createScope();
    const q = sel => root.querySelector(sel);
    const alive = () => !scope.isDisposed();
    const failure = err => ({ ok: false, message: err && err.message });

    let filter = 'all';
    let expireFilter = 'all';
    let keyword = '';
    /** 'kind:id' → { plain, timer } */
    const revealed = new Map();
    /** 解锁状态：{ unlocked, until } */
    let unlockInfo = { unlocked: false, until: 0 };
    let activeDrawer = null;

    const list = resource(() => api.ledger.list());
    scope.defer(() => list.dispose());

    const tbody = q('#ledger-tbody');

    function clearAllRevealed() {
        revealed.forEach(entry => scope.clearTimeout(entry.timer));
        revealed.clear();
    }

    /* ---- 行渲染 ---- */
    function displayPassword(r) {
        const hit = revealed.get(rowKey(r));
        return hit ? `<span class="mono ledger-plain">${esc(hit.plain)}</span>`
            : `<span class="mono muted">${esc(r.passwordMasked || '（未保存口令）')}</span>`;
    }

    function actionButtons(r) {
        if (!r.hasPassword) return '<span class="muted" style="font-size:12px">无口令</span>';
        const open = revealed.has(rowKey(r));
        return `
            <button type="button" class="btn-link" data-act="reveal" data-id="${esc(r.id)}" data-kind="${esc(r.kind)}">${open ? '隐藏' : '查看'}</button>
            ${open ? `<button type="button" class="btn-link" data-act="copy" data-id="${esc(r.id)}" data-kind="${esc(r.kind)}">复制</button>` : ''}
            <button type="button" class="btn-link" data-goto="${esc(r.goto)}" title="前往对应管理页维护">管理</button>`;
    }

    function rowHtml(r) {
        const exp = expireState(r);
        return `
        <tr data-key="${esc(rowKey(r))}">
            <td>${tag(r.kindLabel, KIND_TONE[r.kind] || 'neutral')}</td>
            <td><strong>${esc(r.name)}</strong></td>
            <td class="mono env-path">${esc(r.target)}</td>
            <td class="mono">${esc(r.user)}</td>
            <td class="pwd-cell">${displayPassword(r)}</td>
            <td>${exp ? status(exp.tone, exp.text) : '<span class="muted">-</span>'}</td>
            <td class="muted env-path">${esc(r.note || '-')}</td>
            <td>${actionButtons(r)}</td>
        </tr>`;
    }

    const paint = () => {
        const data = list.data || [];
        const kw = keyword.trim().toLowerCase();
        const shown = data.filter(r => {
            if (filter !== 'all' && r.kind !== filter) return false;
            const exp = expireState(r);
            if (expireFilter === 'expired' && !(exp && exp.days < 0)) return false;
            if (expireFilter === 'soon' && !(exp && exp.days >= 0 && exp.days <= 7)) return false;
            if (expireFilter === 'set' && !exp) return false;
            if (kw && !`${r.name} ${r.user} ${r.target} ${r.note}`.toLowerCase().includes(kw)) return false;
            return true;
        });
        tbody.innerHTML = list.loading ? loadingRow(8)
            : list.error ? emptyRow(8, '台账加载失败：' + list.error)
                : shown.length ? shown.map(rowHtml).join('')
                    : emptyRow(8, data.length ? '无匹配条目' : '暂无凭据');
        const expired = data.filter(r => { const e = expireState(r); return e && e.days < 0; }).length;
        const soon = data.filter(r => { const e = expireState(r); return e && e.days >= 0 && e.days <= 7; }).length;
        const extra = shown.length !== data.length ? ` · 筛选出 ${shown.length} 条` : '';
        q('#ledger-summary').textContent =
            `共 ${data.length} 条凭据${extra} · 已过期 ${expired} · 7 日内到期 ${soon} · 明文展示 ${revealed.size} 条（30 秒自动隐藏）`;
    };
    scope.defer(list.subscribe(paint));

    /* ---- 解锁状态条 ---- */
    function paintUnlock() {
        const box = q('#ld-unlock');
        if (!box) return;
        const remain = unlockInfo.unlocked ? Math.max(0, Math.round((unlockInfo.until - Date.now()) / 1000)) : 0;
        box.innerHTML = unlockInfo.unlocked
            ? `${status('ok', '已解锁')}<span class="muted env-path">剩 ${remain} 秒免口令</span>
               <button type="button" class="btn btn-ghost btn-sm" data-ul="lock" id="ld-lock">立即上锁</button>`
            : `${status('neutral', '已锁定')}<span class="muted env-path">查看明文需登录口令；解锁后 5 分钟免重复输入</span>
               <button type="button" class="btn btn-ghost btn-sm" data-ul="unlock" id="ld-unlock-btn">解锁</button>`;
    }

    /* ---- 口令确认抽屉（解锁与单条查看共用）；回调抛错时保留抽屉显示错误 ---- */
    function askPass(title, onOk) {
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({
            title,
            width: 440,
            onClose: () => { if (activeDrawer === d) activeDrawer = null; }
        });
        d.body.innerHTML = `
            <div class="kt-notice kt-notice-info"><span>请输入<strong>当前登录账号的口令</strong>进行校验；操作会写入审计日志。</span></div>
            <div class="form-item" style="margin-top:12px">
                <label for="ld-pass">登录口令</label>
                <input class="input" id="ld-pass" type="password" autocomplete="current-password" placeholder="登录口令">
                <div class="form-hint" id="ld-pass-msg"></div>
            </div>`;
        const input = d.body.querySelector('#ld-pass');
        const msg = d.body.querySelector('#ld-pass-msg');
        const submit = async () => {
            const pass = input.value;
            if (!pass) { msg.innerHTML = '<span class="text-danger">请输入登录口令</span>'; return; }
            msg.textContent = '';
            d.body.inert = true;
            try {
                await onOk(pass);
                d.body.inert = false;
                d.setDirty(false);
                d.close();
            } catch (err) {
                d.body.inert = false;
                msg.innerHTML = `<span class="text-danger">${esc((err && err.message) || '校验失败')}</span>`;
            }
        };
        input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
        d.setFooter([
            { label: '取消', onClick: d.requestClose },
            { label: '确认', key: 'pass-ok', primary: true, busyText: '校验中…', onClick: submit }
        ]);
        d.open();
    }

    async function lockLedger() {
        await api.ledger.lock().catch(failure);
        if (!alive()) return;
        unlockInfo = { unlocked: false, until: 0 };
        clearAllRevealed();
        paintUnlock();
        paint();
        toast('台账已上锁', 'info');
    }

    function requestUnlock() {
        askPass('解锁台账', async pass => {
            const res = await api.ledger.unlock(pass).catch(failure);
            if (!alive()) return;
            if (!res || !res.ok) throw new Error((res && res.message) || '解锁失败');
            unlockInfo = { unlocked: true, until: res.until };
            paintUnlock();
            toast('已解锁：5 分钟内查看明文免重复输入口令', 'success');
        });
    }

    async function refreshUnlockStatus() {
        const st = await api.ledger.status().catch(() => null);
        if (!alive() || !st) return;
        if (st.ok) unlockInfo = st;
        paintUnlock();
    }

    /* ---- 查看明文 / 隐藏 / 复制 ---- */
    function hideRow(row) {
        const hit = revealed.get(rowKey(row));
        if (hit) { scope.clearTimeout(hit.timer); revealed.delete(rowKey(row)); }
        paint();
    }

    async function revealRow(row) {
        if (!guardAdmin('解密查看凭据')) return;
        const attempt = async pass => {
            const payload = { kind: row.kind, id: row.id };
            if (pass) payload.password = pass;
            const res = await api.ledger.reveal(payload).catch(failure);
            if (!alive()) return;
            if (!res || !res.ok) {
                if (res && res.locked) { unlockInfo = { unlocked: false, until: 0 }; paintUnlock(); }
                throw new Error((res && res.message) || '解密失败');
            }
            const st = await api.ledger.status().catch(() => null);
            if (!alive()) return;
            if (st && st.ok) unlockInfo = st;   // 主进程可能因本次校验自动续解锁
            paintUnlock();
            const timer = scope.setTimeout(() => hideRow(row), AUTO_HIDE_MS);
            revealed.set(rowKey(row), { plain: res.password, timer });
            paint();
            toast(`已显示「${row.name}」明文，30 秒后自动隐藏`, 'success');
        };
        if (!unlockInfo.unlocked) {
            askPass('解密确认 · 首次输入后 5 分钟免口令', attempt);
            return;
        }
        try {
            await attempt(null);                     // 解锁态直接查看
        } catch (err) {
            if (!alive()) return;
            toast(err.message, 'danger');
            if (!unlockInfo.unlocked) askPass('解密确认 · 首次输入后 5 分钟免口令', attempt);
        }
    }

    function copyText(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(
                () => toast('口令已复制到剪贴板', 'success'),
                () => toast('复制失败，请手动选中', 'warn'));
            return;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        toast('口令已复制到剪贴板', 'success');
    }

    /* ---- 快速登记抽屉（多类型写回来源模块） ---- */
    function openQuickAdd(presetKind) {
        if (!guardAdmin('登记凭据')) return;
        if (activeDrawer) activeDrawer.destroy();
        const d = activeDrawer = drawer({
            title: '登记凭据（写回来源模块）',
            subtitle: '保存后同步出现在对应管理模块，台账实时联动',
            width: 560,
            onClose: () => { if (activeDrawer === d) activeDrawer = null; }
        });
        const kindOptions = ADD_KINDS.map(k =>
            `<option value="${k.id}"${k.id === presetKind ? ' selected' : ''}>${esc(k.label)}</option>`).join('');
        d.body.innerHTML = `
            <div class="form-row">
                <div class="form-item"><label for="qa-kind">凭据类型 *</label><select class="select" id="qa-kind" style="width:100%">${kindOptions}</select></div>
                <div class="form-item"><label for="qa-name">名称 *</label><input class="input" id="qa-name" placeholder="如：堡垒机 / 生产库 / app-server-01"></div>
            </div>
            <div id="qa-extra"></div>
            <div class="form-row">
                <div class="form-item"><label for="qa-user">账号 / Token 名</label><input class="input mono" id="qa-user"></div>
                <div class="form-item" id="qa-pass-wrap"><label for="qa-pass">口令 / Token *</label>
                    <div class="row-center">
                        <input class="input mono" id="qa-pass" type="text" style="flex:1" autocomplete="off">
                        <button type="button" class="btn btn-ghost btn-sm" id="qa-gen">随机生成</button>
                    </div>
                </div>
            </div>
            <div class="row-center" style="margin-bottom:12px">
                <div class="strength-bar"><i id="qa-strength-fill"></i></div>
                <span class="muted" id="qa-strength-text" style="font-size:12px">强度 —</span>
                <span class="spacer"></span>
                <label class="muted" for="qa-len" style="font-size:12px">长度</label>
                <input class="input" id="qa-len" type="number" min="6" max="64" value="16" style="width:64px">
            </div>
            <div class="form-hint">保存后条目即出现在对应管理模块（主机管理 / 数据库配置 / 容器运维 / 多系统账号），台账与源模块实时同步。</div>`;
        const $ = sel => d.body.querySelector(sel);

        const paintExtra = () => {
            const kind = $('#qa-kind').value;
            $('#qa-extra').innerHTML = `<div class="form-row">${(ADD_FIELDS[kind] || []).map(f => {
                if (f.type === 'select') {
                    return `<div class="form-item"><label for="qa-${f.id}">${esc(f.label)}</label><select class="select" id="qa-${f.id}" style="width:100%">
                        ${f.options.map(o => `<option value="${esc(o[0])}">${esc(o[1])}</option>`).join('')}</select></div>`;
                }
                return `<div class="form-item"><label for="qa-${f.id}">${esc(f.label)}</label><input class="input${f.type === 'date' ? '' : ' mono'}" id="qa-${f.id}" type="${f.type || 'text'}" placeholder="${esc(f.placeholder || '')}"></div>`;
            }).join('')}</div>`;
        };
        paintExtra();
        $('#qa-kind').addEventListener('change', paintExtra);

        const paintStrength = () => {
            const s = strengthOf($('#qa-pass').value);
            const fill = $('#qa-strength-fill');
            fill.style.width = `${s.score * 25}%`;
            fill.className = s.tone === 'ok' ? 'green' : s.tone === 'warn' ? 'amber' : s.tone === 'danger' ? 'red' : '';
            $('#qa-strength-text').textContent = `强度 ${s.label}`;
        };
        $('#qa-pass').addEventListener('input', paintStrength);
        $('#qa-gen').addEventListener('click', () => {
            const len = Math.min(64, Math.max(6, Number($('#qa-len').value) || 16));
            $('#qa-pass').value = genPassword(len, ['lower', 'upper', 'digit', 'symbol']);
            paintStrength();
        });

        const saveQuick = async () => {
            const kind = $('#qa-kind').value;
            const name = $('#qa-name').value.trim();
            const user = $('#qa-user').value.trim();
            const pass = $('#qa-pass').value;
            if (!name) { toast('请填写名称', 'warn'); return; }
            const val = id => { const el = $(`#qa-${id}`); return el ? el.value.trim() : ''; };
            let res;
            if (kind === 'account') {
                if (!user) { toast('账号为必填', 'warn'); return; }
                res = await api.accounts.save({ name, url: val('url'), user, password: pass, expiresAt: val('expiresAt'), status: 'ok' });
            } else if (kind === 'db') {
                res = await api.dbConfig.save({ name, type: val('type') || 'oracle', host: val('host'), port: Number(val('port')) || undefined,
                    database: val('database'), user, password: pass, enabled: true });
            } else if (kind === 'host') {
                if (!val('ip')) { toast('IP 地址为必填', 'warn'); return; }
                res = await api.hosts.save({ name, ip: val('ip'), port: Number(val('port')) || 22, user: user || 'root',
                    authType: 'password', password: pass, tags: [] });
            } else {
                const dk = val('connKind') === 'tcp' ? 'tcp' : 'pipe';
                res = await api.docker.hosts.save({ name, kind: dk, host: dk === 'tcp' ? val('host') : '', port: dk === 'tcp' ? (Number(val('port')) || 2375) : '',
                    pipePath: '', hostId: '', token: pass, tags: [], status: 'unknown' });
            }
            if (!alive()) return;
            if (res && res.ok !== false) {
                toast(`凭据已加密登记到「${(ADD_KINDS.find(k => k.id === kind) || {}).label}」，台账与源模块已同步`, 'success');
                d.setDirty(false);
                d.close();
                list.load();
            } else toast((res && res.message) || '登记失败', 'danger');
        };

        d.setFooter([
            { label: '取消', onClick: d.requestClose },
            { label: '登记入库（加密存储）', key: 'quick-save', primary: true, busyText: '登记中…', onClick: saveQuick }
        ]);
        d.open();
    }

    /* ---- 解密留痕 ---- */
    async function loadRevealLog() {
        const box = q('#ld-reveal-log');
        box.innerHTML = '<div class="empty">读取中...</div>';
        try {
            const res = await api.audit.query({ keyword: '台账', limit: 30 });
            if (!alive()) return;
            const records = (res && res.records) || [];
            box.innerHTML = records.length
                ? `<div class="table-wrap" style="max-height:220px;overflow:auto"><table class="table"><tbody>
                    ${records.slice(0, 20).map(r => `<tr>
                        <td class="muted env-path" style="width:130px">${esc(r.time || r.createdAt || '')}</td>
                        <td class="mono" style="width:80px">${esc(r.user || '-')}</td>
                        <td class="env-path">${esc(r.detail || '')}</td>
                        <td style="width:80px">${r.result === 'failed' ? status('danger', '失败') : status('neutral', '留痕')}</td>
                    </tr>`).join('')}
                   </tbody></table></div>`
                : '<div class="empty">近期无台账相关审计记录</div>';
        } catch (err) {
            if (alive()) box.innerHTML = `<div class="empty">读取失败：${esc(err.message)}</div>`;
        }
    }

    /* ---- 外置密钥状态 ---- */
    async function refreshSecrets() {
        const badge = q('#sk-state');
        const fileEl = q('#sk-file');
        try {
            const s = await api.system.secrets.status();
            if (!alive()) return;
            if (!s || !s.ok) { badge.innerHTML = status('neutral', '不可用'); return; }
            fileEl.value = s.file || '';
            q('#sk-autosync').checked = s.autoSync !== false;
            if (s.error) badge.innerHTML = status('danger', '解析错误');
            else if (s.exists && s.count > 0) badge.innerHTML = status('ok', `已注入 ${s.count} 项` + (s.aiKeys && s.aiKeys.length ? ' · 含 AI' : ''));
            else if (s.exists) badge.innerHTML = status('warn', '文件存在（未填值）');
            else badge.innerHTML = status('neutral', '未启用');
        } catch (err) {
            if (alive()) badge.innerHTML = status('danger', '查询失败');
        }
    }

    /* ---- 备份与迁移 ---- */
    async function doExport() {
        if (!guardAdmin('导出配置备份')) return;
        const pass = q('#bk-export-pass').value;
        const pass2 = q('#bk-export-pass2').value;
        const msg = q('#bk-export-msg');
        if (pass.length < 8) { toast('备份口令至少 8 位', 'warn'); return; }
        if (pass !== pass2) { toast('两次输入的口令不一致', 'warn'); return; }
        msg.textContent = '加密导出中...';
        const res = await api.system.backup.export({
            passphrase: pass,
            includeUsers: q('#bk-include-users').checked,
            includeHistory: q('#bk-include-history').checked
        }).catch(failure);
        if (!alive()) return;
        if (res && res.ok) {
            msg.textContent = `已导出：${res.filePath}`;
            toast('备份文件已加密导出', 'success');
        } else if (res && !res.canceled) {
            msg.textContent = '';
            toast((res && res.message) || '导出失败', 'danger');
        } else {
            msg.textContent = '';
        }
    }

    async function doImport() {
        if (!guardAdmin('导入配置备份')) return;
        const pass = q('#bk-import-pass').value;
        const mode = q('#bk-import-mode').value;
        const msg = q('#bk-import-msg');
        if (!pass) { toast('请输入备份口令', 'warn'); return; }
        if (mode === 'replace') {
            const ok = await ask({
                title: '导入配置备份',
                message: '「替换」模式将整体覆盖同名配置集合，确认继续？',
                danger: true, confirmText: '继续导入'
            });
            if (!ok || !alive()) return;
        }
        msg.textContent = '解密校验中...';
        const res = await api.system.backup.import({ passphrase: pass, mode }).catch(failure);
        if (!alive()) return;
        if (res && res.ok) {
            const total = Object.values(res.counts || {}).reduce((a, b) => a + b, 0);
            msg.textContent = `已导入 ${total} 条（备份生成于 ${res.createdAt || '-'}）`;
            toast('备份导入完成，正在刷新台账', 'success');
            q('#bk-import-pass').value = '';
            list.load();
        } else if (res && !res.canceled) {
            msg.textContent = '';
            toast((res && res.message) || '导入失败', 'danger');
        } else {
            msg.textContent = '';
        }
    }

    /* ---- 事件绑定（全部经 scope） ---- */
    const seg = segmented(q('#ledger-kind-tabs'), {
        options: KIND_FILTERS.map(f => ({ value: f.id, label: f.label })),
        value: filter,
        size: 'sm',
        onChange: v => { filter = v; paint(); }
    });

    const search = searchBox(q('#ledger-search-host'), {
        placeholder: '快捷搜索 名称/账号/地址（Ctrl+F）',
        width: 240,
        onInput: v => { keyword = v; paint(); }
    });
    scope.defer(() => search.destroy());

    scope.on(q('#ledger-expire-filter'), 'change', e => { expireFilter = e.target.value; paint(); });
    scope.on(q('#ledger-refresh'), 'click', async () => {
        clearAllRevealed();
        await list.load();
        if (alive()) loadRevealLog();
    });
    scope.on(q('#ld-log-refresh'), 'click', () => { loadRevealLog(); });
    scope.on(q('#ledger-quick-add'), 'click', () => openQuickAdd('account'));

    scope.delegate(q('#ld-unlock'), 'click', '[data-ul]', async (e, btn) => {
        if (btn.dataset.ul === 'lock') await lockLedger();
        else if (btn.dataset.ul === 'unlock') requestUnlock();
    });

    scope.delegate(tbody, 'click', '[data-act]', async (e, btn) => {
        const tr = btn.closest('tr');
        const key = tr && tr.dataset.key;
        const row = (list.data || []).find(r => rowKey(r) === key);
        if (!row) return;
        if (btn.dataset.act === 'copy') {
            const hit = revealed.get(key);
            if (hit) copyText(hit.plain);
            return;
        }
        if (btn.dataset.act === 'reveal') {
            if (revealed.has(key)) { hideRow(row); return; }
            await revealRow(row);
        }
    });

    // 快捷搜索：Ctrl+F 或 / 聚焦搜索框（输入态除外）
    scope.on(document, 'keydown', e => {
        if (scope.isDisposed()) return;
        const tagName = (document.activeElement || {}).tagName;
        const typing = tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
        const hit = (e.ctrlKey && e.key === 'f') || (e.key === '/' && !typing);
        if (!hit) return;
        e.preventDefault();
        search.input.focus();
        if (search.input.select) search.input.select();
    });

    scope.on(q('#btn-bk-export'), 'click', doExport);
    scope.on(q('#btn-bk-import'), 'click', doImport);
    scope.on(q('#btn-sk-refresh'), 'click', () => { refreshSecrets(); });
    scope.on(q('#sk-autosync'), 'change', async e => {
        const checked = e.target.checked;
        if (!guardAdmin('切换自动同步')) { e.target.checked = !checked; return; }
        const res = await api.system.saveConfig({ secretsAutoSync: checked }).catch(failure);
        if (!alive()) return;
        if (res && res.ok) toast(checked ? '已开启凭据自动同步' : '已关闭自动同步', 'success');
        else { e.target.checked = !checked; toast('保存失败', 'danger'); }
    });
    scope.on(q('#btn-sk-template'), 'click', async () => {
        if (!guardAdmin('生成外置密钥模板')) return;
        const msg = q('#sk-msg');
        msg.textContent = '生成中...';
        const res = await api.system.secrets.template().catch(failure);
        if (!alive()) return;
        if (res && res.ok) {
            msg.textContent = res.created ? `已创建：${res.file}` : (res.message || '文件已存在');
            toast(res.created ? '模板已生成，编辑该文件注入密钥' : '文件已存在，未覆盖', res.created ? 'success' : 'info');
            refreshSecrets();
        } else {
            msg.textContent = '';
            toast((res && res.message) || '生成失败', 'danger');
        }
    });
    scope.on(q('#btn-sk-encrypt'), 'click', async () => {
        if (!guardAdmin('加密外置密钥')) return;
        const plain = q('#sk-plain').value;
        if (!plain) { toast('请输入要加密的内容', 'warn'); return; }
        const res = await api.system.secrets.encrypt(plain).catch(failure);
        if (!alive()) return;
        if (res && res.ok) {
            q('#sk-cipher').value = res.cipher;
            q('#sk-plain').value = '';
            toast('已生成密文，粘贴到外置文件对应键即可', 'success');
        } else {
            toast((res && res.message) || '加密失败', 'danger');
        }
    });

    scope.defer(() => { if (activeDrawer) activeDrawer.destroy(); });
    scope.defer(clearAllRevealed);

    /* ---- 启动 ---- */
    scope.setInterval(paintUnlock, UNLOCK_POLL_MS);
    refreshUnlockStatus();
    loadRevealLog();
    refreshSecrets();
    paintUnlock();
    list.load();   // 触发加载但不阻塞 mount；数据回来由 resource 订阅重绘
    return scope.dispose;
}
