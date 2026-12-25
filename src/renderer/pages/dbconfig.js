import { api, demoMode } from '../api.js';
import { toast, demoBanner, guardWrite, guardAdmin } from '../ui.js';
import { createScope, resource, esc, status, tag, shortTime, toolbar, searchBox, segmented, form, drawer, notice, confirm } from '../kit/index.js';

const TYPES = {
    mysql: { label: 'MySQL', port: 3306, driver: 'mysql2' },
    oracle: { label: 'Oracle', port: 1521, driver: 'oracledb' },
    postgres: { label: 'PostgreSQL', port: 5432, driver: 'pg' }
};
const FILTERS = [
    ['all', '全部'], ['enabled', '已启用'], ['disabled', '已停用'], ['unready', '待配置']
].map(([value, label]) => ({ value, label }));
const FIELDS = [
    { name: 'type', label: '数据库类型', type: 'select', options: Object.entries(TYPES).map(([value, t]) => ({ value, label: value === 'postgres' ? `${t.label}（预留）` : t.label })) },
    { name: 'name', label: '数据源名称', required: true, validate: value => value.trim() ? true : '请填写数据源名称' },
    { name: 'host', label: '主机地址', mono: true },
    { name: 'port', label: '端口', type: 'number', default: 3306, min: 1, max: 65535 },
    { name: 'database', label: '库名 / 服务名', mono: true },
    { name: 'user', label: '用户名', mono: true },
    { name: 'privilege', label: '连接权限', type: 'select',
      options: [{ value: '', label: '普通连接（默认）' }, { value: 'SYSDBA', label: 'SYSDBA（SYS 账户需选此项）' }, { value: 'SYSOPER', label: 'SYSOPER' }],
      hint: '仅 Oracle 有效。使用 SYS 账户时必须选 SYSDBA。' },
    { name: 'password', label: '连接口令', type: 'password', span: 2, hint: '口令加密存储；编辑时留空表示不修改。' },
    { name: 'tags', label: '标签（逗号分隔）' },
    { name: 'enabled', label: '启用', type: 'switch', default: true, hint: '停用后不在 SQL 工作台展示。' },
    { name: 'note', label: '备注', span: 2 }
];

function sourceStatus(s) {
    if (!s.enabled) return status('neutral', '已停用');
    if (s.status === 'pending') return status('neutral', '驱动预留');
    if (!s.host || !s.user) return status('warn', '待配置');
    if (s.lastTestOk === false || s.status === 'error') return status('danger', '连接异常');
    if (s.lastTestOk === true || s.status === 'connected') return status('ok', '连接正常');
    return status('info', '已配置');
}

function sourceCard(s, drivers) {
    const meta = TYPES[s.type] || {};
    const address = s.host ? `${s.host}:${s.port}${s.database ? '/' + s.database : ''}` : '未填写连接地址';
    const actions = [['use', '去执行 SQL'], ['test', '测试连接'], ['edit', '配置'], ['toggle', s.enabled ? '停用' : '启用'], ['delete', '删除']];
    return `<article class="dbc-card" data-id="${esc(s.id)}">
        <div class="dbc-head"><div class="dbc-title"><strong>${esc(s.name)}</strong>${tag(meta.label || s.type)}</div>${sourceStatus(s)}</div>
        <div class="dbc-host mono">${esc(address)}</div>
        <div class="dbc-meta"><span>用户 <strong class="mono">${esc(s.user || '—')}</strong></span><span>${s.hasPassword ? '口令已加密' : '未设置口令'}</span></div>
        <div class="dbc-tags">${(s.tags || []).map(t => tag(t)).join(' ')}${s.note ? `<span class="muted">${esc(s.note)}</span>` : ''}</div>
        <div class="dbc-test muted">${s.lastTestAt ? `最近测试 ${esc(shortTime(s.lastTestAt))} · ${s.lastTestOk ? '通过' : '失败'}` : '尚未测试连接'}</div>
        ${drivers && !drivers[s.type] ? `<div class="dbc-warn">缺少 ${esc(meta.driver || s.type)} 驱动，连接测试与 SQL 执行不可用</div>` : ''}
        <div class="dbc-actions">${actions.map(([id, label]) => `<button type="button" class="${id === 'use' ? 'btn btn-ghost btn-sm' : `btn-link${id === 'delete' ? ' danger' : ''}`}" data-act="${id}">${label}</button>`).join('')}</div>
    </article>`;
}

export function render() {
    return `${demoBanner(demoMode)}<div class="page">
        <header class="page-head"><div class="page-head-titles"><h2>数据源</h2><p>管理数据库连接配置；导出不含口令。</p></div><div class="page-head-actions" data-head></div></header>
        <section class="kt-card"><header class="kt-card-head"><h3 class="kt-card-title">驱动状态</h3></header><div class="kt-card-body driver-grid" data-drivers aria-live="polite"></div></section>
        <div class="kt-toolbar"><div class="kt-toolbar-left" data-filter></div><div class="kt-toolbar-right" data-search></div></div>
        <section class="db-source-grid" data-grid aria-label="数据源列表" aria-live="polite"></section>
    </div>`;
}

export function mount(root) {
    const scope = createScope();
    const live = () => !scope.isDisposed();
    const backend = api.dbConfig;
    const sources = resource(() => backend.list());
    const drivers = resource(() => backend.drivers());
    const grid = root.querySelector('[data-grid]');
    const driverGrid = root.querySelector('[data-drivers]');
    const pending = new Set();
    let filter = 'all', query = '', editorVersion = 0, importVersion = 0;
    const editor = drawer({ width: 620, onClose: () => { editorVersion++; editor.clear(); } });
    const importer = drawer({ title: '导入数据源配置', width: 560, onClose: () => { importVersion++; importer.clear(); } });
    const report = (msg, type) => { if (live()) toast(msg, type); };
    const fail = e => report(e?.message || '操作失败，请重试', 'danger');
    const reload = () => { if (live()) return sources.load(); };
    const transact = async (key, btn, run) => {
        if (pending.has(key) || !live()) return;
        pending.add(key);
        btn.disabled = true;
        try { await run(); } catch (e) { fail(e); }
        finally { pending.delete(key); btn.disabled = false; }
    };
    const paint = () => {
        if (sources.loading) { grid.textContent = '正在加载数据源…'; return; }
        if (sources.error) {
            grid.innerHTML = `<div class="kt-state kt-state-error"><p>数据源加载失败：${esc(sources.error)}</p><button type="button" class="btn btn-ghost" data-retry>重试</button></div>`;
            return;
        }
        const items = sources.data || [];
        const visible = items.filter(s => (filter === 'all' || (filter === 'enabled' && s.enabled)
            || (filter === 'disabled' && !s.enabled) || (filter === 'unready' && (!s.host || !s.user)))
            && `${s.name} ${s.host} ${s.user} ${(s.tags || []).join(' ')}`.toLowerCase().includes(query));
        grid.innerHTML = visible.length ? visible.map(s => sourceCard(s, drivers.data?.drivers)).join('')
            : `<div class="kt-state">${items.length ? '没有符合筛选条件的数据源' : '暂无数据源，可从页头新增或导入。'}</div>`;
    };
    const paintDrivers = () => {
        if (drivers.loading) { driverGrid.textContent = '正在检查驱动…'; return; }
        if (drivers.error || !drivers.data) { driverGrid.textContent = '未能读取驱动状态，不影响查看数据源。'; return; }
        const data = drivers.data;
        const types = data.types?.length ? data.types : Object.entries(TYPES).map(([id, type]) => ({ id, ...type }));
        driverGrid.innerHTML = types.map(t => {
            const ok = !!data.drivers?.[t.id];
            return `<div class="driver-card"><div class="driver-head"><strong>${esc(t.label)}</strong>${status(ok ? 'ok' : 'warn', ok ? '就绪' : '未安装')}</div><div class="driver-detail muted">${esc(t.driver || '—')} · ${esc(ok ? '连接测试与 SQL 执行可用' : data.hints?.[t.id] || '连接测试与 SQL 执行不可用')}</div></div>`;
        }).join('');
        paint();
    };

    const openEditor = async src => {
        if (!guardAdmin(src ? '配置数据源' : '新增数据源') || editor.isOpen) return;
        const version = ++editorVersion;
        const current = () => live() && editorVersion === version;
        const incomplete = src && src.tags === undefined;
        let ready = !incomplete;
        editor.setTitle(src ? `配置 · ${src.name}` : '新增数据源');
        const syncPrivilege = v => f.show('privilege', v.type === 'oracle');
        const f = form(editor.body, { fields: FIELDS, onChange: (v, name) => {
            if (name === 'type') { f.set('port', TYPES[v.type]?.port || 3306); syncPrivilege(v); }
        } });
        const msg = notice(editor.body);
        msg.el.hidden = true;
        const message = (text, tone = 'danger') => { msg.setTone(tone); msg.setText(text); msg.el.hidden = false; };
        const fill = s => { f.setValues({ type: 'mysql', port: 3306, ...s, tags: (s?.tags || []).join(', '), enabled: s?.enabled !== false, password: '' }, { reset: true }); syncPrivilege(f.values()); };
        const lock = disabled => FIELDS.forEach(({ name }) => f.disable(name, disabled || (name === 'type' && !!src)));
        fill(src);
        lock(!ready);
        const save = async (test, btn) => {
            if (!ready || !current() || !guardAdmin(test ? '保存并测试数据源' : '保存数据源')) return;
            if (test && !src) { message('请先保存数据源，再进行连接测试。', 'warn'); return; }
            const { ok, data } = f.validate();
            if (!ok) return;
            const payload = { ...data, id: src?.id, port: data.port === null ? undefined : Math.trunc(data.port) };
            for (const key of ['name', 'host', 'database', 'user', 'note']) payload[key] = data[key].trim();
            await transact('editor', btn, async () => {
                const res = await backend.save(payload);
                if (!current()) return;
                if (!res?.ok) { message(res?.message || '保存失败'); return; }
                editor.setDirty(false);
                if (!test) { report('数据源已保存', 'success'); editor.close(); await reload(); return; }
                try {
                    const result = await backend.test(src.id);
                    if (current()) message(result?.message || (result?.ok ? '连接成功' : '连接失败'), result?.ok ? 'success' : 'danger');
                } catch (e) { if (current()) message(e.message || '连接失败'); }
                await reload();
            });
        };
        const footer = () => editor.setFooter([
            { label: src ? '保存并测试' : '测试连接', disabled: !ready, onClick: btn => save(true, btn) },
            { label: '取消', onClick: () => editor.requestClose() },
            { label: '保存', primary: true, disabled: !ready, onClick: btn => save(false, btn) }
        ]);
        footer();
        editor.open();
        if (incomplete) {
            message('正在加载完整配置…', 'info');
            try {
                const res = await backend.detail(src.id);
                if (!current()) return;
                if (!res?.ok || !res.source) throw new Error(res?.message || '无法读取完整配置');
                fill({ ...src, ...res.source });
                ready = true; lock(false); msg.el.hidden = true; footer();
            } catch (e) { if (current()) message(`${e.message}，请关闭后重试。`); }
        }
    };

    const openImport = () => {
        if (!guardAdmin('导入配置') || importer.isOpen) return;
        const version = ++importVersion;
        const current = () => live() && version === importVersion;
        importer.clear();
        notice(importer.body, { tone: 'warn', text: '导出文件不含口令；导入后可逐个补填。' });
        const f = form(importer.body, { columns: 1, fields: [
            { name: 'text', label: '配置 JSON', type: 'textarea', rows: 9, required: true, mono: true },
            { name: 'overwrite', label: '覆盖同名 / 同 ID 的已有数据源', type: 'switch' }
        ] });
        importer.setFooter([
            { label: '取消', onClick: () => importer.requestClose() },
            { label: '开始导入', primary: true, onClick: async btn => {
                if (!guardAdmin('导入配置') || !current()) return;
                const { ok, data } = f.validate();
                if (!ok) return;
                let parsed;
                try { parsed = JSON.parse(data.text); } catch { f.setError('text', 'JSON 解析失败，请检查格式'); return; }
                const items = Array.isArray(parsed) ? parsed : parsed?.sources;
                if (!Array.isArray(items) || !items.length) { f.setError('text', '未找到有效的 sources 数组'); return; }
                await transact('import', btn, async () => {
                    const res = await backend.importConfig(items, data.overwrite);
                    if (!current()) return;
                    if (!res?.ok) { f.setError('text', res?.message || '导入失败'); return; }
                    report(`导入完成：新增 ${res.created} / 更新 ${res.updated} / 跳过 ${res.skipped}`, 'success');
                    importer.close(); await reload();
                });
            } }
        ]);
        importer.open();
    };
    const exportConfig = btn => transact('export', btn, async () => {
        const res = await backend.exportConfig();
        if (!live()) return;
        if (!res?.ok) throw new Error(res?.message || '导出失败');
        const { schemaVersion, exportedAt, count, sources } = res;
        const url = URL.createObjectURL(new Blob([JSON.stringify({ schemaVersion, exportedAt, count, sources }, null, 2)], { type: 'application/json;charset=utf-8' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `dbconfig-${String(exportedAt || '').replace(/[: ]/g, '-')}.json`;
        try { a.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
        report(`已导出 ${count} 条数据源配置（不含口令）`, 'success');
    });

    const head = toolbar(root.querySelector('[data-head]'), { right: [
        { label: '导出配置', onClick: exportConfig }, { label: '导入配置', onClick: openImport },
        { label: '+ 新增数据源', primary: true, onClick: () => openEditor(null) }
    ] });
    const filters = segmented(root.querySelector('[data-filter]'), { options: FILTERS.map(f => ({ ...f })), value: filter, onChange: v => { filter = v; paint(); } });
    const search = searchBox(root.querySelector('[data-search]'), { placeholder: '搜索名称 / 主机 / 用户 / 标签', onInput: v => { query = v.toLowerCase(); paint(); } });
    scope.on(grid, 'click', e => {
        if (e.target.closest('[data-retry]')) { reload(); return; }
        const btn = e.target.closest('[data-act]');
        const id = btn?.closest('[data-id]')?.dataset.id;
        const src = sources.data?.find(s => String(s.id) === id);
        if (!src || !btn) return;
        const act = btn.dataset.act;
        if (act === 'edit') { openEditor(src).catch(fail); return; }
        if (act === 'use') {
            if (!guardWrite('进入 SQL 工作台')) return;
            if (!src.host || !src.user || !src.enabled) { report(src.enabled ? '请先配置连接信息' : '请先启用该数据源', 'warn'); return; }
            try { sessionStorage.setItem('sgops.activeSourceId', src.id); } catch { /* 手动选择数据源 */ }
            const nav = document.querySelector('[data-page="sql"]');
            if (nav) nav.click(); else report('请切换到「SQL 工作台」继续操作', 'info');
            return;
        }
        if (act === 'test' ? !guardWrite('连接测试') : !guardAdmin(act === 'delete' ? '删除数据源' : '启停数据源')) return;
        transact(id, btn, async () => {
            if (act === 'delete' && !(await confirm({ message: `确认删除「${src.name}」？此操作不可撤销。`, danger: true, confirmText: '删除' }))) return;
            if (!live()) return;
            const res = await (act === 'test' ? backend.test(src.id) : act === 'toggle' ? backend.toggle(src.id, !src.enabled) : backend.remove(src.id));
            const success = act === 'test' ? '连接成功' : act === 'delete' ? '已删除数据源' : src.enabled ? '数据源已停用' : '数据源已启用';
            report(res?.message || (res?.ok ? success : '操作失败'), res?.ok ? 'success' : 'danger');
            if (res?.ok || act === 'test') await reload();
        });
    });
    scope.defer(sources.subscribe(paint));
    scope.defer(drivers.subscribe(paintDrivers));
    scope.defer(() => {
        sources.dispose(); drivers.dispose(); editor.destroy(); importer.destroy();
        search.destroy(); head.el.remove(); filters.el.remove();
    });
    reload(); drivers.load();
    return scope.dispose;
}
