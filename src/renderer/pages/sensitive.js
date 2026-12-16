import { api, demoMode } from '../api.js';
import { toast, demoBanner, guardWrite } from '../ui.js';
import { createScope, resource, stats, table, status, tag, esc, form, drawer, confirm } from '../kit/index.js';

const LEVELS = ['高危', '中危', '低危'];
const MODES = [{ value: 'blacklist', label: '黑名单 · 命中拦截' }, { value: 'whitelist', label: '白名单 · 跳过校验' }];
const FIELDS = [
    { name: 'pattern', label: '正则表达式', mono: true, span: 2, required: true, validate: value => {
        if (!value.trim()) return '请填写正则表达式';
        try { new RegExp(value.trim()); return true; } catch { return '正则表达式语法错误'; }
    } },
    { name: 'desc', label: '描述', span: 2 },
    { name: 'level', label: '危险级别', type: 'select', options: LEVELS.map(value => ({ value, label: value })) },
    { name: 'mode', label: '规则类型', type: 'select', options: MODES }
];
const canWrite = label => guardWrite(label, 'rules');

export function render() {
    return `${demoBanner(demoMode)}<div class="page">
        <header class="page-head"><div class="page-head-titles"><h2>敏感词规则</h2><p>规则保存后立即生效。黑名单用于拦截，白名单命中时跳过校验。</p></div>
            <div class="page-head-actions"><button type="button" class="btn btn-ghost" id="btn-refresh-rules">刷新</button><button type="button" class="btn btn-primary" id="btn-add-rule">+ 添加规则</button></div>
        </header>
        <div id="rule-stats"></div><div id="rule-grid"></div>
        <section class="kt-card"><header class="kt-card-head"><div><h3 class="kt-card-title">即时测试</h3><p class="kt-card-desc">仅校验输入，不执行命令；校验可能写入审计。</p></div></header>
            <div class="kt-card-body"><label for="test-cmd">待校验命令</label><textarea class="textarea mono" id="test-cmd" rows="2"></textarea>
                <div class="kt-toolbar"><button type="button" class="btn btn-ghost" id="btn-test-rule">测试命中情况</button></div><div id="test-result" role="status"></div>
            </div>
        </section>
    </div>`;
}

export function mount(root) {
    const scope = createScope();
    const live = () => !scope.isDisposed();
    const get = id => root.querySelector(`#${id}`);
    const rules = resource(() => api.rules.list());
    const audit = resource(() => api.audit.stats());
    const refresh = () => { if (live()) return Promise.all([rules.load(), audit.load()]); };
    const overview = stats(get('rule-stats'), [
        { key: 'enabled', label: '生效规则', sub: '黑名单 — · 白名单 —' },
        { key: 'blocked', label: '今日拦截', tone: 'danger', sub: '今日审计记录 — 条' }
    ]);
    let version = 0;
    const editor = drawer({ width: 540, onClose: () => { version++; editor.clear(); } });
    const mutate = async (operation, success) => {
        try {
            const result = await operation();
            if (!result?.ok) throw new Error(result?.message || '操作失败');
            if (live()) toast(success, 'success');
            return true;
        } catch (e) { if (live()) toast(e.message || '操作失败', 'danger'); return false; }
    };
    function open(rule) {
        if (!live() || editor.isOpen || !canWrite(rule ? '编辑规则' : '添加规则')) return;
        const current = ++version;
        editor.setTitle(rule ? '编辑规则' : '添加规则');
        const f = form(editor.body, { fields: FIELDS });
        f.setValues({ level: '高危', mode: 'blacklist', ...rule });
        editor.setFooter([
            { label: '取消', onClick: () => editor.requestClose() },
            { label: '保存', primary: true, busyText: '保存中…', onClick: async () => {
                if (!canWrite('保存规则')) return;
                const { ok, data } = f.validate();
                if (!ok) return;
                const payload = { ...data, id: rule?.id, pattern: data.pattern.trim(), desc: data.desc.trim(), enabled: rule ? !!rule.enabled : true };
                if (!await mutate(() => api.rules.save(payload), '规则已保存')) return;
                if (live() && version === current) editor.close();
                await refresh();
            } }
        ]);
        editor.open();
    }
    const grid = table(get('rule-grid'), {
        columns: [
            { key: 'pattern', label: '正则表达式', mono: true }, { key: 'desc', label: '描述' },
            { key: 'level', label: '级别', render: r => status(({ 高危: 'danger', 中危: 'warn' })[r.level] || 'neutral', r.level || '低危') },
            { key: 'mode', label: '类型', render: r => tag(MODES.find(m => m.value === r.mode)?.label || '未知') },
            { key: 'hits', label: '命中次数', mono: true, render: r => esc(r.hits || 0) },
            { key: 'enabled', label: '状态', render: r => status(r.enabled ? 'ok' : 'neutral', r.enabled ? '已启用' : '已停用') }
        ],
        actions: [
            { key: 'edit', label: '编辑', run: open },
            { key: 'toggle', label: '切换启用状态', run: async r => {
                if (canWrite('启停规则') && await mutate(() => api.rules.toggle(r.id, !r.enabled), r.enabled ? '规则已停用' : '规则已启用')) await refresh();
            } },
            { key: 'delete', label: '删除', danger: true, run: async r => {
                if (!canWrite('删除规则') || !await confirm({ message: `确认删除规则「${r.desc || r.pattern}」？`, danger: true, confirmText: '删除' }) || !live() || !canWrite('删除规则')) return;
                if (await mutate(() => api.rules.remove(r.id), '规则已删除')) await refresh();
            } }
        ], onRetry: refresh, empty: '暂无规则'
    });
    scope.defer(rules.subscribe(({ data, loading, error }) => {
        grid.update({ rows: data || [], loading, error });
        if (loading || error) return;
        const enabled = (data || []).filter(r => r.enabled);
        overview.set('enabled', enabled.length, `黑名单 ${enabled.filter(r => r.mode === 'blacklist').length} · 白名单 ${enabled.filter(r => r.mode === 'whitelist').length}`);
    }));
    scope.defer(audit.subscribe(({ data }) => { if (data) overview.set('blocked', data.todayBlocked, `今日审计记录 ${data.todayTotal} 条`); }));
    scope.on(get('btn-add-rule'), 'click', () => open(null));
    scope.on(get('btn-refresh-rules'), 'click', refresh);
    const test = get('btn-test-rule'), command = get('test-cmd'), output = get('test-result');
    scope.on(test, 'click', async () => {
        const value = command.value;
        if (test.disabled || !value.trim()) { if (!test.disabled) command.focus(); return; }
        test.disabled = true;
        output.textContent = '正在校验…';
        try {
            const r = await api.rules.validate(value);
            if (!live()) return;
            output.textContent = r?.reason || r?.message || (r?.blocked ? '已拦截' : '未拦截');
            await refresh();
        } catch (e) { if (live()) output.textContent = e.message || '校验失败'; }
        finally { if (live()) test.disabled = false; }
    });
    scope.defer(() => { rules.dispose(); audit.dispose(); grid.destroy(); editor.destroy(); });
    refresh();
    return scope.dispose;
}
