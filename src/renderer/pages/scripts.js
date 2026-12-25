/** 脚本库：列表常驻，编辑与执行按需创建独立抽屉。 */
import { api, demoMode } from '../api.js';
import { esc, toast, demoBanner, emptyRow, loadingRow, applyReadonly, guardAdmin } from '../ui.js';
import * as aiPanel from '../aiPanel.js';
import { createScope, resource, segmented, searchBox, drawer, confirm as ask } from '../kit/index.js';

const FILTERS = [['all', '全部'], ['shell', 'Shell'], ['python', 'Python'], ['compose', 'Compose']];
const types = Object.fromEntries(FILTERS.slice(1));

function rowHtml(s) {
    return `<tr data-id="${esc(s.id)}">
        <td><strong class="mono">${esc(s.name)}</strong></td><td>${esc(types[s.type] || s.type)}</td>
        <td>${esc(s.desc || '-')}</td><td class="mono muted">${esc(s.version || 'v1')}</td>
        <td class="muted">${esc(s.author || '-')}</td><td class="mono muted">${esc(s.updatedAt || '-')}</td>
        <td class="script-actions">
            <button class="btn-link" data-act="run" data-write>执行</button>
            <button class="btn-link" data-act="edit" data-write>编辑</button>
            <button class="btn-link danger" data-act="delete" data-write>删除</button>
        </td></tr>`;
}

export function render() {
    return `${demoBanner(demoMode)}
    <div class="page">
        <header class="page-head"><div class="page-head-titles"><h2>脚本库</h2><p>管理 Shell、Python 与 Compose 文件，查看版本与更新时间。</p></div>
            <div class="page-head-actions"><button type="button" class="btn btn-ghost" id="btn-refresh-scripts">刷新</button>
                <button type="button" class="btn btn-primary" id="btn-new-script" data-write>+ 新建脚本</button></div>
        </header>
        <div class="kt-toolbar"><div class="kt-toolbar-left" id="script-tabs"></div><div class="kt-toolbar-right" id="script-search-host"></div></div>
        <div class="muted" id="script-summary" role="status">正在读取脚本库…</div>
        <div class="table-wrap"><table class="table">
            <thead><tr><th>脚本名</th><th>类型</th><th>描述</th><th>版本</th><th>创建人</th><th>更新时间</th><th>操作</th></tr></thead>
            <tbody id="script-tbody">${loadingRow(7)}</tbody>
        </table></div>
        <p class="form-hint">Shell 通过 heredoc 交给远端 bash，Python 由 python3 执行并自动清理临时文件。执行前会校验敏感词。Compose 文件请在「容器运维」页执行。</p>
    </div>`;
}

export function mount(root) {
    const scope = createScope();
    const list = resource(() => api.scripts.list());
    const tbody = root.querySelector('#script-tbody');
    const summary = root.querySelector('#script-summary');
    let filter = 'all', keyword = '', intent = 0, active;
    const refresh = () => { if (!scope.isDisposed()) return list.load(); };
    const paint = () => {
        const all = list.data || [];
        const rows = all.filter(s => (filter === 'all' || s.type === filter) && String(s.name || '').toLowerCase().includes(keyword));
        summary.textContent = list.loading ? '正在读取脚本库…' : list.error ? `读取失败：${list.error}。可点击刷新重试。` : `显示 ${rows.length} / ${all.length} 个文件`;
        tbody.innerHTML = list.loading ? loadingRow(7) : list.error ? emptyRow(7, '脚本库暂不可用')
            : rows.length ? rows.map(rowHtml).join('') : emptyRow(7, all.length ? '没有匹配的脚本' : '暂无脚本');
        applyReadonly(tbody);
    };
    const filters = segmented(root.querySelector('#script-tabs'), {
        options: FILTERS.map(([value, label]) => ({ value, label })), value: filter,
        onChange: value => { filter = value; paint(); }
    });
    const search = searchBox(root.querySelector('#script-search-host'), {
        placeholder: '搜索脚本名', onInput: value => { keyword = value.toLowerCase(); paint(); }
    });
    scope.defer(list.subscribe(() => {
        if (!list.loading && !list.error) {
            const rows = list.data || [];
            filters.setCounts(Object.fromEntries(FILTERS.map(([key]) => [key, key === 'all' ? rows.length : rows.filter(s => s.type === key).length])));
        }
        paint();
    }));
    scope.defer(() => { list.dispose(); search.destroy(); active?.destroy(); });

    function openEditor(s) {
        const d = active = drawer({ width: 720, title: s ? `编辑脚本 · ${s.name}` : '新建脚本',
            subtitle: '修改内容后保存将自动更新版本。', onClose: () => aiPanel.setTarget(null) });
        const q = sel => d.body.querySelector(sel);
        d.body.innerHTML = `<div class="script-fields">
            <div class="form-item"><label for="s-name">脚本名</label><input class="input mono" id="s-name" placeholder="check_disk.sh"></div>
            <div class="form-item"><label for="s-type">类型</label><select class="select" id="s-type">
                <option value="shell">Shell</option><option value="python">Python</option><option value="compose">Compose（在容器运维页执行）</option>
            </select></div></div>
            <div class="form-item"><label for="s-desc">描述</label><input class="input" id="s-desc" placeholder="磁盘使用率巡检"></div>
            <div class="form-item"><div class="script-tools"><label for="s-content">脚本内容</label>
                <button class="btn-link" id="btn-lint">语法预检</button><button class="btn-link" id="btn-ai-edit" data-write>AI 生成 / 优化</button></div>
                <textarea class="textarea mono" id="s-content" rows="14" spellcheck="false"></textarea>
                <div class="form-hint" id="s-lint" role="status">保存前可先做语法预检</div></div>
            <section class="script-ai" hidden>
                <div class="script-tools"><label for="ai-requirement">需求说明</label><button class="btn-link" id="ai-extra"></button></div>
                <textarea class="textarea" id="ai-requirement" rows="3" placeholder="例如：磁盘使用率超过 85% 时输出告警"></textarea>
                <div id="ai-result" role="status"></div>
                <div class="script-tools"><button class="btn btn-ghost" id="ai-cancel">收起</button>
                    <button class="btn btn-ghost" id="ai-run"></button><button class="btn btn-ghost" id="ai-apply" disabled>应用到编辑器</button></div>
            </section>`;
        const name = q('#s-name'), type = q('#s-type'), desc = q('#s-desc'), code = q('#s-content');
        name.value = s?.name || ''; type.value = s?.type || 'shell'; desc.value = s?.desc || ''; code.value = s?.content || '';
        aiPanel.setTarget(s ? { kind:'script', name:name.value, type:type.value, desc:desc.value, content:code.value } : null);
        const hint = q('#s-lint'), ai = q('.script-ai'), req = q('#ai-requirement'), result = q('#ai-result');
        const run = q('#ai-run'), apply = q('#ai-apply'), toggle = q('#ai-extra');
        let lintId = 0, aiId = 0, optimize = false, preview;
        function resetAI() {
            ++aiId; preview = null; apply.disabled = true; result.innerHTML = '';
            run.disabled = false; run.textContent = optimize ? '开始优化' : '生成';
            toggle.textContent = optimize ? '切换为生成' : '切换为优化';
        }
        function invalidate() { ++lintId; hint.textContent = '内容已更改，可重新预检'; resetAI(); }
        code.addEventListener('input', invalidate); type.addEventListener('change', invalidate);
        name.addEventListener('input', resetAI); req.addEventListener('input', resetAI);
        q('#btn-lint').addEventListener('click', async () => {
            const id = ++lintId;
            hint.textContent = '正在预检…';
            const res = await api.scripts.lint({type:type.value, content:code.value}).catch(failure);
            if (d.isOpen && id === lintId) hint.innerHTML = `<span class="${res?.ok ? 'text-success' : 'text-danger'}">${esc(res?.message || '预检失败')}</span>`;
        });
        q('#btn-ai-edit').addEventListener('click', () => {
            if (ai.hidden) { ai.hidden = false; optimize = !!code.value.trim(); resetAI(); }
            req.focus();
        });
        toggle.addEventListener('click', () => { optimize = !optimize; resetAI(); });
        q('#ai-cancel').addEventListener('click', () => { ai.hidden = true; resetAI(); code.focus(); });
        run.addEventListener('click', async () => {
            if (!guardAdmin('使用 AI 生成/优化脚本')) return;
            const text = req.value.trim();
            if (!optimize && !text) return toast('请描述脚本需求', 'warn');
            resetAI(); const id = aiId;
            run.disabled = true; result.textContent = '正在请求 AI…';
            const res = await (optimize ? api.ai.script.optimize(name.value.trim(), type.value, code.value, text)
                : api.ai.script.generate(text, type.value)).catch(failure);
            if (!d.isOpen || id !== aiId) return;
            run.disabled = false;
            if (!res?.ok || !res.script) { result.textContent = res?.message || 'AI 请求失败'; return; }
            preview = res.script;
            result.innerHTML = `<pre class="code-block">${esc(preview)}</pre><p class="form-hint">${esc(res.explanation || '应用将替换脚本内容，不会自动保存。')}</p>`;
            apply.disabled = false;
        });
        apply.addEventListener('click', () => {
            if (!preview) return;
            code.value = preview; d.setDirty(true); ai.hidden = true; invalidate(); code.focus();
        });
        d.setFooter([{ label:'取消', onClick:d.requestClose }, { label:'保存', key:'save', primary:true, busyText:'保存中…', onClick: async () => {
            const payload = {id:s?.id, name:name.value.trim(), type:type.value, desc:desc.value.trim(), content:code.value};
            if (!payload.name) return toast('请填写脚本名', 'warn');
            if (!payload.content.trim()) return toast('脚本内容不能为空', 'warn');
            d.body.inert = true;
            const res = await api.scripts.save(payload).catch(failure);
            d.body.inert = false;
            if (scope.isDisposed()) return;
            if (!res?.ok) return toast(res?.message || '保存失败', 'danger');
            d.close(); toast(`脚本已保存（${res.script.version}）`, 'success'); refresh();
        }}]);
        applyReadonly(d.body); d.open();
    }

    async function openRun(s) {
        const d = active = drawer({title:`执行脚本 · ${s.name}`, subtitle:'选择主机后，核对执行范围再下发。', width:560});
        d.body.innerHTML = `<div class="form-item"><label>目标主机 · 已选 <span id="run-count">0</span> 台</label>
            <div class="check-grid" id="run-grid">正在读取主机…</div></div>
            <div class="script-fields"><div class="form-item"><label for="run-concurrency">并发数</label>
                <input class="input mono" id="run-concurrency" type="number" value="10" min="1" max="50"></div>
            <div class="form-item"><label for="run-timeout">超时（秒）</label>
                <input class="input mono" id="run-timeout" type="number" value="60" min="5" max="600"></div></div>
            <div id="run-result" role="status"></div>`;
        const q = sel => d.body.querySelector(sel);
        const grid = q('#run-grid'), output = q('#run-result');
        for (const event of ['input','change']) d.body.addEventListener(event, () => d.setDirty(false));
        d.open();
        let hosts;
        try { hosts = await api.hosts.list(); }
        catch { if (d.isOpen) grid.textContent = '主机读取失败，请重新打开重试。'; return; }
        if (!d.isOpen) return;
        if (!hosts?.length) { grid.textContent = '暂无主机'; return; }
        grid.innerHTML = hosts.map(h => `<label class="check-item"><input type="checkbox" data-host="${esc(h.id)}">
            <span><strong>${esc(h.name)}</strong><br><span class="mono muted">${esc(h.ip)}</span></span></label>`).join('');
        const boxes = [...grid.querySelectorAll('[data-host]')];
        grid.addEventListener('change', () => {
            q('#run-count').textContent = boxes.filter(b => b.checked).length;
            boxes.forEach(b => b.closest('label').classList.toggle('checked', b.checked));
        });
        d.setFooter([{label:'关闭', onClick:d.close}, {label:'执行', key:'run', primary:true, busyText:'处理中…', onClick: async () => {
            const targets = hosts.filter((_, i) => boxes[i].checked);
            if (!targets.length) return toast('请选择目标主机', 'warn');
            const concurrency = Number(q('#run-concurrency').value), timeout = Number(q('#run-timeout').value);
            if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 50 || !Number.isInteger(timeout) || timeout < 5 || timeout > 600)
                return toast('并发数须为 1–50 的整数，超时须为 5–600 的整数秒', 'warn');
            const ok = await ask({title:'确认执行', message:`在 ${targets.length} 台主机上执行 ${s.name}？`, danger:true, confirmText:'确认执行',
                detail:targets.map(h => `${h.name} · ${h.ip}`).join('\n')});
            if (!ok || !d.isOpen) return;
            d.body.inert = true; output.textContent = '正在执行，关闭抽屉不会停止任务。';
            const res = await api.scripts.run({id:s.id, hostIds:targets.map(h => String(h.id)), concurrency, timeout}).catch(failure);
            d.body.inert = false;
            if (!d.isOpen) return;
            if (res?.blocked || !res?.ok) { output.innerHTML = `<div class="alert danger">${esc(res?.message || '执行失败')}</div>`; return; }
            const t = res.task, tone = t.status === 'success' ? 'success' : 'warn';
            output.innerHTML = `<div class="alert ${tone}">${esc(t.id)} 执行完成：成功 ${esc(t.successCount)} · 失败 ${esc(t.failedCount)}（详见「任务执行」）</div>`;
            toast('脚本执行完成', tone);
        }}]);
    }

    scope.on(root.querySelector('#btn-new-script'), 'click', () => { ++intent; openEditor(null); });
    scope.on(root.querySelector('#btn-refresh-scripts'), 'click', () => { ++intent; refresh(); });
    scope.on(tbody, 'click', async e => {
        const btn = e.target.closest('[data-act]');
        if (!btn || btn.disabled) return;
        const id = btn.closest('tr').dataset.id;
        const script = list.data?.find(s => String(s.id) === id);
        if (!script) return;
        const ticket = ++intent;
        if (btn.dataset.act === 'edit') {
            const detail = await api.scripts.detail(id).catch(() => null);
            if (scope.isDisposed() || ticket !== intent) return;
            if (typeof detail?.content !== 'string') return toast('无法读取脚本内容，请刷新重试', 'danger');
            openEditor({...script, ...detail});
        } else if (btn.dataset.act === 'delete') {
            if (!await ask({message:`确认删除脚本 ${script.name}？`, danger:true, confirmText:'删除'}) || scope.isDisposed() || ticket !== intent) return;
            const res = await api.scripts.remove(id).catch(failure);
            if (scope.isDisposed()) return;
            if (res?.ok) { toast('脚本已删除', 'success'); refresh(); }
            else toast(res?.message || '删除失败', 'danger');
        } else if (btn.dataset.act === 'run') {
            if (script.type === 'compose') return toast('Compose 文件请到「服务器运维 → 容器运维」页执行编排', 'info');
            openRun(script);
        }
    });
    applyReadonly(root);
    refresh();
    return scope.dispose;
}

function failure(error) { return {ok:false, message:error?.message}; }
