/**
 * 数据集成（ETL）引擎 · 类 Kettle 的库对库 / 文件对库 / 库对文件同步
 * ------------------------------------------------------------------
 * 统一模型：
 *   源（source）× 目标（target）× 字段映射（mapping） = 一次同步任务
 *
 *   源：数据库表 / 自定义查询 / CSV|TSV / JSON / SQL(INSERT 脚本) / Excel / 剪贴文本
 *   目标：数据库表（insert / upsert / replace，可跨库跨类型）/ 文件（导出）
 *
 * 组合即场景：
 *   库 → 文件   = 数据导出
 *   文件 → 库   = 数据导入
 *   库 → 库     = 库间同步 / 迁移
 *   文件 → 文件 = 格式转换
 *
 * 执行特征：
 *   - 源端分批读取、目标端分批写入，两端都不把全量数据驻留内存
 *   - 字段映射在中间统一转换（直传 / 常量 / 裁剪 / 大小写 / 类型转换 / 空值默认）
 *   - 支持试运行（dryRun）：只看计划与样例语句，不落库
 *   - 进度通过 onProgress 回调实时上报（主进程转发到 data:progress 推送通道）
 *
 * 安全：
 *   - 标识符（表/列名）走白名单正则；写入一律参数化绑定，杜绝 SQL 注入
 *   - UPSERT / REPLACE 仅对支持该语法的目标库开放
 *   - 「清空目标表」必须显式开启，且执行前写审计
 *   - xlsx 为可选依赖，缺失返回安装提示（与 dbAdapters 一致的懒加载策略）
 */
const fs = require('fs');
const path = require('path');
const dbAdapters = require('./dbAdapters');

/* ---------------- 进程环境自适应依赖（主进程 vs utilityProcess worker） ----------------
 * 本文件被两种环境复用：
 *   1. 主进程：完整能力（store 读写 / 审计 / 会话 / 文件对话框）
 *   2. ETL worker 进程（src/main/etl/worker.js）：只执行数据搬运——连接信息由主进程
 *      resolveTask() 展开后注入 task.source._resolvedDb / task.target._resolvedDb，
 *      因此 worker 路径不会触达 store / audit / auth / dialog 的任何代码。
 * 顶层 require('./store') 在 worker 内会因缺少 electron.app 而抛错，故改为懒加载：
 * 首次调用 store()/audit()/auth() 时才加载；worker 环境下加载失败直接返回空实现。
 */
const lazy = (loader, fallback) => {
    let mod = null;
    let tried = false;
    return () => {
        if (!tried) {
            tried = true;
            try { mod = loader(); } catch (e) { mod = null; }
        }
        return mod || fallback;
    };
};

const getStore = lazy(() => require('./store'), null);
const getAudit = lazy(() => require('./auditLogger'), null);
const getAuth = lazy(() => require('./auth'), null);

/** store 安全取值：worker 环境返回 null（调用方已通过 _resolvedDb 绕开） */
const safeStore = () => getStore();
const safeAudit = () => getAudit();

/** 源端分批读取大小 */
const READ_BATCH = 1000;
/** 目标端单批写入行数 */
const WRITE_BATCH_MYSQL = 500;
const WRITE_BATCH_ORACLE = 1000;   // executeMany 数组绑定，无多行 VALUES 的尺寸顾虑
/** 用户可自定义的每批行数上限（留空时用上面的方言默认值） */
const MAX_WRITE_BATCH = 50000;
/** options.limit 传 0 表示不限行数；未传时用默认值 */
const DEFAULT_LIMIT = 50000;
/** 预览样例行数 */
const SAMPLE_ROWS = 20;
/** 导入文件大小上限（MB） */
const MAX_FILE_MB = 50;
/** 错误明细最多返回条数 */
const MAX_ERROR_DETAIL = 30;
/** 执行记录保留条数 */
const RUN_HISTORY_LIMIT = 50;

const operator = () => {
    const authMod = getAuth();
    return (authMod && authMod.getSession && authMod.getSession() || {}).username || '-';
};
const now = () => {
    const s = safeStore();
    return s ? s.nowText() : new Date().toISOString().replace('T', ' ').slice(0, 19);
};
const log = (detail, result = 'success') => {
    const a = safeAudit();
    if (a) a.write({ type: '操作', user: operator(), detail, result });
};

/** 标识符白名单：字母数字 _ $ . */
const IDENT = /^[A-Za-z0-9_$.]+$/;
/** 只读语句前缀 */
const READONLY_PREFIX = /^\s*(select|show|desc|describe|explain|with)\b/i;
/** Oracle 分页辅助列 */
const ROWNUM_ALIAS = 'sg_rn';

const FILE_FORMATS = ['csv', 'json', 'sql', 'xlsx'];
const SOURCE_KINDS = ['db', 'file', 'text'];
const TARGET_KINDS = ['db', 'file'];
const XLSX_HINT = '未安装 xlsx 依赖，请先执行：npm install xlsx';

/** 写入模式说明（界面与返回体共用） */
const MODE_LABEL = { insert: '追加', upsert: '更新插入', replace: '替换' };

/* ------------------------------------------------------------------
 * 通用工具
 * ------------------------------------------------------------------ */

function electronDialog() {
    try {
        // eslint-disable-next-line global-require
        return require('electron').dialog || null;
    } catch (err) {
        return null;
    }
}

function loadXlsx() {
    try {
        // eslint-disable-next-line global-require
        return require('xlsx');
    } catch (err) {
        return null;
    }
}

const EXT_FILTERS = {
    csv: [{ name: 'CSV 文件', extensions: ['csv', 'txt'] }],
    json: [{ name: 'JSON 文件', extensions: ['json'] }],
    sql: [{ name: 'SQL 脚本', extensions: ['sql'] }],
    xlsx: [{ name: 'Excel 工作簿', extensions: ['xlsx', 'xls'] }]
};

function pickSource(sourceId, label = '数据源') {
    const s = safeStore();
    const source = s ? s.find('dbSources', sourceId) : null;
    if (!source) return { error: `${label}不存在` };
    if (source.enabled === false) return { error: `${label}「${source.name}」已停用，请先在「数据库配置」中启用` };
    if (!source.host || !source.user) {
        return { error: `${label}「${source.name}」未配置连接信息，请先在「数据库运维 → 数据库配置」中完成配置` };
    }
    return { source };
}

const parseColumnList = text => String(text || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

/** 按数据库方言生成分页语句 */
function paginate(type, baseSql, offset, size) {
    if (type === 'mysql' || type === 'postgres') return `${baseSql} LIMIT ${size} OFFSET ${offset}`;
    if (type === 'oracle') {
        const end = offset + size;
        return `SELECT * FROM (SELECT sg_t.*, ROWNUM ${ROWNUM_ALIAS} FROM (${baseSql}) sg_t WHERE ROWNUM <= ${end}) WHERE ${ROWNUM_ALIAS} > ${offset}`;
    }
    throw new Error(dbAdapters.DEP_HINT[type] || `暂不支持的数据库类型：${type}`);
}

/** 剔除 Oracle 分页带出的辅助列 */
function stripRowNum(res) {
    if (!res || !Array.isArray(res.columns)) return res;
    const keep = res.columns.filter(c => String(c).toLowerCase() !== ROWNUM_ALIAS);
    if (keep.length === res.columns.length) return res;
    const rows = (res.rows || []).map(r => {
        const o = { ...r };
        delete o[ROWNUM_ALIAS];
        delete o[ROWNUM_ALIAS.toUpperCase()];
        return o;
    });
    return { ...res, columns: keep, rows };
}

/**
 * 键集分页（Keyset / Seek pagination）
 * ------------------------------------------------------------------
 * 相比 OFFSET 分页，深翻页不退化（无需数据库扫描全部前置行）。
 * 返回 { sql, lastKey } 供下一批使用。
 *
 * @param {string} type   数据库方言 mysql | postgres | oracle
 * @param {string} baseSql  已经带 ORDER BY 的基础 SQL
 * @param {string[]} keyCols  排序/唯一列名数组（至少 1 个，末尾须含主键保证唯一）
 * @param {any[]}   lastVals  上一批最后一行的 key 值（首批传 null）
 * @param {number}  size      每批行数
 * @returns {{ sql: string }}
 */
function paginateKeyset(type, baseSql, keyCols, lastVals, size) {
    if (!lastVals || lastVals.length === 0) {
        // 首批：直接 LIMIT/FETCH
        if (type === 'oracle') {
            return { sql: `SELECT * FROM (${baseSql}) WHERE ROWNUM <= ${size}` };
        }
        return { sql: `${baseSql} LIMIT ${size}` };
    }

    // 续批：WHERE (k1, k2, ...) > (v1, v2, ...) — 行值比较（MySQL/PG/Oracle 均支持）
    const cols = keyCols.map(c => `${c}`).join(', ');
    const vals = lastVals.map(v => sqlLiteral(v)).join(', ');
    const seekCond = `(${cols}) > (${vals})`;

    // 把基础 SQL 包一层，注入条件
    const inner = baseSql.replace(/\bORDER\s+BY\b/i, (m, offset, s) => {
        // 在 ORDER BY 之前插入 WHERE / AND
        const before = s.slice(0, offset).toUpperCase();
        const hasWhere = /\bWHERE\b/.test(before);
        return (hasWhere ? ` AND ${seekCond} ` : ` WHERE ${seekCond} `) + m;
    });

    if (type === 'oracle') {
        return { sql: `SELECT * FROM (${inner}) WHERE ROWNUM <= ${size}` };
    }
    return { sql: `${inner} LIMIT ${size}` };
}

/**
 * 检测 baseSql 是否已包含 ORDER BY 且有可用的 keyCols；
 * 若满足则返回 keyCols 数组，否则返回 null（降级到 OFFSET 分页）。
 *
 * @param {string}   baseSql
 * @param {string[]} hint  用户在 options.keysetCols 显式指定的列
 * @param {string[]} tableColumns 目标表或源表已知列名
 * @returns {string[] | null}
 */
function detectKeysetCols(baseSql, hint, tableColumns) {
    if (hint && hint.length) return hint;
    // 自动：从 ORDER BY 子句提取首列（仅取列名，不含 ASC/DESC）
    const m = /ORDER\s+BY\s+([\w$., ]+?)(?:\s+ASC|\s+DESC)?(?:\s*,|\s*$)/i.exec(baseSql);
    if (!m) return null;
    const col = m[1].trim().split(/\s+/)[0].replace(/^["'`]|["'`]$/g, '');
    return col ? [col] : null;
}

/* ------------------------------------------------------------------
 * 文件解析（CSV / JSON / INSERT 脚本 / Excel）
 * ------------------------------------------------------------------ */

function detectDelimiter(text) {
    const line = String(text || '').split(/\r?\n/).find(l => l.trim()) || '';
    const candidates = [',', ';', '\t', '|'];
    let best = ',';
    let bestCount = 0;
    candidates.forEach(c => {
        const count = line.split(c).length - 1;
        if (count > bestCount) { bestCount = count; best = c; }
    });
    return best;
}

/** CSV / TSV 解析（引号包裹、"" 转义、CRLF、字段内换行） */
function parseDelimited(text, { delimiter, hasHeader = true } = {}) {
    const sep = delimiter || detectDelimiter(text);
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    let i = 0;

    const pushCell = () => { row.push(cell); cell = ''; };
    const pushRow = () => { pushCell(); rows.push(row); row = []; };

    while (i < text.length) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"') {
                if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
                quoted = false; i++; continue;
            }
            cell += ch; i++; continue;
        }
        if (ch === '"' && cell === '') { quoted = true; i++; continue; }
        if (ch === sep) { pushCell(); i++; continue; }
        if (ch === '\r') { pushRow(); i += (text[i + 1] === '\n' ? 2 : 1); continue; }
        if (ch === '\n') { pushRow(); i++; continue; }
        cell += ch; i++;
    }
    if (cell !== '' || row.length) pushRow();

    const raw = rows.filter(r => r.some(v => String(v).trim() !== ''));
    if (!raw.length) return { columns: [], rows: [], warnings: ['文件内容为空'] };

    const headerRow = hasHeader ? raw.shift() : raw[0].map((_, idx) => `col${idx + 1}`);
    const columns = headerRow.map((h, idx) => String(h || `col${idx + 1}`).trim() || `col${idx + 1}`);

    const warnings = [];
    const records = raw.map((r, idx) => {
        if (r.length !== columns.length) {
            warnings.push(`第 ${idx + 2} 行字段数 ${r.length} 与表头 ${columns.length} 列不一致（多余忽略 / 缺失补空）`);
        }
        const obj = {};
        columns.forEach((c, ci) => { obj[c] = r[ci] === undefined ? null : r[ci]; });
        return obj;
    });
    return { columns, rows: records, delimiter: sep, warnings };
}

function parseJson(text) {
    let data;
    try {
        data = JSON.parse(text);
    } catch (err) {
        return { error: `JSON 解析失败：${err.message}` };
    }
    let list = data;
    if (!Array.isArray(list) && data && typeof data === 'object') {
        list = data.data || data.rows || data.records || null;
    }
    if (!Array.isArray(list)) return { error: 'JSON 需为对象数组，或包含 data / rows / records 数组字段' };
    if (!list.length) return { columns: [], rows: [], warnings: ['文件内容为空'] };
    const columns = [...new Set(list.flatMap(item => (item && typeof item === 'object' ? Object.keys(item) : [])))];
    return { columns, rows: list, warnings: [] };
}

/** 拆分 VALUES 后的多个元组（按顶层逗号切分，括号与引号内不切） */
function splitTuples(text) {
    const out = [];
    let depth = 0;
    let quoted = false;
    let buf = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            buf += ch;
            if (ch === "'") {
                if (text[i + 1] === "'") { buf += "'"; i++; } else quoted = false;
            }
            continue;
        }
        if (ch === "'") { quoted = true; buf += ch; continue; }
        if (ch === '(') { depth++; buf += ch; continue; }
        if (ch === ')') { depth--; buf += ch; continue; }
        if (ch === ',' && depth === 0) { out.push(buf.trim()); buf = ''; continue; }
        buf += ch;
    }
    if (buf.trim()) out.push(buf.trim());
    return out.filter(t => t.startsWith('(')).map(t => t.replace(/^\(/, '').replace(/\)$/, ''));
}

/** 拆分元组内的各个值 */
function splitValues(text) {
    const out = [];
    let quoted = false;
    let buf = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            buf += ch;
            if (ch === "'") {
                if (text[i + 1] === "'") { buf += "'"; i++; } else quoted = false;
            }
            continue;
        }
        if (ch === "'") { quoted = true; buf += ch; continue; }
        if (ch === ',') { out.push(buf.trim()); buf = ''; continue; }
        buf += ch;
    }
    out.push(buf.trim());
    return out;
}

const literalToValue = tok => {
    const s = String(tok).trim();
    if (!s || /^null$/i.test(s)) return null;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
    if (/^".*"$/.test(s)) return JSON.parse(s);
    return s;
};

/**
 * 解析 INSERT 脚本
 * 必须按引号状态扫描语句边界 —— 正则会在字符串里的分号（'x;y'）处误截断导致丢数据
 */
function parseSqlInserts(text) {
    const headRe = /insert\s+(?:ignore\s+)?into\s+/gi;
    const statements = [];
    let match;

    while ((match = headRe.exec(text)) !== null) {
        const bodyStart = match.index + match[0].length;
        let i = bodyStart;
        let quoted = false;
        let end = text.length;
        while (i < text.length) {
            const ch = text[i];
            if (quoted) {
                if (ch === "'") {
                    if (text[i + 1] === "'") i++; else quoted = false;
                }
                i++;
                continue;
            }
            if (ch === "'") { quoted = true; i++; continue; }
            if (ch === ';') { end = i; break; }
            i++;
        }
        statements.push(text.slice(bodyStart, end));
        headRe.lastIndex = end;
    }

    if (!statements.length) return { error: '未从文件中解析出 INSERT 语句' };

    const columns = [];
    const rows = [];
    let table = null;

    statements.forEach(stmt => {
        let pos = 0;
        while (pos < stmt.length && /\s/.test(stmt[pos])) pos++;
        const nameStart = pos;
        while (pos < stmt.length && !/[\s(]/.test(stmt[pos])) pos++;
        if (!table) table = stmt.slice(nameStart, pos).replace(/[`"]/g, '');

        let p = pos;
        while (p < stmt.length && /\s/.test(stmt[p])) p++;
        if (stmt[p] === '(') {
            const close = stmt.indexOf(')', p);
            const colPart = stmt.slice(p + 1, close < 0 ? stmt.length : close);
            if (!columns.length) {
                colPart.split(',').forEach(c => {
                    const name = c.trim().replace(/[`"]/g, '');
                    if (name) columns.push(name);
                });
            }
            p = close < 0 ? stmt.length : close + 1;
        }

        const valuesIdx = stmt.toLowerCase().indexOf('values', p);
        if (valuesIdx < 0) return;
        splitTuples(stmt.slice(valuesIdx + 6)).forEach(tuple => {
            const values = splitValues(tuple).map(literalToValue);
            if (!columns.length) values.forEach((_, i) => columns.push(`col${i + 1}`));
            const obj = {};
            columns.forEach((c, i) => { obj[c] = values[i] === undefined ? null : values[i]; });
            rows.push(obj);
        });
    });

    if (!rows.length) return { error: 'INSERT 语句中未解析出任何数据行' };
    return { columns, rows, table, warnings: [] };
}

const formatOfFile = filePath => {
    const ext = path.extname(String(filePath || '')).toLowerCase().replace('.', '');
    if (ext === 'xls' || ext === 'xlsx') return 'xlsx';
    return FILE_FORMATS.includes(ext) ? ext : 'csv';
};

/** 解析文件 / 文本 → { columns, rows, warnings, format } */
function parseContent(text, format, options = {}) {
    if (format === 'xlsx') {
        const XLSX = loadXlsx();
        if (!XLSX) return { error: XLSX_HINT };
        const book = XLSX.read(text, { type: 'buffer' });
        const sheetName = book.SheetNames[0];
        if (!sheetName) return { error: '工作簿中没有可用的工作表' };
        const rows = XLSX.utils.sheet_to_json(book.Sheets[sheetName], { defval: null });
        if (!rows.length) return { columns: [], rows: [], warnings: ['文件内容为空'] };
        const columns = [...new Set(rows.flatMap(r => Object.keys(r)))];
        return { columns, rows, warnings: [] };
    }
    if (format === 'json') return parseJson(text);
    if (format === 'sql') return parseSqlInserts(text);
    return parseDelimited(text, { hasHeader: options.hasHeader !== false, delimiter: options.delimiter });
}

/** 无 BOM 的 UTF-16LE 特征：ASCII 字符高位 0x00 落在奇数字节 */
function looksLikeUtf16Le(buf) {
    const n = Math.min(buf.length - (buf.length % 2), 4096);
    if (n < 16) return false;
    let evenNull = 0;
    let oddNull = 0;
    for (let i = 0; i < n; i++) {
        if (buf[i] === 0) { if (i % 2) oddNull++; else evenNull++; }
    }
    return oddNull / n > 0.15 && evenNull < oddNull / 4;
}

/** 文本文件解码：BOM 优先（UTF-16/UTF-8），其次严格 UTF-8，再 UTF-16LE 特征，最后回退 GB18030（兼容 GBK/GB2312） */
function decodeTextFile(buf) {
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
        return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le' };
    }
    if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
        return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be' };
    }
    let encoding = 'utf-8';
    let text;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
        // 纯 ASCII 的 UTF-16LE 恰能通过 UTF-8 解码但每两字节一个 NUL，识别后重解
        if (text.indexOf('\u0000') >= 0 && looksLikeUtf16Le(buf)) {
            return { text: new TextDecoder('utf-16le').decode(buf), encoding: 'utf-16le' };
        }
    } catch (e) {
        if (looksLikeUtf16Le(buf)) {
            return { text: new TextDecoder('utf-16le').decode(buf), encoding: 'utf-16le' };
        }
        encoding = 'gb18030';
        text = new TextDecoder('gb18030').decode(buf);
    }
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return { text, encoding };
}

/** 读取文件内容（带大小校验） */
function readFileContent(filePath, format, options = {}) {
    const stat = fs.statSync(filePath);
    const sizeMb = stat.size / 1024 / 1024;
    if (sizeMb > MAX_FILE_MB) {
        return { error: `文件 ${sizeMb.toFixed(1)}MB 超过 ${MAX_FILE_MB}MB 上限，请拆分后再处理` };
    }
    const formatName = format || formatOfFile(filePath);
    if (formatName === 'xlsx') {
        const parsed = parseContent(fs.readFileSync(filePath), formatName, options);
        return parsed.error ? { error: parsed.error } : { ...parsed, format: formatName };
    }
    const { text, encoding } = decodeTextFile(fs.readFileSync(filePath));
    const parsed = parseContent(text, formatName, options);
    return parsed.error ? { error: parsed.error } : { ...parsed, format: formatName, encoding };
}

function inferType(values) {
    const list = values.filter(v => v !== null && v !== undefined && String(v).trim() !== '');
    if (!list.length) return 'empty';
    if (list.every(v => /^-?\d+$/.test(String(v).trim()))) return 'integer';
    if (list.every(v => /^-?\d+(\.\d+)?$/.test(String(v).trim()))) return 'number';
    if (list.every(v => /^(true|false|0|1|yes|no|y|n)$/i.test(String(v).trim()))) return 'boolean';
    if (list.every(v => /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(String(v).trim()))) return 'datetime';
    return 'string';
}

/* ------------------------------------------------------------------
 * 字段映射管线
 * ------------------------------------------------------------------ */

const pad2 = n => String(n).padStart(2, '0');
const formatLocalDate = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

/**
 * 日期归一化：输出 YYYY-MM-DD HH:mm:ss
 *
 * 关键点：像 '2026-09-18' 这种字面量**不能**交给 new Date() 解析 ——
 * JS 会按 UTC 解释纯日期，本地时区（+08:00）下会变成 08:00:00，凭空跑出时差。
 * 因此优先按字面量直接归一，只有其他格式才退回 Date 解析（并用本地时间格式化）。
 */
function normalizeDate(value, fallback) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date && !Number.isNaN(value.getTime())) return formatLocalDate(value);

    const s = String(value).trim();
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(s);
    if (m) {
        return `${m[1]}-${pad2(m[2])}-${pad2(m[3])} ${pad2(m[4] || 0)}:${pad2(m[5] || 0)}:${pad2(m[6] || 0)}`;
    }
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return fallback || null;
    return formatLocalDate(d);
}

/**
 * 单值转换
 * @param {any} value 源值
 * @param {string} transform none|trim|upper|lower|string|number|integer|boolean|date|const
 */
function transformValue(value, transform, fallback) {
    const t = transform || 'none';
    if (t === 'const') return fallback === undefined ? null : fallback;

    let v = value;
    if (v === undefined) v = null;

    switch (t) {
        case 'trim': return v === null ? null : String(v).trim();
        case 'upper': return v === null ? null : String(v).trim().toUpperCase();
        case 'lower': return v === null ? null : String(v).trim().toLowerCase();
        case 'string': return v === null || v === undefined ? null : (typeof v === 'object' ? JSON.stringify(v) : String(v));
        case 'number':
        case 'integer': {
            if (v === null || v === '' || v === undefined) return null;
            const n = t === 'integer' ? parseInt(String(v).replace(/,/g, ''), 10) : Number(String(v).replace(/,/g, ''));
            return Number.isFinite(n) ? n : (fallback !== undefined && fallback !== null && fallback !== '' ? Number(fallback) : null);
        }
        case 'boolean': {
            if (v === null || v === undefined || v === '') return null;
            if (typeof v === 'boolean') return v;
            if (typeof v === 'number') return v !== 0;
            return /^(1|true|yes|y|是|on)$/i.test(String(v).trim());
        }
        case 'date': return normalizeDate(v, fallback);
        default: return v;
    }
}

/**
 * 按映射把源行转换为目标行
 * @param {object} row 源行
 * @param {Array<{from?:string,to?:string,transform?:string,default?:any,cast?:string}>} mapping
 *        cast：目标列类型强转（string/number/integer/boolean/date），用于源格式与目标类型不一致时的手动修正
 * @param {{emptyAsNull?:boolean}} options
 */
const CAST_NAMES = new Set(['string', 'number', 'integer', 'boolean', 'date']);

function applyMapping(row, mapping, options = {}) {
    const emptyAsNull = options.emptyAsNull !== false;
    const out = {};
    (mapping || []).forEach(m => {
        if (!m || !m.to) return;
        const raw = (m.from === null || m.from === undefined || m.from === '')
            ? (m.default === undefined ? null : m.default)
            : (row[m.from] === undefined ? null : row[m.from]);

        let v = transformValue(raw, m.transform, m.default);
        if ((v === null || v === '') && m.default !== undefined && m.default !== null && m.default !== '') {
            v = transformValue(m.default, m.transform === 'const' ? 'none' : m.transform);
        }
        // 类型强转：把值收敛到目标列类型（转换失败按 transformValue 语义写 NULL / 默认值）
        if (m.cast && CAST_NAMES.has(m.cast) && v !== null && v !== undefined) {
            v = transformValue(v, m.cast, m.default);
        }
        if (emptyAsNull && v === '') v = null;
        out[m.to] = v === undefined ? null : v;
    });
    return out;
}

/* ---------------- 类型兼容性检查（试运行告警 / 前端标色共用规则） ---------------- */

/** 数据库列类型字符串 → 类别 */
function classOfDbType(t) {
    const s = String(t || '').toLowerCase();
    if (/bool|^bit$|bit\(/.test(s)) return 'boolean';
    if (/int|number|numeric|decimal|float|double|real|money|serial/.test(s)) return 'number';
    if (/date|time|year/.test(s)) return 'date';
    if (/blob|raw|bytea|binary|image/.test(s)) return 'binary';
    return 'string';
}

/** 推断出的源类型 → 类别 */
const SRC_CLASS = { integer: 'number', number: 'number', datetime: 'date', boolean: 'boolean', string: 'string', empty: null };

/**
 * 兼容性判定：ok（可直接写）/ cast（格式不一致，需强转，给出建议）/ risk（大概率写入失败）
 * @param {string} srcType 源列推断类型（inferType 输出）
 * @param {string} tgtDbType 目标列数据库类型
 * @param {string} transform 已选转换规则
 * @param {string} cast 已选类型强转
 */
function typeCompat(srcType, tgtDbType, transform, cast) {
    const src = SRC_CLASS[srcType];
    const tgt = classOfDbType(tgtDbType);
    if (!src || tgt === 'binary') return { level: 'ok' };
    const effective = CAST_NAMES.has(cast) ? cast
        : ['number', 'integer', 'date', 'boolean', 'string'].includes(transform) ? transform : null;
    const effClass = effective ? SRC_CLASS[effective === 'integer' ? 'integer' : effective] || (effective === 'date' ? 'date' : effective) : null;
    if (src === tgt) return { level: 'ok' };
    // 任何类型 → 文本列：数据库普遍隐式转换
    if (tgt === 'string') return { level: 'ok' };
    if (effClass && effClass === tgt) return { level: 'ok' };
    // 文本 → 数字/日期/布尔：可强转（脏值写 NULL）
    if (src === 'string') {
        const suggest = { number: 'number', date: 'date', boolean: 'boolean' }[tgt] || 'string';
        return { level: 'cast', suggest };
    }
    // 数字 → 日期 等跨类：写入基本会失败
    return { level: 'risk' };
}

/** 试运行阶段：按样例数据推断源类型，与目标列类型比对生成告警 */
function typeWarningsFor(mapping, rawRows, targetColDefs) {
    if (!Array.isArray(targetColDefs) || !targetColDefs.length) return [];
    const out = [];
    (mapping || []).forEach(m => {
        if (!m || !m.from || !m.to) return;
        const tgt = targetColDefs.find(c => String(c.name || '').toLowerCase() === String(m.to).toLowerCase());
        if (!tgt) return;
        const values = (rawRows || []).map(r => r[m.from]);
        const srcType = inferType(values);
        const compat = typeCompat(srcType, tgt.type, m.transform, m.cast);
        if (compat.level === 'cast') {
            out.push(`类型不一致：「${m.from}」(文本) → 「${m.to}」(${tgt.type})，建议在映射行选择「转为${compat.suggest === 'date' ? '日期' : compat.suggest === 'number' ? '数值' : compat.suggest === 'boolean' ? '布尔' : '文本'}」；无法转换的值将写 NULL`);
        } else if (compat.level === 'risk') {
            out.push(`类型不兼容：「${m.from}」(${srcType}) → 「${m.to}」(${tgt.type})，写入可能报错，请调整映射或强转类型`);
        }
    });
    return out;
}

/** 校验映射：给出目标库不存在的列等提示 */
function validateMapping(mapping, targetColumns) {
    const warnings = [];
    const used = (mapping || []).filter(m => m && m.to).map(m => m.to);
    if (!used.length) warnings.push('尚未配置任何字段映射');
    const dup = used.filter((v, i) => used.indexOf(v) !== i);
    if (dup.length) warnings.push('目标列重复映射：' + [...new Set(dup)].join('、'));
    (used || []).forEach(col => {
        if (!IDENT.test(String(col))) warnings.push(`目标列「${col}」含非法字符`);
    });
    if (Array.isArray(targetColumns) && targetColumns.length) {
        used.forEach(col => {
            if (!targetColumns.includes(col)) warnings.push(`目标表不存在列「${col}」`);
        });
    }
    return warnings;
}

/* ------------------------------------------------------------------
 * 目标端：数据库写入
 * ------------------------------------------------------------------ */

function normalizeValue(v, emptyAsNull = true) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string' && v.trim() === '' && emptyAsNull) return null;
    return v;
}

/** 字符串日期直绑 DATE 列会 ORA-01861（依 NLS 格式），统一转成 Date 由驱动绑定 */
function oraBindValue(v) {
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(v)) {
        const d = new Date(v.replace(' ', 'T'));
        return Number.isNaN(d.getTime()) ? v : d;
    }
    return v;
}

/**
 * 构造单批写入语句（参数化）
 * @returns {{sql:string, params:Array}}
 */
function buildBatch(sourceType, table, columns, rows, mode, keyColumns, emptyAsNull) {
    const params = rows.flatMap(r => columns.map(c => normalizeValue(r[c], emptyAsNull)));

    if (sourceType === 'mysql') {
        const placeholders = rows.map(() => `(${columns.map(() => '?').join(',')})`).join(',');
        if (mode === 'replace') {
            return { sql: `REPLACE INTO ${table} (${columns.join(',')}) VALUES ${placeholders}`, params };
        }
        if (mode === 'upsert') {
            const updates = columns.filter(c => !(keyColumns || []).includes(c)).map(c => `${c}=VALUES(${c})`);
            if (!updates.length) {
                return { sql: `INSERT IGNORE INTO ${table} (${columns.join(',')}) VALUES ${placeholders}`, params };
            }
            return {
                sql: `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders} ON DUPLICATE KEY UPDATE ${updates.join(',')}`,
                params
            };
        }
        return { sql: `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders}`, params };
    }

    if (sourceType === 'oracle') {
        if (mode === 'upsert') throw new Error('Oracle 的 UPSERT 需要 MERGE 语句，当前版本未开放，请使用「追加」模式');
        if (mode === 'replace') throw new Error('Oracle 不支持 REPLACE INTO，请使用「追加」模式');
        // 实际执行走 executeMany 数组绑定（单行 SQL + 二维参数）：一次往返、不受多行 VALUES 语法与绑定上限约束
        const bindRows = rows.map(r => columns.map(c => oraBindValue(normalizeValue(r[c], emptyAsNull))));
        return { sql: `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map((_, i) => `:${i + 1}`).join(',')})`, params, bindRows };
    }

    if (sourceType === 'postgres') {
        if (params.length > 60000) throw new Error('PostgreSQL 单语句参数上限为 65535，请调小「每批行数」');
        let idx = 0;
        const placeholders = rows.map(() => `(${columns.map(() => `$${++idx}`).join(',')})`).join(',');
        const values = `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders}`;
        const keys = (keyColumns || []).filter(k => columns.includes(k));
        if ((mode === 'upsert' || mode === 'replace') && keys.length) {
            // replace 在 PG 用「冲突时更新全部映射列」模拟 REPLACE INTO 的先删后插语义
            const updateCols = mode === 'replace' ? columns : columns.filter(c => !keys.includes(c));
            const conflict = updateCols.length
                ? `ON CONFLICT (${keys.join(',')}) DO UPDATE SET ${updateCols.map(c => `${c}=EXCLUDED.${c}`).join(',')}`
                : `ON CONFLICT (${keys.join(',')}) DO NOTHING`;
            return { sql: `${values} ${conflict}`, params };
        }
        if (mode === 'upsert' || mode === 'replace') {
            throw new Error(`PostgreSQL 的「${mode === 'upsert' ? '更新插入' : '替换'}」模式需要填写主键/唯一键列`);
        }
        return { sql: values, params };
    }

    throw new Error(dbAdapters.DEP_HINT[sourceType] || `暂不支持的数据库类型：${sourceType}`);
}

/* ------------------------------------------------------------------
 * 目标端：文件写入（导出）
 * ------------------------------------------------------------------ */

const cellText = v => {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
};

const csvEscape = v => {
    const s = cellText(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** 单引号按标准 SQL 翻倍转义（Oracle 不认反斜杠） */
const sqlLiteral = v => {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number') return String(v);
    if (typeof v === 'boolean') return v ? '1' : '0';
    if (v instanceof Date) return `'${v.toISOString().slice(0, 19).replace('T', ' ')}'`;
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return `'${s.replace(/'/g, "''")}'`;
};

const csvRow = (columns, row) => columns.map(c => csvEscape(row[c])).join(',');

const insertStatement = (table, columns, rows) =>
    `INSERT INTO ${table} (${columns.map(c => `\`${c}\``).join(', ')}) VALUES\n`
    + rows.map(r => `(${columns.map(c => sqlLiteral(r[c])).join(', ')})`).join(',\n') + ';';

/** 文件写入器：按格式累积文本，结束时落盘 */
function createFileWriter(format, filePath, tableName = 'data') {
    const chunks = [];
    let firstJson = true;
    let columns = null;

    return {
        /** @param {Array<object>} rows 已按映射转换的行 */
        write(rows) {
            if (!rows.length) return;
            if (!columns) columns = Object.keys(rows[0]);
            if (format === 'csv') {
                chunks.push(rows.map(r => csvRow(columns, r)).join('\r\n') + '\r\n');
            } else if (format === 'json') {
                rows.forEach(r => {
                    chunks.push((firstJson ? '' : ',') + JSON.stringify(r));
                    firstJson = false;
                });
            } else if (format === 'sql') {
                chunks.push(insertStatement(tableName, columns, rows) + '\n\n');
            }
        },
        header() {
            if (format === 'csv') return '\ufeff' + columns.map(csvEscape).join(',') + '\r\n';
            if (format === 'json') return '[';
            return '';
        },
        footer() {
            if (format === 'json') return ']';
            return '';
        },
        columns: () => columns || [],
        /** xlsx 走全量内存，其余流式拼接 */
        save(allRows) {
            if (format === 'xlsx') {
                const XLSX = loadXlsx();
                if (!XLSX) return { error: XLSX_HINT };
                const cols = columns || (allRows[0] ? Object.keys(allRows[0]) : []);
                const sheet = XLSX.utils.json_to_sheet(allRows.map(r => {
                    const o = {};
                    cols.forEach(c => { o[c] = r[c]; });
                    return o;
                }));
                const book = XLSX.utils.book_new();
                XLSX.utils.book_append_sheet(book, sheet, 'data');
                fs.writeFileSync(filePath, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
                return {};
            }
            fs.writeFileSync(filePath, this.header() + chunks.join('') + this.footer(), 'utf8');
            return {};
        }
    };
}

/* ------------------------------------------------------------------
 * 源端读取
 * ------------------------------------------------------------------ */

/** 解析源配置 → 基础查询 / 数据行 */
async function prepareSource(source = {}) {
    const kind = SOURCE_KINDS.includes(source.kind) ? source.kind : 'db';

    if (kind === 'db') {
        // V2 worker 路径：主进程已展开连接信息放入 source._resolvedDb，直接使用
        let db;
        if (source._resolvedDb) {
            db = source._resolvedDb;
        } else {
            const picked = pickSource(source.sourceId, '源数据源');
            if (picked.error) return { error: picked.error };
            db = picked.source;
        }

        let baseSql;
        let label = 'query';
        if (String(source.sql || '').trim()) {
            const sql = String(source.sql).trim().replace(/;+\s*$/, '');
            if (!READONLY_PREFIX.test(sql)) return { error: '源端仅支持 SELECT / SHOW / DESC / EXPLAIN / WITH 等只读语句' };
            if (/;\s*\S/.test(sql)) return { error: '源端不支持一次执行多条语句' };
            baseSql = sql;
        } else {
            const table = String(source.table || '').trim();
            if (!table) return { error: '请选择源表，或填写自定义查询' };
            if (!IDENT.test(table)) return { error: `非法的源表名：${table}` };
            const cols = parseColumnList(source.columns);
            if (cols.some(c => !IDENT.test(c))) return { error: '源列名含非法字符' };
            const where = String(source.where || '').trim();
            if (where && /;|\b(drop|truncate|delete|update|insert|alter|create)\b/i.test(where)) {
                return { error: 'WHERE 条件不允许包含分号或写操作关键字' };
            }
            label = table;
            baseSql = `SELECT ${cols.length ? cols.join(', ') : '*'} FROM ${table}${where ? ` WHERE ${where}` : ''}`;
        }
        return { kind: 'db', db, baseSql, label };
    }

    if (kind === 'file') {
        const filePath = String(source.filePath || '');
        if (!filePath || !fs.existsSync(filePath)) return { error: '源文件不存在，请重新选择' };
        let parsed;
        try {
            parsed = readFileContent(filePath, source.format, { hasHeader: source.hasHeader, delimiter: source.delimiter });
        } catch (err) {
            return { error: `源文件读取失败：${err.message}` };
        }
        if (parsed.error) return { error: parsed.error };
        return { kind: 'file', columns: parsed.columns, rows: parsed.rows, warnings: parsed.warnings || [], filePath, suggestedTable: parsed.table, encoding: parsed.encoding };
    }

    // text：直接解析剪贴的文本
    const content = String(source.content || '');
    if (!content.trim()) return { error: '请粘贴要解析的数据文本' };
    const format = FILE_FORMATS.includes(source.format) ? source.format : 'csv';
    const parsed = parseContent(content, format, { hasHeader: source.hasHeader, delimiter: source.delimiter });
    if (parsed.error) return { error: parsed.error };
    return { kind: 'text', columns: parsed.columns, rows: parsed.rows, warnings: parsed.warnings || [] };
}

/** 源端预览：列清单（含推断类型）+ 样例行 + 总量 */
async function previewSource(source = {}) {
    const prepared = await prepareSource(source);
    if (prepared.error) return { ok: false, message: prepared.error };

    if (prepared.kind === 'db') {
        let session = null;
        try {
            session = await dbAdapters.openSession(prepared.db);
            const res = stripRowNum(await session.query(paginate(prepared.db.type, prepared.baseSql, 0, SAMPLE_ROWS)));
            const rows = res.rows || [];
            const columns = (res.columns || []).map(name => ({
                name, type: inferType(rows.slice(0, 50).map(r => r[name]))
            }));
            let total = null;
            try {
                const countRes = await session.query(`SELECT COUNT(*) AS c FROM (${prepared.baseSql}) sg_cnt`);
                const first = (countRes.rows || [])[0];
                const key = first ? Object.keys(first).find(k => k.toLowerCase() === 'c') : null;
                if (key) total = Number(first[key]);
            } catch (err) { /* 计数失败不影响预览 */ }
            return { ok: true, kind: 'db', columns, sample: rows, total, label: prepared.label };
        } catch (err) {
            return { ok: false, message: `源端采样失败：${err.message}` };
        } finally {
            if (session) await session.close();
        }
    }

    const rows = prepared.rows || [];
    return {
        ok: true,
        kind: prepared.kind,
        columns: (prepared.columns || []).map(name => ({ name, type: inferType(rows.slice(0, 50).map(r => r[name])) })),
        sample: rows.slice(0, SAMPLE_ROWS),
        total: rows.length,
        warnings: prepared.warnings || [],
        encoding: prepared.encoding || null,
        suggestedTable: prepared.suggestedTable || null
    };
}

/** 目标端表结构（用于映射下拉与校验） */
async function describeTarget(target = {}) {
    if (target.kind !== 'db') return { ok: true, columns: [] };
    const picked = pickSource(target.sourceId, '目标数据源');
    if (picked.error) return { ok: false, message: picked.error };
    const table = String(target.table || '').trim();
    if (!table || !IDENT.test(table)) return { ok: false, message: '请选择合法的目标表' };
    try {
        const columns = await dbAdapters.describeTable(picked.source, table);
        return { ok: true, table, columns: (columns || []).map(c => ({ name: c.name, type: c.type, key: c.key })) };
    } catch (err) {
        return { ok: false, message: err.message };
    }
}

/* ------------------------------------------------------------------
 * 执行
 * ------------------------------------------------------------------ */

/**
 * 执行一次同步任务
 * @param {{name?, source:object, target:object, mapping:Array, options?:object}} task
 * @param {{onProgress?:Function, user?:string}} ctx
 */
async function runEtl(task = {}, ctx = {}) {
    const { onProgress } = ctx;
    const user = ctx.user || operator();
    const options = task.options || {};
    // 取消信号：worker 传入 { get cancelled() {...} }，主进程路径传入 null
    const cancelled = () => !!(ctx.cancelSignal && ctx.cancelSignal.cancelled);
    const limit = Number(options.limit) === 0 ? Infinity
        : Math.max(1, Number(options.limit) || DEFAULT_LIMIT);
    const started = Date.now();

    const report = payload => { if (typeof onProgress === 'function') onProgress(payload); };

    // ---- 1. 准备源 ----
    const source = await prepareSource(task.source || {});
    if (source.error) return { ok: false, message: source.error };

    // ---- 2. 准备目标 ----
    const target = task.target || {};
    const targetKind = TARGET_KINDS.includes(target.kind) ? target.kind : 'db';
    let targetDb = null;
    let targetTable = '';
    let targetColumnNames = [];
    let targetColDefs = [];
    let filePath = '';
    let format = 'csv';

    if (targetKind === 'db') {
        // V2 worker 路径：直接使用已展开的连接信息
        if (target._resolvedDb) {
            targetDb = target._resolvedDb;
        } else {
            const picked = pickSource(target.sourceId, '目标数据源');
            if (picked.error) return { ok: false, message: picked.error };
            targetDb = picked.source;
        }
        targetTable = String(target.table || '').trim();
        if (!IDENT.test(targetTable)) return { ok: false, message: '请选择合法的目标表' };
        const desc = await describeTarget(target);
        if (desc.ok) {
            targetColumnNames = (desc.columns || []).map(c => c.name);
            targetColDefs = desc.columns || [];
        }
    } else {
        filePath = String(target.filePath || '');
        format = FILE_FORMATS.includes(target.format) ? target.format : 'csv';
        if (format === 'xlsx' && !loadXlsx()) return { ok: false, message: XLSX_HINT };
        if (!filePath) {
            const dialog = electronDialog();
            if (!dialog) return { ok: false, message: '当前环境不支持文件保存对话框，请显式传入 filePath' };
            const stamp = now().replace(/[-: ]/g, '');
            const picked = await dialog.showSaveDialog({
                title: '导出数据到文件',
                defaultPath: `${(task.source || {}).table || 'data'}_${stamp}.${format}`,
                filters: EXT_FILTERS[format] || [{ name: '数据文件', extensions: [format] }]
            });
            if (picked.canceled || !picked.filePath) return { ok: false, canceled: true, message: '已取消' };
            filePath = picked.filePath;
        }
    }

    // ---- 3. 映射 ----
    let mapping = Array.isArray(task.mapping) ? task.mapping.filter(m => m && m.to) : [];
    if (!mapping.length && source.kind === 'file' || !mapping.length && source.kind === 'text') {
        // 未配置映射时，按同名列直通（文件场景的常见默认）
        mapping = (source.columns || []).map(c => ({ from: c, to: c, transform: 'none' }));
    }
    const warnings = validateMapping(mapping, targetKind === 'db' ? targetColumnNames : null);
    const targetColumns = [...new Set(mapping.map(m => m.to))];

    // ---- 4. 试运行 ----
    if (options.dryRun) {
        let sampleRows = [];
        let rawRows = [];
        if (source.kind === 'db') {
            const res = stripRowNum(await dbAdapters.query(source.db, paginate(source.db.type, source.baseSql, 0, 3)));
            rawRows = res.rows || [];
            sampleRows = applyMappingList(rawRows, mapping, options);
        } else {
            rawRows = (source.rows || []).slice(0, 3);
            sampleRows = applyMappingList(rawRows, mapping, options);
        }
        // 类型一致性检查：按样例推断源类型并与目标列比对（可强转的给建议，跨类的给风险告警）
        warnings.push(...typeWarningsFor(mapping, rawRows, targetColDefs));
        const planned = source.kind === 'db'
            ? (limit === Infinity ? null : limit)
            : Math.min((source.rows || []).length, limit);
        const batchSize = writeBatchSize(targetDb, options, Math.max(1, targetColumns.length));
        const plan = {
            ok: true, dryRun: true,
            targetKind, targetTable: targetTable || null, filePath: filePath || null,
            plannedRows: planned,
            plannedBatches: planned === null ? null : Math.ceil(planned / batchSize),
            targetColumns,
            mode: options.mode || 'insert',
            modeLabel: MODE_LABEL[options.mode || 'insert'],
            warnings,
            sampleRows
        };
        if (targetKind === 'db' && sampleRows.length) {
            try {
                const batch = buildBatch(targetDb.type, targetTable, targetColumns, sampleRows, options.mode || 'insert', options.keyColumns || [], options.emptyAsNull !== false);
                plan.sampleSql = batch.sql.length > 800 ? batch.sql.slice(0, 800) + ' …' : batch.sql;
                plan.sampleParams = batch.params.slice(0, 8);
            } catch (err) {
                return { ok: false, message: err.message, warnings };
            }
        } else if (sampleRows.length) {
            plan.sampleText = format === 'sql'
                ? insertStatement(targetTable || 'data', targetColumns, sampleRows)
                : sampleRows.slice(0, 3).map(r => targetColumns.map(c => cellText(r[c])).join(' | ')).join('\n');
        }
        return plan;
    }

    // ---- 5. 正式执行 ----
    report({ phase: 'start', read: 0, written: 0, batches: 0, message: '任务启动' });

    // ---- 任务级连接复用：Oracle 建连需秒级开销，全程各持一条源/目标连接 ----
    let targetSession = null;
    let sourceSession = null;
    let saved = {};
    const stats = { read: 0, written: 0, failed: 0, batches: 0 };
    const errors = [];
    try {
        if (targetKind === 'db') {
            targetSession = await dbAdapters.openSession(targetDb);
            if (options.clearFirst === true) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    await targetSession.query(`DELETE FROM ${targetTable}`);
                    log(`ETL：导入前清空目标表「${targetTable}」（用户显式确认）`);
                } catch (err) {
                    return { ok: false, message: `清空目标表失败，已中止：${err.message}` };
                }
            }
        }
        if (source.kind === 'db') {
            // eslint-disable-next-line no-await-in-loop
            sourceSession = await dbAdapters.openSession(source.db);
        }

        const batchSize = writeBatchSize(targetDb, options, Math.max(1, targetColumns.length));
        const writer = targetKind === 'file' ? createFileWriter(format, filePath, targetTable || 'data') : null;
        let allRows = [];

        /** 处理一批源行：映射 → 写入目标 */
        async function consume(rawRows) {
            if (!rawRows.length) return;
            stats.read += rawRows.length;
            const rows = applyMappingList(rawRows, mapping, options);

            if (targetKind === 'file') {
                if (format === 'xlsx') allRows = allRows.concat(rows);
                else writer.write(rows);
                stats.written += rows.length;
                return;
            }

            for (let i = 0; i < rows.length; i += batchSize) {
                const slice = rows.slice(i, i + batchSize);
                try {
                    const batch = buildBatch(targetDb.type, targetTable, targetColumns, slice,
                        options.mode || 'insert', options.keyColumns || [], options.emptyAsNull !== false);
                    if (targetDb.type === 'oracle') {
                        // 数组绑定一次网络往返；batchErrors：单行失败不拖垮整批，逐行回报原因
                        // eslint-disable-next-line no-await-in-loop
                        const r = await targetSession.executeMany(batch.sql, batch.bindRows);
                        stats.written += r.rowsAffected;
                        stats.batches++;
                        if (r.batchErrors.length) {
                            stats.failed += r.batchErrors.length;
                            const head = r.batchErrors.slice(0, 3)
                                .map(e => `批内第 ${e.offset + 1} 行：${e.message}`).join('；');
                            errors.push({
                                batch: stats.batches, rows: r.batchErrors.length,
                                message: head + (r.batchErrors.length > 3 ? `（本批共 ${r.batchErrors.length} 行失败）` : '')
                            });
                            if (options.stopOnError !== false) return;
                        }
                    } else {
                        // eslint-disable-next-line no-await-in-loop
                        const res = await targetSession.query(batch.sql, batch.params);
                        stats.written += res.affectedRows || slice.length;
                        stats.batches++;
                    }
                } catch (err) {
                    errors.push({ batch: stats.batches + 1, rows: slice.length, message: err.message });
                    stats.failed += slice.length;
                    if (options.stopOnError !== false) return;
                }
            }
        }

        // 源端读取块跟随写入批大小：否则大批次会被 1000 行/次的读取切碎，达不到设定吞吐
        const readSize = Math.max(READ_BATCH, batchSize);
        if (source.kind === 'db') {
            // ---- 键集分页检测 ----
            // options.keysetCols 显式指定 or 从 ORDER BY 自动提取；失败则降级 OFFSET
            const ksCols = detectKeysetCols(source.baseSql, options.keysetCols || [], []);
            const useKeyset = ksCols !== null && source.db.type !== 'oracle'; // Oracle 键集需额外验证，默认走旧路径

            if (useKeyset) {
                // ---- 键集分页 + 读写流水线 ----
                // 流水线：读取批 N+1 时，并发执行批 N 的写入
                let lastVals = null;
                let totalRead = 0;
                let pendingConsume = null; // 上一批的 consume Promise

                while (totalRead < limit) {
                    if (cancelled()) {
                        if (pendingConsume) await pendingConsume;
                        return { ok: false, cancelled: true, message: '已取消' };
                    }
                    const size = Math.min(readSize, limit - totalRead);
                    const { sql } = paginateKeyset(source.db.type, source.baseSql, ksCols, lastVals, size);

                    // 读下一批（与上一批写入并发）
                    // eslint-disable-next-line no-await-in-loop
                    const [res] = await Promise.all([
                        sourceSession.query(sql).then(r => stripRowNum(r)),
                        pendingConsume || Promise.resolve()
                    ]);

                    const rows = res.rows || [];
                    totalRead += rows.length;

                    // 更新 lastVals（取最后一行的 keyCols 值）
                    if (rows.length > 0) {
                        const lastRow = rows[rows.length - 1];
                        lastVals = ksCols.map(c => lastRow[c] !== undefined ? lastRow[c] : lastRow[c.toUpperCase()]);
                    }

                    // 启动本批写入（下一轮循环读取时并发进行）
                    pendingConsume = consume(rows);

                    report({
                        phase: 'running', read: stats.read + rows.length, written: stats.written,
                        batches: stats.batches, message: `已读取 ${stats.read + rows.length} 行（键集）`
                    });

                    if (rows.length < size) {
                        // eslint-disable-next-line no-await-in-loop
                        await pendingConsume;
                        break;
                    }
                    if (errors.length && options.stopOnError !== false) {
                        // eslint-disable-next-line no-await-in-loop
                        await pendingConsume;
                        break;
                    }
                }
            } else {
                // ---- 降级：OFFSET 分页 + 读写流水线 ----
                let pendingConsume = null;
                for (let offset = 0; offset < limit; offset += readSize) {
                    if (cancelled()) {
                        if (pendingConsume) await pendingConsume;
                        return { ok: false, cancelled: true, message: '已取消' };
                    }
                    const size = Math.min(readSize, limit - offset);
                    // eslint-disable-next-line no-await-in-loop
                    const [res] = await Promise.all([
                        sourceSession.query(paginate(source.db.type, source.baseSql, offset, size)).then(r => stripRowNum(r)),
                        pendingConsume || Promise.resolve()
                    ]);
                    const rows = res.rows || [];
                    pendingConsume = consume(rows);
                    report({
                        phase: 'running', read: stats.read + rows.length, written: stats.written,
                        batches: stats.batches, message: `已读取 ${stats.read + rows.length} 行`
                    });
                    if (rows.length < size) {
                        // eslint-disable-next-line no-await-in-loop
                        await pendingConsume;
                        break;
                    }
                    if (errors.length && options.stopOnError !== false) {
                        // eslint-disable-next-line no-await-in-loop
                        await pendingConsume;
                        break;
                    }
                }
            }
        } else {
            const rows = source.rows || [];
            const capped = rows.slice(0, limit);
            for (let i = 0; i < capped.length; i += readSize) {
                // eslint-disable-next-line no-await-in-loop
                await consume(capped.slice(i, i + readSize));
                report({
                    phase: 'running', read: stats.read, written: stats.written,
                    batches: stats.batches, message: `已处理 ${stats.read} 行`
                });
                if (errors.length && options.stopOnError !== false) break;
            }
        }

        if (targetKind === 'file') {
            saved = writer.save(allRows);
            if (saved.error) return { ok: false, message: saved.error };
            stats.batches = Math.ceil(stats.read / READ_BATCH);
        }
    } finally {
        if (sourceSession) await sourceSession.close();
        if (targetSession) await targetSession.close();
    }

    const durationMs = Date.now() - started;
    const success = errors.length === 0;
    log(`ETL「${task.name || '未命名'}」：${stats.written}/${stats.read} 行` +
        `（${source.kind} → ${targetKind}${targetKind === 'db' ? ':' + targetTable : ''}` +
        `${targetKind === 'db' ? ' · ' + MODE_LABEL[options.mode || 'insert'] : ''}）`, success ? 'success' : 'failed');

    report({ phase: 'done', read: stats.read, written: stats.written, batches: stats.batches, message: '任务结束' });

    const result = {
        ok: success,
        partial: !success && stats.written > 0,
        name: task.name || null,
        sourceKind: source.kind,
        targetKind,
        targetTable: targetTable || null,
        filePath: filePath || null,
        fileName: filePath ? path.basename(filePath) : null,
        format: targetKind === 'file' ? format : null,
        mode: targetKind === 'db' ? (options.mode || 'insert') : null,
        modeLabel: targetKind === 'db' ? MODE_LABEL[options.mode || 'insert'] : null,
        read: stats.read, written: stats.written, failed: stats.failed,
        batches: stats.batches, durationMs,
        targetColumns,
        warnings,
        errors: errors.slice(0, MAX_ERROR_DETAIL)
    };
    recordRun({ ...result, user, createdAt: now() });
    return result;
}

function applyMappingList(rows, mapping, options) {
    return (rows || []).map(r => applyMapping(r, mapping, options));
}

function writeBatchSize(targetDb, options, columnCount = 1) {
    const base = !targetDb ? WRITE_BATCH_MYSQL
        : targetDb.type === 'oracle' ? WRITE_BATCH_ORACLE : WRITE_BATCH_MYSQL;
    // base 只是「留空默认值」；用户自定义允许到 MAX_WRITE_BATCH，不再被静默压回默认值
    let size = Math.min(Math.max(Number(options.batchSize) || base, 1), MAX_WRITE_BATCH);
    // PostgreSQL 单语句占位符上限 65535：按列数收缩批大小
    if (targetDb && targetDb.type === 'postgres') {
        size = Math.min(size, Math.max(1, Math.floor(60000 / Math.max(1, columnCount))));
    }
    // Oracle 走 executeMany 数组绑定，无单语句绑定上限，不必按列数收缩
    return size;
}

/** 执行记录：仅保留最近 RUN_HISTORY_LIMIT 条（worker 环境无 store，跳过） */
function recordRun(entry) {
    const s = safeStore();
    if (!s) return entry;
    const state = s.load();
    if (!Array.isArray(state.etlRuns)) state.etlRuns = [];
    state.etlRuns.unshift({ id: s.uid('r_'), ...entry });
    if (state.etlRuns.length > RUN_HISTORY_LIMIT) state.etlRuns.length = RUN_HISTORY_LIMIT;
    s.persist();
    return entry;
}

/* ------------------------------------------------------------------
 * 任务库
 * ------------------------------------------------------------------ */

const listTasks = () => {
    const s = safeStore();
    return s ? s.list('etlTasks') : [];
};
const listRuns = () => {
    const s = safeStore();
    return s ? s.list('etlRuns') : [];
};

function saveTask(payload = {}) {
    const name = String(payload.name || '').trim();
    if (!name) return { ok: false, message: '请填写任务名称' };
    if (!payload.source || !payload.target) return { ok: false, message: '任务缺少源或目标配置' };

    const data = {
        ...payload,
        name,
        updatedAt: now(),
        author: payload.author || operator()
    };
    const isNew = !data.id;
    if (isNew) data.createdAt = data.updatedAt;
    const s = safeStore();
    if (!s) return { ok: false, message: '当前环境不支持任务库保存' };
    const saved = s.upsert('etlTasks', data);
    log(`${isNew ? '新建' : '更新'}数据同步任务「${saved.name}」`);
    return { ok: true, task: saved };
}

function deleteTask(id) {
    const s = safeStore();
    if (!s) return { ok: false };
    const task = s.find('etlTasks', id);
    const ok = s.remove('etlTasks', id);
    if (ok && task) log(`删除数据同步任务「${task.name}」`);
    return { ok };
}

/** 选择文件（供前端「选择源文件」按钮调用，返回路径而不传内容） */
async function pickFile(kind = 'open') {
    const dialog = electronDialog();
    if (!dialog) return { ok: false, message: '当前环境不支持文件对话框' };
    if (kind === 'save') {
        const res = await dialog.showSaveDialog({
            title: '导出到文件',
            filters: [{ name: '数据文件', extensions: ['csv', 'json', 'sql', 'xlsx'] }, ...Object.values(EXT_FILTERS)]
        });
        if (res.canceled || !res.filePath) return { ok: false, canceled: true, message: '已取消' };
        return { ok: true, filePath: res.filePath, fileName: path.basename(res.filePath) };
    }
    const res = await dialog.showOpenDialog({
        title: '选择数据文件',
        properties: ['openFile'],
        filters: [{ name: '数据文件', extensions: ['csv', 'txt', 'json', 'sql', 'xlsx', 'xls'] }, ...Object.values(EXT_FILTERS)]
    });
    if (res.canceled || !(res.filePaths || [])[0]) return { ok: false, canceled: true, message: '已取消' };
    const filePath = res.filePaths[0];
    return { ok: true, filePath, fileName: path.basename(filePath), format: formatOfFile(filePath) };
}

/* ------------------------------------------------------------------
 * resolveTask：供 V2 任务化路径使用
 * 在主进程把 sourceId → 完整连接对象（含解密密码）展开，让 worker 收到的
 * task 里 source.db / target.db 已是可直接连接的参数，worker 无需 require store/secrets。
 * ------------------------------------------------------------------ */

/**
 * 把 task 中的 source/target sourceId 解析成完整连接对象（含解密密码）
 * 返回 { ok, task } 或 { ok:false, message }
 */
function resolveTask(task = {}) {
    const resolved = {
        ...task,
        source: task.source ? { ...task.source } : {},
        target: task.target ? { ...task.target } : {}
    };

    let secretsMod = null;
    try { secretsMod = require('./secrets'); } catch (e) { /* worker 环境无 secrets */ }

    // 源端
    if (resolved.source.kind === 'db' && resolved.source.sourceId) {
        const picked = pickSource(resolved.source.sourceId, '源数据源');
        if (picked.error) return { ok: false, message: picked.error };
        const db = picked.source;
        resolved.source._resolvedDb = {
            type: db.type,
            host: db.host,
            port: db.port,
            user: db.user,
            password: secretsMod ? secretsMod.resolve('db:' + db.id, db.password) : (db.password || ''),
            database: db.database
        };
    }

    // 目标端
    if (resolved.target.kind === 'db' && resolved.target.sourceId) {
        const picked = pickSource(resolved.target.sourceId, '目标数据源');
        if (picked.error) return { ok: false, message: picked.error };
        const db = picked.source;
        resolved.target._resolvedDb = {
            type: db.type,
            host: db.host,
            port: db.port,
            user: db.user,
            password: secretsMod ? secretsMod.resolve('db:' + db.id, db.password) : (db.password || ''),
            database: db.database
        };
    }

    return { ok: true, task: resolved };
}

module.exports = {
    FILE_FORMATS, SOURCE_KINDS, TARGET_KINDS, MODE_LABEL, IDENT, READONLY_PREFIX,
    MAX_WRITE_BATCH, DEFAULT_LIMIT, MAX_FILE_MB, XLSX_HINT,
    previewSource, describeTarget, runEtl, resolveTask,
    listTasks, listRuns, saveTask, deleteTask, pickFile,
    // 解析与转换（供自检使用）
    parseDelimited, parseJson, parseSqlInserts, parseContent, detectDelimiter, inferType,
    transformValue, applyMapping, validateMapping, normalizeDate, decodeTextFile,
    typeCompat, typeWarningsFor, classOfDbType,
    csvEscape, sqlLiteral, insertStatement, paginate, stripRowNum, buildBatch, writeBatchSize,
    paginateKeyset, detectKeysetCols
};
