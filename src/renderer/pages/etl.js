/**
 * 数据集成（ETL）· 独立页面 · 类 Kettle 的库对库 / 文件对库 / 库对文件
 *
 * 四步向导：
 *   ① 选择源（数据库表 / 查询 / CSV|JSON|SQL|Excel 文件 / 粘贴文本）
 *   ② 选择目标（数据库表：追加 / UPSERT / REPLACE；或导出为文件）
 *   ③ 字段映射（源列 → 转换规则 → 目标列，支持常量字段与默认值）
 *   ④ 试运行 / 执行（进度条 + 统计 + 错误明细），可保存为任务复用
 *
 * 与主进程 main/etl.js 对应；大文件内容不经过渲染进程，只回传解析出的列与样例行。
 * 数据源清单自行拉取（api.dbConfig.list），不再依赖 SQL 工作台注入。
 *
 * UI 内核迁移：全局 state / el / sources / tasks / tableCache / unsubProgress 全部收进
 * mount 的 createScope 作用域（切页即销毁，杜绝残留编辑态）；数据源/任务/执行记录走
 * resource 竞态防护；原生 confirm / promptText 换内核 confirm/prompt；类型与状态标签
 * 换 tag/status（文字+形状+色彩三重编码）；内联样式抽出为 token 化的 class。
 * 业务语义（sourcePayload / targetPayload / buildTask / 类型兼容判断）原样保留。
 */
import { api, demoMode } from '../api.js';
import { toast, demoBanner, guardAdmin, applyReadonly } from '../ui.js';
import { createScope, resource, esc, tag, status, confirm as ask, prompt, notice } from '../kit/index.js';

const TRANSFORMS = [
    { value: 'none', label: '直接写入' },
    { value: 'trim', label: '去首尾空格' },
    { value: 'upper', label: '转大写' },
    { value: 'lower', label: '转小写' },
    { value: 'string', label: '转文本' },
    { value: 'integer', label: '转整数' },
    { value: 'number', label: '转数值' },
    { value: 'boolean', label: '转布尔' },
    { value: 'date', label: '转日期时间' },
    { value: 'const', label: '固定值' }
];

/** 推断类型 → 文字 + 语义色（tag 只承载类型，不承载状态；文字为主体） */
const TYPE_TEXT = { integer: '整数', number: '数值', boolean: '布尔', datetime: '日期', string: '文本', empty: '空' };
const TYPE_TONE = { integer: 'info', number: 'info', boolean: 'accent', datetime: 'warn', string: 'neutral', empty: 'neutral' };
const typeTag = t => tag(TYPE_TEXT[t] || '文本', TYPE_TONE[t] || 'neutral');

/** 类型强转选项（与主进程 CAST_NAMES 一致；用于源格式与目标列类型不一致时的手动修正） */
const CASTS = [
    { value: '', label: '自动' },
    { value: 'string', label: '转文本' },
    { value: 'integer', label: '转整数' },
    { value: 'number', label: '转数值' },
    { value: 'boolean', label: '转布尔' },
    { value: 'date', label: '转日期' }
];

/** 数据库列类型 → 类别（与主进程 classOfDbType 同规则） */
const classOfDbType = t => {
    const s = String(t || '').toLowerCase();
    if (/bool|^bit$|bit\(/.test(s)) return 'boolean';
    if (/int|number|numeric|decimal|float|double|real|money|serial/.test(s)) return 'number';
    if (/date|time|year/.test(s)) return 'date';
    if (/blob|raw|bytea|binary|image/.test(s)) return 'binary';
    return 'string';
};
const SRC_CLASS = { integer: 'number', number: 'number', datetime: 'date', boolean: 'boolean', string: 'string', empty: null };
const CAST_CLASS = { string: 'string', integer: 'number', number: 'number', boolean: 'boolean', date: 'date' };

/**
 * 单条映射的类型兼容性：ok / cast（建议强转）/ risk（跨类，写入易失败）
 * 纯函数：上下文显式传入，不依赖任何跨页状态。
 * 依据：源列推断类型（preview.columns）× 目标列数据库类型（targetColumns）× 已选转换/强转
 */
function compatOf(m, ctx) {
    const srcCol = ((ctx.preview && ctx.preview.columns) || []).find(c => c.name === m.from);
    const tgtCol = (ctx.targetColumns || []).find(c => String(c.name || '').toLowerCase() === String(m.to || '').toLowerCase());
    const out = { level: 'ok', suggest: '', tgtType: tgtCol ? tgtCol.type : '' };
    if (!srcCol || !tgtCol || ctx.targetKind !== 'db') return out;
    const src = SRC_CLASS[srcCol.type];
    const tgt = classOfDbType(tgtCol.type);
    if (!src || tgt === 'binary') return out;
    const eff = m.cast ? CAST_CLASS[m.cast]
        : ['number', 'integer', 'date', 'boolean', 'string'].includes(m.transform) ? CAST_CLASS[m.transform] : null;
    if (src === tgt || tgt === 'string') return out;
    if (eff && eff === tgt) return out;
    if (src === 'string') {
        out.level = 'cast';
        out.suggest = { number: 'number', date: 'date', boolean: 'boolean' }[tgt] || 'string';
        return out;
    }
    out.level = 'risk';
    return out;
}

const MODE_HINT = {
    insert: '追加写入；主键/唯一键冲突时该批失败',
    upsert: 'MySQL：ON DUPLICATE KEY 更新非键列；PostgreSQL：ON CONFLICT DO UPDATE（需填键列）；Oracle 暂不支持',
    replace: 'MySQL：REPLACE INTO；PostgreSQL：ON CONFLICT 全列更新（需填键列）；Oracle 暂不支持'
};

const COMBO_RENDER_LIMIT = 200;

/* ------------------------------------------------------------------
 * 视图骨架（只放结构；交互状态与事件全部在 mount 中绑定）
 * ------------------------------------------------------------------ */

export function render() {
    return `
    ${demoBanner(demoMode)}
    <div class="page etl-page">
        <section class="kt-card">
            <header class="kt-card-head">
                <div>
                    <h2 class="kt-card-title">数据集成向导</h2>
                    <p class="kt-card-desc">库对库 / 文件对库 / 库对文件 · 大文件仅在主进程解析 · 执行与任务保存仅系统管理员可操作</p>
                </div>
                <div class="kt-card-actions etl-head-actions">
                    <select class="select" id="etl-task-list" title="加载已保存的任务" aria-label="加载已保存的任务"><option value="">— 加载已保存任务 —</option></select>
                    <button type="button" class="btn btn-ghost btn-sm" id="etl-task-save" data-write>保存为任务</button>
                    <button type="button" class="btn btn-ghost btn-sm" id="etl-task-del" data-write>删除</button>
                </div>
            </header>
            <div class="kt-card-body">
                <div class="etl-steps" id="etl-steps">
                    <button type="button" class="etl-step active" data-step="1"><i>1</i><span>选择源</span></button>
                    <button type="button" class="etl-step" data-step="2"><i>2</i><span>选择目标</span></button>
                    <button type="button" class="etl-step" data-step="3"><i>3</i><span>字段映射</span></button>
                    <button type="button" class="etl-step" data-step="4"><i>4</i><span>试运行 / 执行</span></button>
                </div>

                <div class="etl-body">
                    <!-- ① 源 -->
                    <div class="etl-pane" data-pane="1">
                        <div class="form-row">
                            <div class="form-item">
                                <label for="etl-src-kind">源类型</label>
                                <select class="select" id="etl-src-kind">
                                    <option value="db">数据库表 / 自定义查询</option>
                                    <option value="file">文件（CSV / JSON / SQL 脚本 / Excel）</option>
                                    <option value="text">粘贴文本</option>
                                </select>
                            </div>
                            <div class="form-item" id="etl-src-source-wrap">
                                <label for="etl-src-source">源数据源</label>
                                <select class="select" id="etl-src-source"><option value="">暂无可用数据源</option></select>
                            </div>
                        </div>

                        <div id="etl-src-db">
                            <div class="form-row">
                                <div class="form-item">
                                    <label for="etl-src-mode">读取方式</label>
                                    <select class="select" id="etl-src-mode">
                                        <option value="table">整表读取</option>
                                        <option value="sql">自定义查询</option>
                                    </select>
                                </div>
                                <div class="form-item" id="etl-src-table-wrap">
                                    <label for="etl-src-table">源表</label>
                                    <div class="etl-combo">
                                        <input class="input mono" id="etl-src-table" placeholder="点击选择 / 输入关键字检索" autocomplete="off" spellcheck="false">
                                        <div class="etl-combo-panel etl-hide" id="etl-src-table-panel"></div>
                                    </div>
                                </div>
                            </div>
                            <div class="form-item etl-hide" id="etl-src-sql-wrap">
                                <label for="etl-src-sql">只读查询 SQL</label>
                                <textarea class="textarea code-input" id="etl-src-sql" rows="4" spellcheck="false"
                                    placeholder="SELECT id, host_name, status FROM app_host WHERE status = 'online'"></textarea>
                                <div class="form-hint">仅支持 SELECT / SHOW / DESC / EXPLAIN / WITH，不支持多语句</div>
                            </div>
                            <div class="form-row">
                                <div class="form-item">
                                    <label for="etl-src-cols">读取列（可选，逗号分隔，留空 = 全部）</label>
                                    <input class="input mono" id="etl-src-cols" placeholder="id,host_name,status">
                                </div>
                                <div class="form-item">
                                    <label for="etl-src-where">WHERE 条件（可选，不含关键字）</label>
                                    <input class="input mono" id="etl-src-where" placeholder="status = 'online'">
                                </div>
                            </div>
                        </div>

                        <div id="etl-src-file" class="etl-hide">
                            <div class="kt-toolbar">
                                <div class="kt-toolbar-left">
                                    <button type="button" class="btn btn-ghost" id="etl-pick-file" data-write>选择文件…</button>
                                    <span class="muted etl-fs-12" id="etl-file-info">支持 CSV / TSV、JSON、INSERT 脚本、Excel</span>
                                </div>
                                <div class="kt-toolbar-right">
                                    <label class="check-item etl-pad-check"><input type="checkbox" id="etl-has-header" checked><span>首行是表头</span></label>
                                </div>
                            </div>
                        </div>

                        <div id="etl-src-text" class="etl-hide">
                            <div class="form-row">
                                <div class="form-item">
                                    <label for="etl-text-format">文本格式</label>
                                    <select class="select" id="etl-text-format">
                                        <option value="csv">CSV / TSV</option>
                                        <option value="json">JSON</option>
                                    </select>
                                </div>
                                <div class="form-item">
                                    <label for="etl-text-delim">分隔符（留空自动探测）</label>
                                    <input class="input mono" id="etl-text-delim" maxlength="1" placeholder=",">
                                </div>
                            </div>
                            <div class="form-item">
                                <label for="etl-src-text-content">粘贴数据</label>
                                <textarea class="textarea code-input" id="etl-src-text-content" rows="6" spellcheck="false"
                                    placeholder="id,name,status&#10;1,app-server-01,online&#10;2,db-server-01,online"></textarea>
                            </div>
                        </div>

                        <div class="kt-toolbar">
                            <div class="kt-toolbar-left">
                                <button type="button" class="btn btn-primary" id="etl-load-source" data-write>读取并预览</button>
                                <span class="muted etl-fs-12" id="etl-src-status"></span>
                            </div>
                        </div>
                        <div id="etl-src-preview"></div>
                    </div>

                    <!-- ② 目标 -->
                    <div class="etl-pane etl-hide" data-pane="2">
                        <div class="form-row">
                            <div class="form-item">
                                <label for="etl-tgt-kind">目标类型</label>
                                <select class="select" id="etl-tgt-kind">
                                    <option value="db">数据库表（写入）</option>
                                    <option value="file">文件（导出）</option>
                                </select>
                            </div>
                            <div class="form-item" id="etl-tgt-source-wrap">
                                <label for="etl-tgt-source">目标数据源</label>
                                <select class="select" id="etl-tgt-source"><option value="">暂无可用数据源</option></select>
                            </div>
                        </div>

                        <div id="etl-tgt-db">
                            <div class="form-item">
                                <label for="etl-tgt-table">目标表</label>
                                <div class="etl-combo">
                                    <input class="input mono" id="etl-tgt-table" placeholder="点击选择 / 输入关键字检索" autocomplete="off" spellcheck="false">
                                    <div class="etl-combo-panel etl-hide" id="etl-tgt-table-panel"></div>
                                </div>
                            </div>
                            <div class="form-row">
                                <div class="form-item">
                                    <label for="etl-tgt-mode">写入模式</label>
                                    <select class="select" id="etl-tgt-mode">
                                        <option value="insert">追加 INSERT</option>
                                        <option value="upsert">更新插入 UPSERT</option>
                                        <option value="replace">替换 REPLACE</option>
                                    </select>
                                </div>
                                <div class="form-item">
                                    <label for="etl-key-cols">主键 / 唯一键列（UPSERT 判断用，逗号分隔）</label>
                                    <input class="input mono" id="etl-key-cols" placeholder="id">
                                </div>
                            </div>
                            <div class="form-hint" id="etl-mode-hint"></div>
                            <label class="check-item danger etl-mt-3">
                                <input type="checkbox" id="etl-clear-first">
                                <span><strong>执行前清空目标表（DELETE）</strong>
                                    <span class="muted etl-fs-11">危险且不可恢复，执行前会再次确认</span></span>
                            </label>
                        </div>

                        <div id="etl-tgt-file" class="etl-hide">
                            <div class="form-row">
                                <div class="form-item">
                                    <label for="etl-tgt-format">导出格式</label>
                                    <select class="select" id="etl-tgt-format">
                                        <option value="csv">CSV（带 BOM，Excel 可直接打开）</option>
                                        <option value="json">JSON（对象数组）</option>
                                        <option value="sql">SQL（INSERT 脚本）</option>
                                        <option value="xlsx">Excel 工作簿（需 npm install xlsx）</option>
                                    </select>
                                </div>
                                <div class="form-item">
                                    <label for="etl-tgt-path">输出文件</label>
                                    <div class="etl-path-row">
                                        <input class="input mono etl-grow" id="etl-tgt-path" readonly placeholder="点击右侧选择保存位置">
                                        <button type="button" class="btn btn-ghost" id="etl-pick-save" data-write>选择…</button>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div class="kt-toolbar">
                            <div class="kt-toolbar-left">
                                <button type="button" class="btn btn-primary" id="etl-load-target" data-write>读取目标结构</button>
                                <span class="muted etl-fs-12" id="etl-tgt-status"></span>
                            </div>
                        </div>
                        <div id="etl-tgt-preview"></div>
                    </div>

                    <!-- ③ 字段映射 -->
                    <div class="etl-pane etl-hide" data-pane="3">
                        <div class="kt-toolbar">
                            <div class="kt-toolbar-left">
                                <button type="button" class="btn btn-ghost" id="etl-auto-map">同名自动匹配</button>
                                <button type="button" class="btn btn-ghost" id="etl-add-map">+ 添加映射</button>
                                <button type="button" class="btn btn-ghost" id="etl-add-const">+ 常量字段</button>
                            </div>
                            <div class="kt-toolbar-right"><span class="muted etl-fs-12" id="etl-map-status"></span></div>
                        </div>
                        <div class="etl-map-head">
                            <span>源字段</span><span>转换规则</span><span>类型强转</span><span>目标字段 / 默认值</span><span></span>
                        </div>
                        <div id="etl-mapping"><div class="empty">请先在上一步「读取并预览」源数据</div></div>
                        <div id="etl-map-warn"></div>
                    </div>

                    <!-- ④ 执行 -->
                    <div class="etl-pane etl-hide" data-pane="4">
                        <div class="form-row">
                            <div class="form-item">
                                <label for="etl-limit">最大行数</label>
                                <input class="input" id="etl-limit" type="number" min="0" value="50000" placeholder="留空 = 不限制">
                                <div class="form-hint">留空或 0 = 不限制，读完全部源数据</div>
                            </div>
                            <div class="form-item">
                                <label for="etl-batch">每批行数</label>
                                <input class="input" id="etl-batch" type="number" min="1" max="50000" value="500"
                                    title="留大些更快（Oracle 数组绑定建议 1000+）；PostgreSQL 会按列数自动收缩到占位符上限内">
                                <div class="form-hint">1~50000，超上限自动取 50000；MySQL 大批次注意 max_allowed_packet</div>
                            </div>
                            <div class="form-item">
                                <label for="etl-stop-on-error">失败处理</label>
                                <select class="select" id="etl-stop-on-error">
                                    <option value="true">遇错停止</option>
                                    <option value="false">跳过错误继续</option>
                                </select>
                            </div>
                        </div>
                        <label class="check-item">
                            <input type="checkbox" id="etl-empty-null" checked>
                            <span><strong>空字符串按 NULL 写入</strong>
                                <span class="muted etl-fs-11">关闭后空串原样写入（可能触发非空校验失败）</span></span>
                        </label>

                        <div class="kt-toolbar etl-mt-2">
                            <div class="kt-toolbar-left">
                                <button type="button" class="btn btn-ghost" id="etl-dry" data-write>试运行</button>
                                <button type="button" class="btn btn-primary" id="etl-run" data-write>开始执行</button>
                                <span class="muted etl-fs-12" id="etl-run-status"></span>
                            </div>
                            <div class="kt-toolbar-right">
                                <button type="button" class="btn btn-ghost btn-sm" id="etl-runs-toggle">执行记录</button>
                            </div>
                        </div>

                        <div class="etl-progress etl-hide" id="etl-progress">
                            <div class="etl-progress-bar"><i id="etl-progress-fill"></i></div>
                            <span class="muted etl-fs-12" id="etl-progress-text"></span>
                        </div>

                        <div id="etl-result"></div>
                        <div class="etl-hide" id="etl-runs-panel"></div>
                    </div>
                </div>

                <div class="etl-page-foot">
                    <button type="button" class="btn btn-ghost" id="etl-prev">上一步</button>
                    <button type="button" class="btn btn-primary" id="etl-next">下一步</button>
                    <span class="muted etl-fs-12" id="etl-foot-status"></span>
                </div>
            </div>
        </section>
    </div>`;
}

/* ------------------------------------------------------------------
 * 挂载：所有状态与事件都活在该作用域内，切页由 router 调用返回的清理函数销毁
 * ------------------------------------------------------------------ */

export async function mount(root) {
    const scope = createScope();
    const alive = () => !scope.isDisposed();
    const q = sel => root.querySelector(sel);
    const failure = err => ({ ok: false, message: err && err.message });

    /* ---- 局部状态（替代原来的模块级 let）---- */
    const S = {
        step: 1,
        source: { kind: 'db', sourceId: '', mode: 'table', table: '', sql: '', columns: '', where: '', filePath: '', fileName: '', format: 'csv', hasHeader: true, content: '', delimiter: '' },
        target: { kind: 'db', sourceId: '', table: '', mode: 'insert', keyColumns: '', clearFirst: false, format: 'csv', filePath: '' },
        mapping: [],
        options: { limit: 50000, batchSize: 500, emptyAsNull: true, stopOnError: true },
        preview: null,          // { columns:[{name,type}], sample:[], total }
        targetColumns: [],      // [{name,type,key}]
        taskId: null,
        taskName: null,
        running: false
    };
    let sources = [];
    let tasks = [];
    const tableCache = new Map();   // 键含连接地址，仅当数据源地址/库名变化时才重新拉取
    let unsubProgress = null;

    /* ---- DOM 引用 ---- */
    const el = {
        steps: [...root.querySelectorAll('.etl-step')],
        panes: [...root.querySelectorAll('.etl-pane')],
        prev: q('#etl-prev'), next: q('#etl-next'), footStatus: q('#etl-foot-status'),

        srcKind: q('#etl-src-kind'), srcSourceWrap: q('#etl-src-source-wrap'), srcSource: q('#etl-src-source'),
        srcDb: q('#etl-src-db'), srcMode: q('#etl-src-mode'), srcTableWrap: q('#etl-src-table-wrap'),
        srcTable: null, // 下方 createTableCombo 初始化
        srcSqlWrap: q('#etl-src-sql-wrap'), srcSql: q('#etl-src-sql'), srcCols: q('#etl-src-cols'), srcWhere: q('#etl-src-where'),
        srcFile: q('#etl-src-file'), fileInfo: q('#etl-file-info'), hasHeader: q('#etl-has-header'),
        srcText: q('#etl-src-text'), textFormat: q('#etl-text-format'), textDelim: q('#etl-text-delim'), textContent: q('#etl-src-text-content'),
        srcStatus: q('#etl-src-status'), srcPreview: q('#etl-src-preview'),
        pickFile: q('#etl-pick-file'), loadSource: q('#etl-load-source'),

        tgtKind: q('#etl-tgt-kind'), tgtSourceWrap: q('#etl-tgt-source-wrap'), tgtSource: q('#etl-tgt-source'),
        tgtDb: q('#etl-tgt-db'),
        tgtTable: null,
        tgtMode: q('#etl-tgt-mode'), keyCols: q('#etl-key-cols'),
        clearFirst: q('#etl-clear-first'), modeHint: q('#etl-mode-hint'),
        tgtFile: q('#etl-tgt-file'), tgtFormat: q('#etl-tgt-format'), tgtPath: q('#etl-tgt-path'), pickSave: q('#etl-pick-save'),
        tgtStatus: q('#etl-tgt-status'), tgtPreview: q('#etl-tgt-preview'), loadTarget: q('#etl-load-target'),

        mapping: q('#etl-mapping'), mapStatus: q('#etl-map-status'), mapWarn: q('#etl-map-warn'),
        autoMapBtn: q('#etl-auto-map'), addMap: q('#etl-add-map'), addConst: q('#etl-add-const'),

        limit: q('#etl-limit'), batch: q('#etl-batch'), emptyNull: q('#etl-empty-null'), stopOnError: q('#etl-stop-on-error'),
        dry: q('#etl-dry'), run: q('#etl-run'), runStatus: q('#etl-run-status'),
        progress: q('#etl-progress'), progressFill: q('#etl-progress-fill'), progressText: q('#etl-progress-text'),
        result: q('#etl-result'), runsPanel: q('#etl-runs-panel'), runsToggle: q('#etl-runs-toggle'),

        taskList: q('#etl-task-list'), taskSave: q('#etl-task-save'), taskDel: q('#etl-task-del')
    };

    /* ---- 小工具 ---- */
    const show = (node, visible) => { if (node) node.classList.toggle('etl-hide', !visible); };
    const footStatus = text => { if (el.footStatus) el.footStatus.textContent = text || ''; };
    const putNotice = (host, tone, html) => {
        if (!host) return;
        host.innerHTML = '';
        if (html) notice(host, { tone, html });
    };
    const compat = m => compatOf(m, { preview: S.preview, targetColumns: S.targetColumns, targetKind: S.target.kind });

    /**
     * 可检索表名下拉：全量清单缓存在内存，输入关键字即时过滤（表名/注释，忽略大小写）。
     * 值只在点选 / 回车确认时变更；失焦恢复为已选表名。事件经 scope 绑定，随页面销毁。
     */
    function createTableCombo(input, panel, onSelect) {
        let tableList = [];
        let value = '';
        let filtered = [];
        let active = -1;
        let open = false;

        function paint() {
            const kw = input.value.trim().toLowerCase();
            // 输入框内容恰为已选表名（刚聚焦）时展示全量，便于重新挑选
            filtered = (!kw || kw === value.toLowerCase())
                ? tableList
                : tableList.filter(t => `${t.name} ${t.comment || ''}`.toLowerCase().includes(kw));
            if (active >= filtered.length) active = filtered.length - 1;
            if (active < 0 && filtered.length) active = Math.max(0, filtered.findIndex(t => t.name === value));
            const shown = filtered.slice(0, COMBO_RENDER_LIMIT);
            panel.innerHTML = shown.length
                ? shown.map((t, i) => `<div class="etl-combo-item${i === active ? ' active' : ''}" data-idx="${i}">
                        <span class="mono">${esc(t.name)}</span>
                        ${t.comment ? `<span class="muted">${esc(t.comment)}</span>` : ''}
                    </div>`).join('')
                    + (filtered.length > COMBO_RENDER_LIMIT
                        ? `<div class="etl-combo-empty">共匹配 ${filtered.length} 张表，仅显示前 ${COMBO_RENDER_LIMIT} 条，请输入关键字缩小范围</div>` : '')
                : `<div class="etl-combo-empty">${tableList.length ? '无匹配表' : '（无表）'}</div>`;
        }

        function openPanel() { open = true; show(panel, true); paint(); }
        function closePanel() { open = false; show(panel, false); input.value = value; }
        function pick(idx) {
            const t = filtered[idx];
            if (!t) return;
            value = t.name;
            input.value = value;
            open = false;
            show(panel, false);
            onSelect(value);
        }

        scope.on(input, 'focus', () => { active = -1; openPanel(); input.select(); });
        scope.on(input, 'input', () => { active = 0; openPanel(); });
        scope.on(input, 'keydown', e => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (!open) { openPanel(); return; }
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                active = Math.min(Math.max(active + delta, 0), Math.min(filtered.length, COMBO_RENDER_LIMIT) - 1);
                paint();
                const node = panel.querySelector('.etl-combo-item.active');
                if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
            } else if (e.key === 'Enter') {
                if (open) { e.preventDefault(); pick(active); }
            } else if (e.key === 'Escape' || e.key === 'Tab') {
                if (open) closePanel();
            }
        });
        scope.on(input, 'blur', () => { if (open) closePanel(); });
        // mousedown 阻止默认行为：点选项时输入框不失焦，click 才能命中
        scope.on(panel, 'mousedown', e => e.preventDefault());
        scope.on(panel, 'click', e => {
            const item = e.target.closest('.etl-combo-item');
            if (item) pick(Number(item.dataset.idx));
        });

        return {
            getValue: () => value,
            setValue(name) { value = name || ''; input.value = value; },
            count: () => tableList.length,
            setTables(list) {
                tableList = Array.isArray(list) ? list : [];
                input.placeholder = tableList.length ? '点击选择 / 输入关键字检索' : '（无表）';
                if (value && !tableList.some(t => t.name === value)) { value = ''; input.value = ''; }
                if (open) paint();
            },
            reset(placeholder) {
                tableList = [];
                value = '';
                input.value = '';
                input.placeholder = placeholder;
                open = false;
                show(panel, false);
            }
        };
    }

    el.srcTable = createTableCombo(q('#etl-src-table'), q('#etl-src-table-panel'), name => { S.source.table = name; });
    el.tgtTable = createTableCombo(q('#etl-tgt-table'), q('#etl-tgt-table-panel'), name => {
        S.target.table = name;
        S.targetColumns = [];
        // 选定目标表即自动读取表结构并刷新映射匹配，无需再手动点「读取目标结构」
        if (name && el.tgtKind.value === 'db') readTarget();
    });

    /* ---- 异步资源：竞态防护 + 卸载即停 ---- */
    const srcRes = resource(() => api.dbConfig.list(), { initial: [] });
    const taskRes = resource(() => api.etl.tasks.list(), { initial: [] });
    const runsRes = resource(() => api.etl.runs(20), { initial: [] });
    scope.defer(() => { srcRes.dispose(); taskRes.dispose(); runsRes.dispose(); });

    const tableCacheKey = sourceId => {
        const s = sources.find(x => x.id === sourceId);
        return s ? [sourceId, s.type, s.host, s.port, s.database].join('|') : sourceId;
    };

    function fillSources() {
        const options = sources.length
            ? sources.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')
            : '<option value="">暂无可用数据源</option>';
        el.srcSource.innerHTML = options;
        el.tgtSource.innerHTML = options;
        if (S.source.sourceId) el.srcSource.value = S.source.sourceId;
        if (S.target.sourceId) el.tgtSource.value = S.target.sourceId;
    }

    function fillTaskList() {
        el.taskList.innerHTML = '<option value="">— 加载已保存任务 —</option>'
            + tasks.map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
    }

    async function loadTables(which) {
        const isSource = which === 'source';
        const sourceId = isSource ? el.srcSource.value : el.tgtSource.value;
        const combo = isSource ? el.srcTable : el.tgtTable;
        if (!sourceId) { combo.reset('请选择数据源'); return; }
        const key = tableCacheKey(sourceId);
        if (tableCache.has(key)) { combo.setTables(tableCache.get(key)); return; }
        combo.reset('表清单加载中…');
        try {
            const res = await api.sql.tables(sourceId);
            if (!alive()) return;
            const tables = (res && res.ok) ? (res.tables || []) : [];
            if (res && res.ok) tableCache.set(key, tables);
            combo.setTables(tables);
            if (!res || !res.ok) toast((res && res.message) || '表清单加载失败', 'warn');
        } catch (err) {
            if (!alive()) return;
            combo.reset('表清单加载失败，重新选择数据源重试');
            toast('表清单加载失败：' + err.message, 'warn');
        }
    }

    function paintRuns() {
        if (!alive()) return;
        if (runsRes.loading) { el.runsPanel.innerHTML = '<div class="empty">加载中…</div>'; return; }
        const list = Array.isArray(runsRes.data) ? runsRes.data : [];
        el.runsPanel.innerHTML = list.length
            ? `<div class="table-wrap etl-mt-2"><table class="table">
                <thead><tr><th>时间</th><th>任务</th><th>路径</th><th>模式</th><th>读取</th><th>写入</th><th>失败</th><th>耗时</th><th>操作人</th></tr></thead>
                <tbody>${list.map(r => `<tr>
                    <td class="muted mono">${esc(r.createdAt || '')}</td>
                    <td>${esc(r.name || '未命名')}</td>
                    <td class="muted">${esc(r.targetKind === 'db' ? (r.targetTable || '-') : (r.fileName || '文件'))}</td>
                    <td>${esc(r.modeLabel || '导出')}</td>
                    <td class="mono">${esc(r.read || 0)}</td>
                    <td class="mono">${esc(r.written || 0)}</td>
                    <td>${r.failed ? status('danger', String(r.failed)) : status('ok', '0')}</td>
                    <td class="muted mono">${esc(r.durationMs || 0)} ms</td>
                    <td class="muted">${esc(r.user || '-')}</td>
                </tr>`).join('')}</tbody></table></div>`
            : '<div class="empty">暂无执行记录</div>';
    }

    scope.defer(srcRes.subscribe(() => {
        if (!alive()) return;
        sources = Array.isArray(srcRes.data) ? srcRes.data : [];
        fillSources();
        loadTables('source');
        loadTables('target');
    }));
    scope.defer(taskRes.subscribe(() => {
        if (!alive()) return;
        tasks = Array.isArray(taskRes.data) ? taskRes.data : [];
        fillTaskList();
    }));
    scope.defer(runsRes.subscribe(paintRuns));

    /* ---- 步骤切换 ---- */
    function goStep(step) {
        const next = Math.min(Math.max(step, 1), 4);
        S.step = next;
        el.panes.forEach(pane => show(pane, Number(pane.dataset.pane) === next));
        el.steps.forEach(node => {
            const n = Number(node.dataset.step);
            node.classList.toggle('active', n === next);
            node.classList.toggle('done', n < next);
        });
        el.prev.disabled = next === 1;
        el.next.disabled = next === 4;
        if (next === 3) {
            // 兜底：目标表已选但结构未加载（如自动选中不触发 change）→ 先读结构再重匹配
            if (S.target.kind === 'db' && S.target.sourceId && S.target.table && !S.targetColumns.length) {
                readTarget();
            } else if (S.targetColumns.length && !S.mapping.filter(m => m.to).length) {
                autoMap(false);
            }
            paintMapping();
        }
        if (next === 4) paintPlanSummary();
        // 首次自动加载失败/未触发时，进入对应步骤补拉一次
        if (next === 1 && el.srcSource.value && !el.srcTable.count()) loadTables('source');
        if (next === 2 && el.tgtSource.value && !el.tgtTable.count()) loadTables('target');
    }

    /* ---- 源 / 目标配置读写 ---- */
    function syncSourceFromDom() {
        const kind = el.srcKind.value;
        S.source.kind = kind;
        S.source.sourceId = el.srcSource.value;
        S.source.filePath = S.source.filePath || '';
        S.source.hasHeader = el.hasHeader.checked;
        S.source.content = el.textContent.value;
        S.source.delimiter = el.textDelim.value.trim();
        S.source.format = kind === 'file'
            ? (S.source.format || 'csv')
            : (el.textFormat.value || 'csv');
        if (kind === 'db') {
            S.source.mode = el.srcMode.value;
            S.source.table = el.srcTable.getValue();
            S.source.sql = el.srcSql.value;
            S.source.columns = el.srcCols.value;
            S.source.where = el.srcWhere.value;
        }
    }

    function syncTargetFromDom() {
        S.target.kind = el.tgtKind.value;
        S.target.sourceId = el.tgtSource.value;
        S.target.table = el.tgtTable.getValue();
        S.target.mode = el.tgtMode.value;
        S.target.keyColumns = el.keyCols.value;
        S.target.clearFirst = el.clearFirst.checked;
        S.target.format = el.tgtFormat.value;
        const rawLimit = el.limit.value.trim();
        S.options.limit = rawLimit === '' ? 0 : Math.max(0, Math.floor(Number(rawLimit)) || 0);
        S.options.batchSize = Number(el.batch.value) || 500;
        S.options.emptyAsNull = el.emptyNull.checked;
        S.options.stopOnError = el.stopOnError.value === 'true';
    }

    function paintKindVisibility() {
        const kind = el.srcKind.value;
        show(el.srcDb, kind === 'db');
        show(el.srcFile, kind === 'file');
        show(el.srcText, kind === 'text');
        show(el.srcSourceWrap, kind === 'db');

        const isSql = el.srcMode.value === 'sql';
        show(el.srcSqlWrap, isSql);
        show(el.srcTableWrap, !isSql);

        const tgtKind = el.tgtKind.value;
        show(el.tgtDb, tgtKind === 'db');
        show(el.tgtFile, tgtKind === 'file');
        show(el.tgtSourceWrap, tgtKind === 'db');
        el.modeHint.textContent = MODE_HINT[el.tgtMode.value] || '';
    }

    /* ---- 源预览 ---- */
    function paintSourcePreview() {
        const preview = S.preview;
        if (!preview) { el.srcPreview.innerHTML = ''; return; }
        const head = `<div class="etl-preview-head">
            <strong>源字段 ${esc(preview.columns.length)} 个</strong>
            <span class="muted">共 ${esc(preview.total === null || preview.total === undefined ? '未知' : preview.total)} 行 · 以下为样例 ${esc(preview.sample.length)} 行</span>
        </div>`;
        const cols = `<div class="etl-col-chips">${preview.columns.map(c =>
            `<span class="etl-col-chip mono">${esc(c.name)} ${typeTag(c.type)}</span>`).join('')}</div>`;
        const rows = preview.sample.length
            ? `<div class="table-wrap etl-preview-table">
                <table class="table"><thead><tr><th>#</th>${preview.columns.map(c => `<th class="mono">${esc(c.name)}</th>`).join('')}</tr></thead>
                <tbody>${preview.sample.slice(0, 10).map((r, i) => `<tr><td class="muted mono">${i + 1}</td>${preview.columns.map(c => {
                    const v = r[c.name];
                    const text = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
                    return `<td class="mono etl-cell-ellipsis" title="${esc(text)}">${esc(text)}</td>`;
                }).join('')}</tr>`).join('')}</tbody></table></div>`
            : '<div class="empty">未取到样例数据</div>';
        el.srcPreview.innerHTML = head + cols + rows;
        if ((preview.warnings || []).length) {
            notice(el.srcPreview, { tone: 'warn', html: preview.warnings.map(esc).join('<br>') });
        }
    }

    async function readSource() {
        if (!guardAdmin('读取源数据')) return;
        syncSourceFromDom();
        if (S.source.kind === 'db' && !S.source.sourceId) { toast('请选择源数据源', 'warn'); return; }
        if (S.source.kind === 'file' && !S.source.filePath) { toast('请先选择源文件', 'warn'); return; }
        if (S.source.kind === 'text' && !S.source.content.trim()) { toast('请粘贴要解析的数据', 'warn'); return; }

        el.srcStatus.textContent = '正在读取...';
        try {
            const res = await api.etl.preview(sourcePayload(), targetPayload());
            if (!alive()) return;
            if (!res || !res.ok) {
                el.srcStatus.textContent = (res && res.message) || '读取失败';
                toast((res && res.message) || '读取失败', 'danger');
                return;
            }
            S.preview = res;
            if (Array.isArray(res.targetColumns) && res.targetColumns.length) S.targetColumns = res.targetColumns;
            paintSourcePreview();
            // 首次读取源后自动生成映射
            if (!S.mapping.length) autoMap(false);
            el.srcStatus.textContent = `已读取 ${res.total === null || res.total === undefined ? '未知' : res.total} 行 · ${res.columns.length} 列`
                + (res.encoding && res.encoding !== 'utf-8' ? ` · 已按 ${String(res.encoding).toUpperCase()} 解码` : '');
            footStatus(`源：${res.columns.length} 列 / ${res.total === null || res.total === undefined ? '未知' : res.total} 行`);
            toast('源数据已就绪', 'success');
        } catch (err) {
            if (!alive()) return;
            el.srcStatus.textContent = '读取失败：' + err.message;
            toast('读取失败：' + err.message, 'danger');
        }
    }

    async function readTarget() {
        if (!guardAdmin('读取目标结构')) return;
        syncTargetFromDom();
        if (S.target.kind !== 'db') { toast('目标为文件时无需读取表结构', 'info'); return; }
        if (!S.target.sourceId || !S.target.table) { toast('请选择目标数据源与表', 'warn'); return; }

        el.tgtStatus.textContent = '正在读取表结构...';
        try {
            const res = await api.etl.preview(sourcePayload(), targetPayload());
            if (!alive()) return;
            const tgtCols = res && Array.isArray(res.targetColumns) ? res.targetColumns : [];
            if ((!res || !res.ok) && !tgtCols.length) {
                el.tgtStatus.textContent = (res && res.message) || '读取失败';
                return;
            }
            if (tgtCols.length) S.targetColumns = tgtCols;
            const cols = S.targetColumns || [];
            el.tgtPreview.innerHTML = cols.length
                ? `<div class="etl-col-chips etl-mt-2">${cols.map(c =>
                    `<span class="etl-col-chip mono">${esc(c.name)} <span class="muted">${esc(c.type || '')}</span>${c.key === 'PRI' ? ' ' + tag('PK', 'accent') : ''}</span>`).join('')}</div>`
                : '<div class="empty">未读取到目标表结构</div>';
            el.tgtStatus.textContent = `目标表 ${S.target.table} · ${cols.length} 列`;
            autoMap(false);
        } catch (err) {
            if (!alive()) return;
            el.tgtStatus.textContent = '读取失败：' + err.message;
        }
    }

    function sourcePayload() {
        const s = S.source;
        if (s.kind === 'db') {
            return {
                kind: 'db', sourceId: s.sourceId,
                sql: s.mode === 'sql' ? s.sql : '',
                table: s.mode === 'sql' ? '' : s.table,
                columns: s.mode === 'sql' ? '' : s.columns,
                where: s.mode === 'sql' ? '' : s.where
            };
        }
        if (s.kind === 'file') {
            return { kind: 'file', filePath: s.filePath, format: s.format, hasHeader: s.hasHeader };
        }
        return { kind: 'text', content: s.content, format: s.format || 'csv', hasHeader: s.hasHeader, delimiter: s.delimiter || undefined };
    }

    function targetPayload() {
        const t = S.target;
        if (t.kind !== 'db') return null;
        return { kind: 'db', sourceId: t.sourceId, table: t.table };
    }

    /* ---- 字段映射 ---- */
    const sampleValueOf = name => {
        if (!S.preview || !S.preview.sample) return '';
        const row = S.preview.sample.find(r => r[name] !== null && r[name] !== undefined && String(r[name]) !== '');
        const v = row ? row[name] : null;
        if (v === null) return '';
        return (typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 22);
    };

    /** 收集 DOM 上的映射改动（重绘前调用） */
    function collectMapping() {
        if (!el.mapping.querySelector('.etl-map-row')) return;
        const rows = [];
        el.mapping.querySelectorAll('.etl-map-row').forEach(row => {
            const fromEl = row.querySelector('.etl-m-from');
            const trEl = row.querySelector('.etl-m-transform');
            const castEl = row.querySelector('.etl-m-cast');
            const toEl = row.querySelector('.etl-m-to');
            const defEl = row.querySelector('.etl-m-default');
            const transform = trEl ? trEl.value : 'none';
            rows.push({
                from: transform === 'const' ? null : (fromEl ? fromEl.value || null : null),
                to: toEl ? (toEl.value || '') : '',
                transform,
                cast: castEl && castEl.value ? castEl.value : undefined,
                default: defEl && defEl.value !== '' ? defEl.value : undefined
            });
        });
        if (rows.length) S.mapping = rows;
    }

    function autoMap(notify = true) {
        const srcCols = (S.preview && S.preview.columns) || [];
        if (!srcCols.length) { if (notify) toast('请先读取源数据', 'warn'); return; }
        const normalize = s => String(s || '').toLowerCase().replace(/[_\s-]/g, '');
        const tgtCols = S.target.kind === 'db' ? S.targetColumns : null;
        // 库目标：按列名匹配（匹配不上的留空由用户指定）；文件目标：同名输出
        S.mapping = srcCols.map(col => {
            const hit = (tgtCols || []).find(c => normalize(c.name) === normalize(col.name));
            const entry = {
                from: col.name,
                to: tgtCols ? (hit ? hit.name : '') : col.name,
                transform: suggestTransform(col.type),
                cast: undefined,
                default: undefined
            };
            const c = compat(entry);
            if (c.level === 'cast' && c.suggest) entry.cast = c.suggest;
            return entry;
        });
        paintMapping();
        if (notify) toast('已按列名自动匹配', 'success');
    }

    /** 目标名清单（库目标取表结构；文件目标取当前映射中的输出列） */
    function targetNames() {
        if (S.target.kind === 'db') return (S.targetColumns || []).map(c => c.name);
        return [...new Set(S.mapping.map(m => m.to).filter(Boolean))];
    }

    /** 依源字段类型给出建议转换（整数/数值/日期自动带转，便于跨库类型差异） */
    const suggestTransform = type => {
        if (type === 'integer') return 'integer';
        if (type === 'number') return 'number';
        if (type === 'datetime') return 'date';
        return 'none';
    };

    function paintMapping() {
        const srcCols = (S.preview && S.preview.columns) || [];
        if (!srcCols.length) {
            el.mapping.innerHTML = '<div class="empty">请先在第 ① 步「读取并预览」源数据</div>';
            return;
        }
        const isDbTarget = S.target.kind === 'db';
        const dbTargets = targetNames();
        const srcTypeOf = name => (srcCols.find(c => c.name === name) || {}).type || 'string';

        el.mapping.innerHTML = S.mapping.map((m, idx) => {
            const isConst = m.transform === 'const';
            const c = compat(m);
            const rowCls = c.level === 'risk' ? ' compat-risk'
                : (c.level === 'cast' && !m.cast) ? ' compat-cast' : '';
            const fromOptions = srcCols.map(col =>
                `<option value="${esc(col.name)}"${!isConst && col.name === m.from ? ' selected' : ''}>${esc(col.name)}</option>`).join('');
            const toControl = isDbTarget
                ? `<select class="select etl-m-to">
                       <option value="">（不写入）</option>
                       ${dbTargets.map(n => `<option value="${esc(n)}"${n === m.to ? ' selected' : ''}>${esc(n)}</option>`).join('')}
                       ${m.to && !dbTargets.includes(m.to) ? `<option value="${esc(m.to)}" selected>${esc(m.to)}（表中无此列）</option>` : ''}
                   </select>`
                : `<input class="input mono etl-m-to" value="${esc(m.to || '')}" placeholder="输出列名">`;
            const castTitle = c.level === 'cast' && !m.cast
                ? `源为文本、目标为 ${c.tgtType}：建议选择「${(CASTS.find(x => x.value === c.suggest) || {}).label || '转文本'}」，脏值将写 NULL`
                : '目标列类型与源格式不一致时可在此手动修正';
            const castControl = isDbTarget
                ? `<select class="select etl-m-cast" title="${esc(castTitle)}">
                       ${CASTS.map(x => `<option value="${x.value}"${(m.cast || '') === x.value ? ' selected' : ''}>${x.label}</option>`).join('')}
                   </select>`
                : '<span class="muted etl-fs-11">文件目标无需</span>';
            const compatMark = c.level === 'risk' ? status('danger', '不兼容')
                : c.level === 'cast' && !m.cast ? status('warn', '需转换') : '';

            return `
            <div class="etl-map-row${rowCls}" data-idx="${idx}">
                <div class="etl-map-cell">
                    ${isConst
                    ? tag('常量', 'accent')
                    : `<select class="select etl-m-from">${fromOptions}</select>
                           ${typeTag(srcTypeOf(m.from))}
                           <span class="muted mono etl-map-sample" title="${esc(sampleValueOf(m.from))}">${esc(sampleValueOf(m.from))}</span>`}
                </div>
                <div class="etl-map-cell">
                    <select class="select etl-m-transform">
                        ${TRANSFORMS.map(t => `<option value="${t.value}"${t.value === m.transform ? ' selected' : ''}>${esc(t.label)}</option>`).join('')}
                    </select>
                </div>
                <div class="etl-map-cell">
                    ${castControl}
                    ${compatMark}
                </div>
                <div class="etl-map-cell">
                    ${toControl}
                    ${isDbTarget && c.tgtType ? `<span class="muted mono etl-ttype" title="目标列类型">${esc(c.tgtType)}</span>` : ''}
                    <input class="input mono etl-m-default" value="${esc(m.default === undefined || m.default === null ? '' : m.default)}"
                           placeholder="${isConst ? '固定值' : '默认值(可空)'}">
                </div>
                <div class="etl-map-cell etl-map-ops">
                    <button type="button" class="btn-link danger etl-m-del" title="删除该映射" aria-label="删除该映射">×</button>
                </div>
            </div>`;
        }).join('');

        const mapped = S.mapping.filter(m => m.to).length;
        el.mapStatus.textContent = `${mapped} / ${S.mapping.length} 个字段已映射`;
        const warn = [];
        if (!mapped) warn.push('尚未映射任何字段');
        if (isDbTarget) {
            S.mapping.filter(m => m.to).forEach(m => {
                if (dbTargets.length && !dbTargets.includes(m.to)) warn.push(`目标表可能不存在列「${m.to}」`);
            });
            const used = S.mapping.filter(m => m.to).map(m => m.to);
            const dup = [...new Set(used.filter((v, i) => used.indexOf(v) !== i))];
            if (dup.length) warn.push('目标列重复映射：' + dup.join('、'));
            // 类型一致性汇总
            const casts = [];
            const risks = [];
            S.mapping.filter(m => m.to).forEach(m => {
                const cc = compat(m);
                if (cc.level === 'cast' && !m.cast) casts.push(`${m.from} → ${m.to}(${cc.tgtType})`);
                if (cc.level === 'risk') risks.push(`${m.from} → ${m.to}(${cc.tgtType})`);
            });
            if (casts.length) warn.push(`类型不一致（建议在「类型强转」列选择转换，脏值将写 NULL）：${casts.join('、')}`);
            if (risks.length) warn.push(`类型不兼容（写入可能报错，请调整映射）：${risks.join('、')}`);
        }
        putNotice(el.mapWarn, 'warn', warn.length ? warn.map(esc).join('<br>') : '');
    }

    /* ---- 试运行 / 执行 ---- */
    const isDbTarget = () => S.target.kind === 'db';

    function buildTask() {
        syncSourceFromDom();
        syncTargetFromDom();
        collectMapping();
        return {
            name: S.taskName || null,
            source: sourcePayload(),
            target: isDbTarget()
                ? { kind: 'db', sourceId: S.target.sourceId, table: S.target.table, mode: S.target.mode, keyColumns: (S.target.keyColumns || '').split(',').map(s => s.trim()).filter(Boolean) }
                : { kind: 'file', format: S.target.format, filePath: S.target.filePath },
            mapping: S.mapping.filter(m => m.to),
            options: {
                limit: S.options.limit,
                batchSize: S.options.batchSize,
                mode: S.target.mode,
                keyColumns: (S.target.keyColumns || '').split(',').map(s => s.trim()).filter(Boolean),
                clearFirst: S.target.clearFirst,
                emptyAsNull: S.options.emptyAsNull,
                stopOnError: S.options.stopOnError
            }
        };
    }

    function paintPlanSummary() {
        const srcCols = (S.preview && S.preview.columns) || [];
        const mapped = S.mapping.filter(m => m.to).length;
        const targetDesc = isDbTarget()
            ? `库表 ${S.target.table || '未选'}（${S.target.mode}）`
            : `文件 ${S.target.format.toUpperCase()}${S.target.filePath ? ' · ' + S.target.filePath : '（执行时选择）'}`;
        el.runStatus.textContent = `源 ${srcCols.length} 列 → 目标 ${mapped} 列 · ${targetDesc}`;
    }

    async function dryRun() {
        if (!guardAdmin('试运行')) return;
        const task = buildTask();
        if (!validateBeforeRun(task)) return;
        el.dry.disabled = true;
        const old = el.dry.textContent;
        el.dry.textContent = '校验中...';
        try {
            const res = await api.etl.run({ ...task, options: { ...task.options, dryRun: true } });
            if (!alive()) return;
            if (res && res.ok && res.dryRun) {
                const plannedText = res.plannedRows === null || res.plannedRows === undefined
                    ? '全部源数据（不限行数）'
                    : `${esc(res.plannedRows)} 行 / ${esc(res.plannedBatches)} 批`;
                const lines = [
                    `<strong>试运行通过</strong>：计划处理 ${plannedText} · 目标 ${res.targetKind === 'db' ? esc(res.targetTable) : esc(res.filePath || '文件')}${res.modeLabel ? '（' + esc(res.modeLabel) + '）' : ''}`,
                    res.sampleSql ? `<span class="mono etl-fs-12">${esc(res.sampleSql)}</span>` : '',
                    res.sampleText ? `<span class="mono etl-fs-12">${esc(res.sampleText)}</span>` : ''
                ].filter(Boolean);
                putNotice(el.result, 'success', lines.join('<br>'));
                if ((res.warnings || []).length) notice(el.result, { tone: 'warn', html: res.warnings.map(esc).join('<br>') });
                toast('试运行通过', 'success');
            } else {
                putNotice(el.result, 'danger', esc((res && res.message) || '试运行失败'));
                toast((res && res.message) || '试运行失败', 'danger');
            }
        } catch (err) {
            if (!alive()) return;
            putNotice(el.result, 'danger', esc(err.message));
        } finally {
            el.dry.disabled = false;
            el.dry.textContent = old;
        }
    }

    function validateBeforeRun(task) {
        if (!(S.preview && S.preview.columns.length)) { toast('请先在第 ① 步读取源数据', 'warn'); goStep(1); return false; }
        if (!task.mapping.length) { toast('请在第 ③ 步配置字段映射', 'warn'); goStep(3); return false; }
        if (task.target.kind === 'db') {
            if (!task.target.sourceId || !task.target.table) { toast('请在第 ② 步选择目标数据源与表', 'warn'); goStep(2); return false; }
        } else if (!task.target.filePath) {
            toast('请在第 ② 步选择输出文件位置（或执行时再选）', 'info');
        }
        return true;
    }

    async function runTask() {
        if (S.running) return;
        if (!guardAdmin('执行数据同步')) return;
        const task = buildTask();
        if (!validateBeforeRun(task)) return;
        if (task.options.clearFirst && !await ask({
            title: '清空目标表',
            message: `确认先清空目标表「${task.target.table}」再写入？该操作不可恢复！`,
            detail: `目标：${task.target.sourceId} / ${task.target.table}`,
            danger: true, confirmText: '确认清空'
        })) return;

        S.running = true;
        el.run.disabled = true;
        el.run.textContent = '执行中...';
        show(el.progress, true);
        el.progressFill.style.transform = 'scaleX(0.02)';
        el.progressText.textContent = '正在启动任务...';
        el.result.innerHTML = '';

        try {
            const res = await api.etl.run(task);
            if (!alive()) return;
            paintRunResult(res);
        } catch (err) {
            if (!alive()) return;
            putNotice(el.result, 'danger', esc(err.message));
        } finally {
            S.running = false;
            el.run.disabled = false;
            el.run.textContent = '开始执行';
            show(el.progress, false);
        }
    }

    function paintRunResult(res) {
        if (res && res.canceled) { el.runStatus.textContent = '已取消'; return; }
        // V2 任务化路径：后端立即返回 { ok:true, async:true, runId }
        if (res && res.ok && res.async && res.runId) {
            putNotice(el.result, 'info',
                `任务已提交（runId <span class="mono">${esc(res.runId)}</span>），已转入后台执行。<br>请到「数据库运维 → ETL 看板」查看实时进度与执行历史。`);
            el.runStatus.textContent = '任务已提交，后台执行中';
            toast('任务已提交，请到 ETL 看板查看进度', 'success');
            return;
        }
        if (!res || (!res.ok && !res.partial)) {
            putNotice(el.result, 'danger', esc((res && res.message) || '执行失败'));
            toast((res && res.message) || '执行失败', 'danger');
            return;
        }
        const ok = !!res.ok;
        const lines = [
            `${ok ? '同步完成' : '部分成功'}：读取 <strong>${esc(res.read)}</strong> 行 → 写入 <strong>${esc(res.written)}</strong> 行，失败 ${esc(res.failed)} 行 · ${esc(res.batches)} 批 · 耗时 ${esc(res.durationMs)} ms`,
            res.filePath ? `<span class="mono etl-fs-12">${esc(res.filePath)}</span>` : ''
        ].filter(Boolean);
        putNotice(el.result, ok ? 'success' : 'warn', lines.join('<br>'));
        if ((res.errors || []).length) {
            const wrap = document.createElement('div');
            wrap.className = 'table-wrap etl-mt-2';
            wrap.innerHTML = `<table class="table"><thead><tr><th>批次</th><th>行数</th><th>失败原因</th></tr></thead>
                <tbody>${res.errors.map(e => `<tr><td class="mono">${esc(e.batch)}</td><td class="mono">${esc(e.rows)}</td><td class="mono etl-fs-12">${esc(e.message)}</td></tr>`).join('')}</tbody></table>`;
            el.result.appendChild(wrap);
        }
        toast(ok ? '同步完成' : '部分批次失败，请查看明细', ok ? 'success' : 'warn');
        runsRes.load();
    }

    /* ---- 任务库 ---- */
    function applyTask(task) {
        if (!task) return;
        S.taskId = task.id || null;
        S.taskName = task.name || null;
        S.source = { ...S.source, ...(task.source || {}) };
        S.target = { ...S.target, ...(task.target || {}) };
        S.mapping = (task.mapping || []).map(m => ({ ...m }));
        S.options = { ...S.options, ...(task.options || {}) };

        // 回填表单
        el.srcKind.value = S.source.kind || 'db';
        paintKindVisibility();
        if (S.source.sourceId) el.srcSource.value = S.source.sourceId;
        el.srcMode.value = S.source.mode || 'table';
        el.srcCols.value = S.source.columns || '';
        el.srcWhere.value = S.source.where || '';
        el.srcSql.value = S.source.sql || '';
        el.hasHeader.checked = S.source.hasHeader !== false;
        el.textFormat.value = S.source.format === 'json' ? 'json' : 'csv';
        el.textContent.value = S.source.content || '';
        if (S.source.filePath) {
            el.fileInfo.innerHTML = `<strong>${esc(S.source.fileName || S.source.filePath)}</strong>`;
            el.fileInfo.dataset.path = S.source.filePath;
        }

        el.tgtKind.value = S.target.kind || 'db';
        if (S.target.sourceId) el.tgtSource.value = S.target.sourceId;
        el.tgtMode.value = S.target.mode || 'insert';
        el.keyCols.value = S.target.keyColumns || '';
        el.clearFirst.checked = !!S.target.clearFirst;
        el.tgtFormat.value = S.target.format || 'csv';
        el.tgtPath.value = S.target.filePath || '';
        el.limit.value = Number(S.options.limit) > 0 ? S.options.limit : '';
        el.batch.value = S.options.batchSize || 500;
        el.emptyNull.checked = S.options.emptyAsNull !== false;
        el.stopOnError.value = S.options.stopOnError === false ? 'false' : 'true';
        paintKindVisibility();

        Promise.all([loadTables('source'), loadTables('target')]).then(() => {
            if (!alive()) return;
            if (S.source.table) el.srcTable.setValue(S.source.table);
            if (S.target.table) el.tgtTable.setValue(S.target.table);
            return api.etl.preview(sourcePayload(), targetPayload());
        }).then(res => {
            if (!alive() || !res || !res.ok) return;
            S.preview = res;
            if (Array.isArray(res.targetColumns)) S.targetColumns = res.targetColumns;
            paintSourcePreview();
        }).catch(() => { /* 任务可能引用已删除的数据源，静默 */ });

        footStatus(`已加载任务「${task.name}」`);
        toast(`已加载任务「${task.name}」`, 'success');
    }

    async function saveTask() {
        if (!guardAdmin('保存同步任务')) return;
        syncSourceFromDom();
        syncTargetFromDom();
        collectMapping();
        const name = await prompt({ title: '保存同步任务', label: '任务名称', value: S.taskName || '未命名同步任务', placeholder: '输入任务名称' });
        if (!name) return;
        const task = buildTask();
        task.name = name;
        task.id = S.taskId || undefined;
        const res = await api.etl.tasks.save(task);
        if (!alive()) return;
        if (res && res.ok) {
            S.taskId = res.task.id;
            S.taskName = res.task.name;
            toast('任务已保存', 'success');
            await taskRes.load();
            if (!alive()) return;
            el.taskList.value = res.task.id;
        } else {
            toast((res && res.message) || '保存失败', 'danger');
        }
    }

    /* ---- 事件绑定（全部经 scope，卸载自动解绑）---- */
    el.steps.forEach(node => scope.on(node, 'click', () => {
        syncSourceFromDom(); syncTargetFromDom();
        goStep(Number(node.dataset.step));
    }));
    scope.on(el.prev, 'click', () => goStep(S.step - 1));
    scope.on(el.next, 'click', () => {
        syncSourceFromDom(); syncTargetFromDom();
        if (S.step === 1 && !S.preview) toast('建议先「读取并预览」源数据', 'info');
        goStep(S.step + 1);
    });

    /* 源配置 */
    scope.on(el.srcKind, 'change', paintKindVisibility);
    scope.on(el.srcMode, 'change', paintKindVisibility);
    scope.on(el.srcSource, 'change', () => { S.source.sourceId = el.srcSource.value; S.source.table = ''; loadTables('source'); });
    scope.on(el.hasHeader, 'change', () => { S.source.hasHeader = el.hasHeader.checked; });
    scope.on(el.pickFile, 'click', async () => {
        const res = await api.etl.pickFile('open');
        if (!alive()) return;
        if (!res || !res.ok) { if (res && !res.canceled) toast(res.message, 'warn'); return; }
        S.source.filePath = res.filePath;
        S.source.fileName = res.fileName;
        if (res.format) S.source.format = res.format;
        el.fileInfo.innerHTML = `<strong>${esc(res.fileName)}</strong> · ${esc((res.format || '').toUpperCase())}`;
        el.fileInfo.dataset.path = res.filePath;
        toast('已选择源文件，点「读取并预览」解析', 'success');
    });
    scope.on(el.loadSource, 'click', readSource);

    /* 目标配置 */
    scope.on(el.tgtKind, 'change', paintKindVisibility);
    scope.on(el.tgtSource, 'change', () => { S.target.sourceId = el.tgtSource.value; S.target.table = ''; S.targetColumns = []; loadTables('target'); });
    scope.on(el.tgtMode, 'change', () => { el.modeHint.textContent = MODE_HINT[el.tgtMode.value] || ''; });
    scope.on(el.pickSave, 'click', async () => {
        const res = await api.etl.pickFile('save');
        if (!alive()) return;
        if (!res || !res.ok) { if (res && !res.canceled) toast(res.message, 'warn'); return; }
        S.target.filePath = res.filePath;
        el.tgtPath.value = res.filePath;
        const ext = (res.fileName.split('.').pop() || '').toLowerCase();
        if (['csv', 'json', 'sql', 'xlsx'].includes(ext)) el.tgtFormat.value = ext;
        toast('已选择输出文件', 'success');
    });
    scope.on(el.loadTarget, 'click', readTarget);

    /* 映射操作 */
    scope.on(el.autoMapBtn, 'click', () => autoMap(true));
    scope.on(el.addMap, 'click', () => {
        collectMapping();
        S.mapping.push({ from: (S.preview && S.preview.columns[0] || {}).name || null, to: '', transform: 'none' });
        paintMapping();
    });
    scope.on(el.addConst, 'click', () => {
        collectMapping();
        S.mapping.push({ from: null, to: '', transform: 'const', default: '' });
        paintMapping();
    });
    scope.on(el.mapping, 'change', e => {
        const row = e.target.closest('.etl-map-row');
        if (!row) return;
        // 切换为常量时需重绘（源列下拉 ↔ 常量标记）
        const repaint = e.target.classList.contains('etl-m-transform')
            || e.target.classList.contains('etl-m-to')
            || e.target.classList.contains('etl-m-cast');
        collectMapping();
        if (repaint) paintMapping();
    });
    scope.on(el.mapping, 'input', e => {
        if (e.target.classList.contains('etl-m-default')) collectMapping();
    });
    scope.delegate(el.mapping, 'click', '.etl-m-del', (e, btn) => {
        const row = btn.closest('.etl-map-row');
        collectMapping();
        S.mapping.splice(Number(row.dataset.idx), 1);
        paintMapping();
    });

    /* 执行 */
    scope.on(el.dry, 'click', dryRun);
    scope.on(el.run, 'click', runTask);
    scope.on(el.runsToggle, 'click', () => {
        const showing = !el.runsPanel.classList.contains('etl-hide');
        show(el.runsPanel, !showing);
        if (!showing) runsRes.load();
    });

    /* 任务库 */
    scope.on(el.taskList, 'change', () => {
        const task = tasks.find(t => t.id === el.taskList.value);
        if (task) applyTask(task);
    });
    scope.on(el.taskSave, 'click', saveTask);
    scope.on(el.taskDel, 'click', async () => {
        const id = el.taskList.value;
        if (!id) { toast('请先选择要删除的任务', 'warn'); return; }
        if (!guardAdmin('删除同步任务')) return;
        const task = tasks.find(t => t.id === id);
        if (!await ask({
            title: '删除同步任务',
            message: `确认删除任务「${task ? task.name : id}」？`,
            danger: true, confirmText: '删除'
        })) return;
        const res = await api.etl.tasks.remove(id);
        if (!alive()) return;
        if (res && res.ok) {
            toast('任务已删除', 'success');
            S.taskId = null;
            S.taskName = null;
            await taskRes.load();
        } else {
            toast((res && res.message) || '删除失败', 'danger');
        }
    });

    /* 进度订阅：仅一次；卸载时退订，避免切页后仍写已移除的 DOM */
    if (typeof api.onDataProgress === 'function') {
        unsubProgress = api.onDataProgress(payload => {
            if (!alive() || !payload || S.running === false) return;
            const { read = 0, written = 0, message } = payload;
            el.progressText.textContent = `${message || ''} · 已读取 ${read} 行 · 已写入 ${written} 行`;
            if (payload.phase === 'done') {
                el.progressFill.style.transform = 'scaleX(1)';
            } else {
                // 不限行数时用源总行数估算进度；总数未知则停在 98% 直到 done
                const limit = Number(S.options.limit) || Number(S.preview && S.preview.total) || 0;
                const percent = limit ? Math.min(98, Math.max(2, Math.round((read / limit) * 100))) : 98;
                el.progressFill.style.transform = `scaleX(${percent / 100})`;
            }
        });
        if (typeof unsubProgress === 'function') scope.defer(unsubProgress);
    }

    /* 触发加载（不 await，避免与桩里未 resolve 的 loader 死锁） */
    srcRes.load();
    taskRes.load();
    paintKindVisibility();
    goStep(1);
    applyReadonly(root);

    return () => scope.dispose();
}
