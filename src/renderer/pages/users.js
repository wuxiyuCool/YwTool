import { api, demoMode } from '../api.js';
import { toast, demoBanner, guardAdmin } from '../ui.js';
import { createScope, resource, esc, tag, status, table, segmented, form, drawer, confirm } from '../kit/index.js';

const ADMIN = '系统管理员';
const DEFAULT_ROLE = '运维员';
const ROLES = [DEFAULT_ROLE, '审计员', ADMIN];
const LEVEL = { viewer: '只读', operator: '可操作', admin: '可管理' };

function matrixHtml(meta, matrix, group, locked) {
    return `<div class="table-wrap"><table class="table perm-table">
        <thead><tr><th scope="col">功能模块</th><th scope="col">权限等级</th></tr></thead>
        <tbody>${meta.domains.map(d => {
            const modules = meta.modules.filter(m => m.domain === d.id);
            if (!modules.length) return '';
            return `<tr class="perm-domain"><td colspan="2">${esc(d.label)} <span class="muted">${esc(d.desc)}</span></td></tr>${modules.map(m => {
                const values = locked && matrix[m.id] === 'admin' ? ['admin'] : ['', ...meta.levels.filter(l => m.caps.includes(l))];
                return `<tr data-module="${esc(m.id)}"><th scope="row"><div class="perm-mod-name">${esc(m.label)}</div><small class="muted">${esc(m.desc)}</small></th>
                    <td><div class="perm-options" role="group" aria-label="${esc(m.label)}的权限等级">${values.map(v => {
                        const selected = v === (matrix[m.id] || '');
                        const label = LEVEL[v] || '不可见';
                        return `<label class="perm-opt${selected ? ' active' : ''}"><input type="radio" name="${group}-${esc(m.id)}" value="${esc(v)}"${selected ? ' checked' : ''}${locked ? ' disabled' : ''}><span>${esc(label)}</span></label>`;
                    }).join('')}</div></td></tr>`;
            }).join('')}`;
        }).join('')}</tbody></table></div>`;
}

function readMatrixChange(event, matrix) {
    const input = event.target.closest('input[type="radio"]');
    const row = input?.closest('[data-module]');
    if (!matrix || !row || input.disabled || !input.checked) return false;
    matrix[row.dataset.module] = input.value || null;
    row.querySelectorAll('.perm-opt').forEach(label => label.classList.toggle('active', label.contains(input)));
    return true;
}

export function render() {
    return `${demoBanner(demoMode)}<div class="page">
        <header class="page-head"><div class="page-head-titles"><h2>用户与权限</h2><p>管理账号、角色默认权限与个人覆写。</p></div><div class="page-head-actions" data-user-head></div></header>
        <div data-user-grid></div>
        <section class="kt-card">
            <header class="kt-card-head"><div><h3 class="kt-card-title">角色默认权限</h3><p class="kt-card-desc">系统管理员固定拥有全部模块权限。</p></div></header>
            <div class="kt-card-body">
                <div class="kt-toolbar"><div class="kt-toolbar-left" data-role-selector></div><div class="kt-toolbar-right">
                    <label class="check-item"><input type="checkbox" data-enabled disabled>启用自定义权限</label>
                </div></div>
                <div data-role-matrix></div>
                <div class="kt-toolbar"><div class="kt-toolbar-left" data-role-summary aria-live="polite"></div><div class="kt-toolbar-right" data-role-actions></div></div>
                <details><summary>权限等级与生效规则</summary><p class="muted">不可见：隐藏对应界面，接口拒绝访问。只读：可查看。可操作：可执行日常运维动作。可管理：可执行模块允许的管理动作。</p><p class="muted">关闭自定义权限时按内置默认权限执行。保存权限后，受影响的会话需要重新登录。</p></details>
            </div>
        </section>
    </div>`;
}

export function mount(root) {
    const scope = createScope();
    const live = () => !scope.isDisposed();
    const system = api.system;
    const accounts = resource(() => system.users.list());
    const permissions = resource(() => Promise.all([system.modules(), system.perms.get()]));
    const by = sel => root.querySelector(`[data-${sel}]`);
    const matrixHost = by('role-matrix'), switchEl = by('enabled');
    const panel = drawer({ width: 720, onClose: () => panel.clear() });
    let activeRole = DEFAULT_ROLE, drafts = {}, roleTabs = null, roleBusy = false, userBusy = false, editing = 0;
    const report = (text, tone) => { if (live()) toast(text, tone); };
    const reload = () => { if (live()) return Promise.all([accounts.load(), permissions.load()]); };
    const requireOk = (result, message) => { if (!result?.ok) throw new Error(result?.message || message); };
    const summary = () => {
        const matrix = drafts[activeRole] || {};
        by('role-summary').textContent = `${activeRole}：已授权 ${Object.values(matrix).filter(Boolean).length} / ${permissions.data?.[0].modules.length || 0} 个模块`;
    };
    const paintRole = () => {
        matrixHost.innerHTML = matrixHtml(permissions.data[0], drafts[activeRole] || {}, 'role', activeRole === ADMIN);
        summary();
    };
    const configureRoles = () => {
        roleTabs?.el.remove(); roleTabs = null;
        by('role-summary').textContent = '';
        switchEl.disabled = true;
        const [meta, perms] = permissions.data || [];
        const ready = !permissions.loading && !permissions.error && !!meta?.roleDefaults && !!perms;
        by('role-actions').querySelectorAll('button').forEach(b => { b.disabled = !ready || roleBusy; });
        if (!ready) {
            matrixHost.innerHTML = permissions.loading ? '<p class="kt-state">正在读取权限配置…</p>'
                : '<div class="kt-state kt-state-error">无法读取权限配置。<button type="button" class="btn btn-ghost" data-retry>重试</button></div>';
            return;
        }
        drafts = Object.fromEntries(Object.entries(meta.roleDefaults).map(([role, values]) => [role, { ...(role === ADMIN ? values : perms.roles?.[role] || values) }]));
        if (!drafts[activeRole]) activeRole = Object.keys(drafts)[0];
        switchEl.disabled = false;
        switchEl.checked = perms.modulePermEnabled !== false;
        roleTabs = segmented(by('role-selector'), { options: Object.keys(drafts).map(value => ({ value, label: value })), value: activeRole, onChange: v => { activeRole = v; paintRole(); } });
        paintRole();
    };
    const writeRoles = async (label, run) => {
        if (roleBusy || switchEl.disabled || !live() || !guardAdmin(label)) return;
        roleBusy = true;
        const buttons = [...by('role-actions').querySelectorAll('button')];
        buttons.forEach(b => { b.disabled = true; });
        try { await run(); } catch (e) { report(e.message || '权限操作失败', 'danger'); }
        finally {
            roleBusy = false;
            if (live() && !switchEl.disabled) buttons.forEach(b => { b.disabled = false; });
        }
    };
    const roleAction = (text, prompt, payload) => writeRoles(text, async () => {
        if (!(await confirm({ message: prompt, danger: true, confirmText: text })) || !live()) return;
        requireOk(await system.perms.reset(payload), `${text}失败`);
        report(`已${text}`, 'success');
        await reload();
    });
    const head = by('user-head');
    head.innerHTML = '<button type="button" class="btn btn-primary">+ 添加用户</button>';
    const roleActions = by('role-actions');
    roleActions.innerHTML = '<button type="button" class="btn btn-ghost" data-user-reset>清空用户覆写</button><button type="button" class="btn btn-ghost" data-reset>恢复默认</button><button type="button" class="btn btn-ghost" data-save>保存角色权限</button>';
    scope.on(head.querySelector('button'), 'click', () => showUser(null));
    scope.on(roleActions.querySelector('[data-user-reset]'), 'click', () => roleAction('清空用户覆写', '清空所有账号的独立模块权限，统一回归角色权限？', { scope: 'users' }));
    scope.on(roleActions.querySelector('[data-reset]'), 'click', () => roleAction('恢复默认', '将运维员和审计员的模块权限恢复为系统默认值？', {}));
    scope.on(roleActions.querySelector('[data-save]'), 'click', () => writeRoles('保存模块权限', async () => {
        const enabled = switchEl.checked;
        const staged = Object.entries(drafts).filter(([role]) => role !== ADMIN).map(([role, values]) => [role, { ...values }]);
        for (const [role, matrix] of staged) {
            if (!live()) return;
            requireOk(await system.perms.save({ role, matrix, modulePermEnabled: enabled }), `「${role}」权限保存失败`);
        }
        if (!live()) return;
        requireOk(await system.perms.save({ modulePermEnabled: enabled }), '权限总开关保存失败');
        report('模块权限已保存，受影响的会话需重新登录', 'success');
        if (live()) await permissions.load();
    }));
    scope.on(switchEl, 'change', e => { if (!guardAdmin('切换权限总开关')) e.target.checked = !e.target.checked; });
    scope.on(matrixHost, 'change', e => { if (activeRole !== ADMIN && readMatrixChange(e, drafts[activeRole])) summary(); });
    scope.on(matrixHost, 'click', e => { if (e.target.closest('[data-retry]')) permissions.load(); });

    function showUser(user) {
        if (!guardAdmin(user ? '配置用户权限' : '添加用户') || panel.isOpen) return;
        if (permissions.loading || permissions.error || !permissions.data?.[0]?.roleDefaults || !permissions.data?.[1]) {
            report('角色权限尚未加载，请在角色权限区重试。', 'warn'); return;
        }
        const [meta, perms] = permissions.data;
        const version = ++editing;
        let personal = user?.modulePermOverride ? { ...user.modules } : null;
        panel.setTitle(user ? `编辑用户 · ${user.username}` : '添加用户');
        const f = form(panel.body, { fields: [
            { name: 'username', label: '用户名', required: true, disabled: !!user, validate: v => v.trim() ? true : '请填写用户名' },
            { name: 'role', label: '角色', type: 'select', options: ROLES.map(value => ({ value, label: value })) },
            { name: 'password', label: user ? '新密码' : '初始密码', type: 'password', span: 2, hint: user ? '留空不修改。' : '留空使用系统默认初始口令；首次登录需要修改。' },
            { name: 'override', label: '为该账号单独配置模块权限', type: 'switch', span: 2, hint: '关闭时继承角色权限。' }
        ], onChange: (_, name) => { if (name === 'role' || name === 'override') { personal = null; paintPersonal(); } } });
        const personalHost = document.createElement('div'); panel.body.appendChild(personalHost);
        const paintPersonal = () => {
            const role = f.get('role');
            const admin = role === ADMIN;
            if (admin) f.set('override', false);
            f.disable('override', admin);
            personalHost.innerHTML = '';
            if (!f.get('override')) return;
            personal ||= { ...(perms.roles?.[role] || meta.roleDefaults[role] || {}) };
            personalHost.innerHTML = matrixHtml(meta, personal, 'user', false);
        };
        personalHost.addEventListener('change', e => readMatrixChange(e, personal));
        f.setValues({ username: user?.username || '', role: user?.role || DEFAULT_ROLE, override: !!personal });
        paintPersonal();
        panel.setFooter([
            { label: '取消', onClick: () => panel.requestClose() },
            { label: '保存用户', primary: true, busyText: '保存中…', onClick: async () => {
                if (!guardAdmin('保存用户') || userBusy) return;
                const { ok, data } = f.validate();
                if (!ok) return;
                userBusy = true;
                try {
                    const { role, password, override } = data;
                    const payload = { id: user?.id, username: data.username.trim(), role, enabled: user?.enabled !== false, modulePerms: override ? personal : null };
                    if (password) payload.password = password;
                    requireOk(await system.users.save(payload), '保存用户失败');
                    report(user ? '用户已更新' : '用户已添加', 'success');
                    if (live() && version === editing) panel.close();
                    await reload();
                } catch (e) { report(e.message || '保存用户失败', 'danger'); }
                finally { userBusy = false; }
            } }
        ]);
        panel.open();
    }

    const userTable = table(by('user-grid'), {
        columns: [
            { key: 'username', label: '用户名' }, { key: 'role', label: '角色', render: u => tag(u.role) },
            { key: 'enabled', label: '状态', render: u => status(u.enabled ? 'ok' : 'neutral', u.enabled ? '正常' : '已停用') },
            { key: 'modules', label: '模块权限', render: u => `${tag(u.modulePermOverride ? '单独配置' : '继承角色')} ${u.visibleModules?.length || 0} 个模块` },
            { key: 'lastLoginAt', label: '最近登录', mono: true }
        ],
        actions: [
            { key: 'edit', label: '配置', run: showUser },
            { key: 'toggle', label: '启用 / 停用', run: async u => {
                if (!guardAdmin('启停用户')) return;
                try {
                    requireOk(await system.users.save({ id: u.id, username: u.username, role: u.role, enabled: !u.enabled }), '启停用户失败');
                    report(u.enabled ? '用户已停用' : '用户已启用', 'success');
                    if (live()) await accounts.load();
                } catch (e) { report(e.message, 'danger'); }
            } },
            { key: 'delete', label: '删除', danger: true, run: async u => {
                if (!guardAdmin('删除用户') || !(await confirm({ message: `确认删除用户「${u.username}」？`, danger: true, confirmText: '删除' })) || !live()) return;
                try { requireOk(await system.users.remove(u.id), '删除用户失败'); report('用户已删除', 'success'); await reload(); }
                catch (e) { report(e.message, 'danger'); }
            } }
        ], onRetry: () => accounts.load(), empty: '暂无用户'
    });
    scope.defer(accounts.subscribe(() => userTable.update({ rows: accounts.data || [], loading: accounts.loading, error: accounts.error })));
    scope.defer(permissions.subscribe(configureRoles));
    scope.defer(() => { accounts.dispose(); permissions.dispose(); panel.destroy(); userTable.destroy(); });
    reload();
    return scope.dispose;
}
