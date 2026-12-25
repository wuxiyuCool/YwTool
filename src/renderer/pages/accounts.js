/**
 * 多系统账号页
 * 数据流：accounts:list（密码永不明文下发）
 *   accounts:reveal（查看明文，必留痕） / accounts:loginTest（模拟登录）
 *   accounts:reset（一键重置密码，由绑定 Python 脚本执行） / accounts:policy:save
 *
 * UI 内核迁移：模块级 accounts/policy/editingId 收进 mount 作用域；
 * 手写 modal 换抽屉，3 处 window.confirm 换内核确认框，状态三重编码；
 * 明文显示状态用局部 Set 管理，搜索走内核 searchBox，事件与卸载走 scope。
 * 安全约束不变：列表接口永不下发明文；查看明文走 reveal 专门通道并审计。
 */
import { api, demoMode } from '../api.js';
import { esc, toast, demoBanner, emptyRow, loadingRow, applyReadonly, guardWrite } from '../ui.js';
import { createScope, resource, searchBox, drawer, confirm as ask, status, tag } from '../kit/index.js';

const statusBadge = s =>
    s === 'ok' ? status('ok', '凭据有效')
        : s === 'expired' ? status('warn', '密码待更新')
            : status('danger', '异常');

function rowHtml(a, revealed) {
    return `
    <tr data-id="${esc(a.id)}">
        <td><strong>${esc(a.name)}</strong></td>
        <td class="mono muted">${esc(a.url)}</td>
        <td class="mono">${esc(a.user)}</td>
        <td><span class="mono pwd-cell">${revealed ? esc(a._plain || '') : esc(a.passwordMasked || '●●●●●●●●')}</span>
            <button class="btn-link" data-act="reveal" data-write>${revealed ? '隐藏' : '显示'}</button></td>
        <td>${tag(a.scriptName || '未绑定', a.scriptName ? 'info' : 'neutral')}</td>
        <td>${statusBadge(a.status)}</td>
        <td class="muted">${esc(a.lastSyncAt || '-')}</td>
        <td class="dc-actions">
            <button class="btn-link" data-act="reset" data-write>一键重置密码</button>
            <button class="btn-link" data-act="login" data-write>登录测试</button>
            <button class="btn-link" data-act="edit" data-write>编辑</button>
            <button class="btn-link danger" data-act="delete" data-write>删除</button>
        </td>
    </tr>`;
}

export function render() {
    return `${demoBanner(demoMode)}
    <div class="page">
        <div class="kt-notice kt-notice-info">
            <span>账号密码使用 AES-256-GCM 加密存储于本地库，界面与 IPC 均不下发明文；查看明文、重置密码、模拟登录等操作全部写入审计日志。</span>
        </div>

        <section class="kt-card">
            <div class="kt-toolbar">
                <div class="kt-toolbar-left" id="acc-search-host"></div>
                <div class="kt-toolbar-right">
                    <button type="button" class="btn btn-ghost btn-sm" id="btn-refresh-acc">刷新</button>
                    <button type="button" class="btn btn-primary" id="btn-add-acc" data-write>+ 接入新系统</button>
                </div>
            </div>
            <div class="table-wrap"><table class="table">
                <thead><tr><th>业务系统</th><th>地址</th><th>账号</th><th>密码</th><th>绑定脚本</th><th>凭据状态</th><th>最近同步</th><th>操作</th></tr></thead>
                <tbody id="acc-tbody">${loadingRow(8)}</tbody>
            </table></div>
        </section>

        <section class="kt-card">
            <header class="kt-card-head">
                <div>
                    <h3 class="kt-card-title">重置密码策略</h3>
                    <p class="kt-card-desc">「一键重置密码」时按此策略生成新密码，并通过绑定脚本登录目标系统使其生效</p>
                </div>
            </header>
            <div class="kt-card-body">
                <div class="form-row">
                    <div class="form-item"><label for="p-length">密码长度</label>
                        <select class="select" id="p-length">
                            <option value="12">12 位</option><option value="16">16 位（推荐）</option><option value="20">20 位</option>
                        </select></div>
                    <div class="form-item"><label for="p-charset">字符集</label>
                        <select class="select" id="p-charset">
                            <option value="full">大小写 + 数字 + 特殊字符</option><option value="alnum">大小写 + 数字</option>
                        </select></div>
                    <div class="form-item"><label for="p-after">重置后动作</label>
                        <select class="select" id="p-after">
                            <option value="verify">回写加密库 + 登录验证</option><option value="store">仅回写加密库</option>
                        </select></div>
                </div>
                <div class="kt-toolbar"><div class="kt-toolbar-left"></div>
                    <div class="kt-toolbar-right">
                        <button type="button" class="btn btn-primary" id="btn-save-policy" data-write>保存策略</button>
                    </div></div>
            </div>
        </section>
    </div>`;
}

export async function mount(root) {
    const scope = createScope();
    const q = sel => root.querySelector(sel);
    const alive = () => !scope.isDisposed();
    const failure = err => ({ ok: false, message: err && err.message });

    const list = resource(() => api.accounts.list());
    scope.defer(() => list.dispose());

    const revealed = new Set();   // 明文显示状态：局部，切页即销毁
    let editingId = null;
    let activeDrawer = null;
    let keyword = '';

    const tbody = q('#acc-tbody');
    const paint = () => {
        const all = list.data || [];
        const rows = all.filter(a => {
            const text = `${a.name || ''} ${a.url || ''} ${a.user || ''}`.toLowerCase();
            return text.includes(keyword);
        });
        tbody.innerHTML = list.loading ? loadingRow(8)
            : list.error ? emptyRow(8, '账号加载失败：' + list.error)
                : rows.length ? rows.map(a => rowHtml(a, revealed.has(a.id))).join('')
                    : emptyRow(8, all.length ? '没有匹配的账号' : '暂无接入的系统');
        applyReadonly(tbody);
    };
    scope.defer(list.subscribe(paint));

    const search = searchBox(q('#acc-search-host'), {
        placeholder: '搜索系统名称 / 账号…',
        onInput: value => { keyword = value.toLowerCase(); paint(); }
    });
    scope.defer(() => search.destroy());

    /* ---- 编辑抽屉 ---- */
    function openEditor(acc) {
        if (!guardWrite('编辑账号', 'accounts')) return;
        if (activeDrawer) activeDrawer.destroy();
        editingId = acc ? acc.id : null;
        const d = activeDrawer = drawer({
            title: acc ? `编辑 · ${acc.name}` : '接入新系统',
            width: 620,
            subtitle: '密码留空表示不修改；保存后加密存储。',
            onClose: () => { if (activeDrawer === d) activeDrawer = null; editingId = null; }
        });
        d.body.innerHTML = `
            <div class="form-row">
                <div class="form-item"><label for="a-name">系统名称</label><input class="input" id="a-name" placeholder="堡垒机系统"></div>
                <div class="form-item"><label for="a-url">系统地址</label><input class="input mono" id="a-url" placeholder="https://bastion.corp.local"></div>
            </div>
            <div class="form-row">
                <div class="form-item"><label for="a-user">登录账号</label><input class="input mono" id="a-user" placeholder="svc_ops"></div>
                <div class="form-item"><label for="a-password">登录密码</label><input class="input" id="a-password" type="password" placeholder="留空表示不修改"></div>
                <div class="form-item"><label for="a-expires">有效期（可选）</label><input class="input" id="a-expires" type="date"><div class="form-hint">用于台账到期提醒</div></div>
            </div>
            <div class="form-item"><label for="a-script">绑定 Python 脚本</label>
                <select class="select" id="a-script"></select>
                <div class="form-hint">脚本通过环境变量 SYS_URL / SYS_USER / NEW_PASSWORD 获取上下文，实现模拟登录与密码重置</div></div>`;
        const f = sel => d.body.querySelector(sel);
        f('#a-name').value = acc ? acc.name : '';
        f('#a-url').value = acc ? acc.url : '';
        f('#a-user').value = acc ? acc.user : '';
        f('#a-password').value = '';
        f('#a-expires').value = acc ? (acc.expiresAt || '') : '';

        d.setFooter([
            { label: '取消', onClick: d.requestClose },
            { label: '保存', key: 'save', primary: true, busyText: '保存中…', onClick: async () => {
                const payload = {
                    id: editingId || undefined,
                    name: f('#a-name').value.trim(),
                    url: f('#a-url').value.trim(),
                    user: f('#a-user').value.trim(),
                    scriptName: f('#a-script').value,
                    password: f('#a-password').value,
                    expiresAt: f('#a-expires').value || '',
                    status: 'ok'
                };
                if (!payload.name || !payload.url || !payload.user) { toast('系统名称、地址、账号均为必填', 'warn'); return; }
                d.body.inert = true;
                const res = await api.accounts.save(payload).catch(failure);
                d.body.inert = false;
                if (!alive()) return;
                if (!res || !res.ok) { toast((res && res.message) || '保存失败', 'danger'); return; }
                toast('已保存（密码已加密存储）', 'success');
                d.setDirty(false); d.close();
                list.load();
            }}
        ]);

        // 脚本下拉异步填充，回来先判抽屉仍开、页面仍在
        api.scripts.list().then(scripts => {
            if (!d.isOpen || !alive()) return;
            const python = (scripts || []).filter(s => s.type === 'python');
            f('#a-script').innerHTML = python.length
                ? python.map(s => `<option value="${esc(s.name)}" ${acc && acc.scriptName === s.name ? 'selected' : ''}>${esc(s.name)}</option>`).join('')
                : '<option value="">（暂无 Python 脚本，请先在脚本管理中托管）</option>';
        }).catch(() => {
            if (d.isOpen && alive()) f('#a-script').innerHTML = '<option value="">（脚本列表读取失败）</option>';
        });

        applyReadonly(d.body);
        d.open();
    }

    /* ---- 行操作 ---- */
    scope.delegate(tbody, 'click', '[data-act]', async (e, btn) => {
        const tr = btn.closest('tr');
        const id = tr.dataset.id;
        const acc = (list.data || []).find(a => a.id === id);
        if (!acc) return;
        const act = btn.dataset.act;

        if (act === 'reveal') {
            const cell = tr.querySelector('.pwd-cell');
            if (revealed.has(id)) {
                revealed.delete(id);
                cell.textContent = acc.passwordMasked || '●●●●●●●●';
                btn.textContent = '显示';
                return;
            }
            if (!await ask({
                title: '查看明文密码',
                message: `查看「${acc.name}」的明文密码？该操作将记入审计日志。`,
                confirmText: '查看'
            })) return;
            const res = await api.accounts.reveal(id).catch(failure);
            if (!alive()) return;
            if (!res || !res.ok) { toast((res && res.message) || '读取失败', 'danger'); return; }
            revealed.add(id);
            acc._plain = res.password || '（未设置）';   // 明文只存内存，不落 DOM 持久化
            cell.textContent = acc._plain;
            btn.textContent = '隐藏';
            toast('明文密码已显示，操作已留痕', 'warn');
            return;
        }

        if (act === 'edit') { openEditor(acc); return; }

        if (act === 'reset') {
            if (!guardWrite('重置密码', 'accounts')) return;
            if (!await ask({
                title: '一键重置密码',
                message: `将对「${acc.name}」执行模拟登录并重置密码？`,
                detail: `由脚本 ${acc.scriptName || '未绑定'} 在本机执行，全程留痕`,
                danger: true, confirmText: '确认重置'
            })) return;
            const prev = btn.textContent;
            btn.textContent = '重置中...'; btn.disabled = true;
            const res = await api.accounts.reset(id).catch(failure);
            if (!alive()) return;
            btn.disabled = false; btn.textContent = prev;
            toast(res && res.ok ? `重置成功：${res.message}` : `重置失败：${(res && res.message) || '未知错误'}`,
                res && res.ok ? 'success' : 'danger');
            revealed.delete(id);   // 密码已变更，撤销明文显示
            list.load();
            return;
        }

        if (act === 'login') {
            if (!guardWrite('登录测试', 'accounts')) return;
            const prev = btn.textContent;
            btn.textContent = '登录中...'; btn.disabled = true;
            const res = await api.accounts.loginTest(id).catch(failure);
            if (!alive()) return;
            btn.disabled = false; btn.textContent = prev;
            toast(`模拟登录${res && res.ok ? '成功' : '失败'}：${(res && res.message) || ''}`,
                res && res.ok ? 'success' : 'danger');
            list.load();
            return;
        }

        if (act === 'delete') {
            if (!guardWrite('删除账号', 'accounts')) return;
            if (!await ask({
                title: '移除业务系统',
                message: `确认移除业务系统「${acc.name}」及其加密凭据？`,
                danger: true, confirmText: '删除'
            })) return;
            const res = await api.accounts.remove(id).catch(failure);
            if (!alive()) return;
            if (res && res.ok) { toast('已移除', 'success'); revealed.delete(id); list.load(); }
            else toast((res && res.message) || '移除失败', 'danger');
        }
    });

    /* ---- 策略 ---- */
    (async () => {
        try {
            const config = await api.system.getConfig();
            if (!alive() || !config) return;
            const policy = (config && config.resetPolicy) || { length: 16, charset: 'full', afterReset: 'verify' };
            q('#p-length').value = String(policy.length || 16);
            q('#p-charset').value = policy.charset || 'full';
            q('#p-after').value = policy.afterReset || 'verify';
        } catch (err) { /* 使用默认策略 */ }
    })();

    scope.on(q('#btn-save-policy'), 'click', async () => {
        if (!guardWrite('保存重置策略', 'accounts')) return;
        const res = await api.accounts.savePolicy({
            length: parseInt(q('#p-length').value, 10),
            charset: q('#p-charset').value,
            afterReset: q('#p-after').value
        }).catch(failure);
        if (!alive()) return;
        toast(res && res.ok ? '策略已保存' : '保存失败', res && res.ok ? 'success' : 'danger');
    });

    scope.on(q('#btn-add-acc'), 'click', () => openEditor(null));
    scope.on(q('#btn-refresh-acc'), 'click', () => list.load());
    scope.defer(() => { if (activeDrawer) activeDrawer.destroy(); });

    list.load();   // 触发加载但不阻塞 mount；数据回来由 resource 订阅重绘
    applyReadonly(root);
    return scope.dispose;
}
