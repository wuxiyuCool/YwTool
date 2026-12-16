/**
 * 审计日志 · 每日一个 JSON Lines 文件
 * 位置：<userData>/logs/audit-YYYY-MM-DD.log
 * 说明：当前阶段本地文件留痕，后期可扩展写入远程数据库表
 */
const fs = require('fs');
const path = require('path');
const { LOG_DIR, ensureDirs, nowText } = require('./store');

const TYPE_LEVEL = { 拦截: 'danger', 告警: 'warn', 命令: 'info', 操作: 'info', 登录: 'info' };

/* 目录只建一次：原每写一条审计都跑 2 次 mkdirSync，批量/Agent 轨迹下调用极频繁 */
let dirsReady = false;
const ensureOnce = () => { if (!dirsReady) { ensureDirs(); dirsReady = true; } };

function dayStamp(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function logFilePath(day) {
    return path.join(LOG_DIR, `audit-${day || dayStamp()}.log`);
}

/* ---------------- 追加写 fd 复用 ----------------
 * appendFileSync 每次都是 open+write+close 三次系统调用，批量/Agent 轨迹下条数很大。
 * 改为缓存当日文件的 fd 只 write；跨天自动换 fd，open/write 任一步失败都降级回 appendFileSync。
 * 仍用 writeSync（无用户态缓冲），落盘语义与 appendFileSync 一致。
 */
let fdCache = { path: '', fd: null };

function closeFd() {
    if (fdCache.fd !== null) { try { fs.closeSync(fdCache.fd); } catch (e) { /* 已关闭 */ } }
    fdCache = { path: '', fd: null };
}

function appendLine(file, line) {
    try {
        if (fdCache.path !== file) { closeFd(); fdCache = { path: file, fd: fs.openSync(file, 'a') }; }
        fs.writeSync(fdCache.fd, line);
    } catch (e) {
        closeFd();
        fs.appendFileSync(file, line, 'utf8');   // 降级：fd 失效（文件被删/轮转/权限）时按原路径追加
    }
}

process.on('exit', closeFd);

/**
 * 写入一条审计记录（追加，永不修改历史）
 * @param {{type:string,user?:string,source?:string,detail:string,result?:string}} entry
 * 说明：除固定字段外的其它键原样保留（审批链路需要 event/outcome/ticketId/tool/target/hash/durationMs 等结构化字段）
 */
function write(entry) {
    ensureOnce();
    const record = {
        time: nowText(),
        type: entry.type || '操作',
        level: entry.level || TYPE_LEVEL[entry.type] || 'info',
        user: entry.user || 'admin',
        source: entry.source || '本机',
        detail: entry.detail || '',
        result: entry.result || 'success'
    };
    for (const k of Object.keys(entry)) {
        if (!(k in record) && entry[k] !== undefined) record[k] = entry[k];
    }
    appendLine(logFilePath(), JSON.stringify(record) + '\n');
    return record;
}

/** 列出所有日志文件（新→旧） */
function listFiles() {
    ensureOnce();
    return fs.readdirSync(LOG_DIR)
        .filter(f => /^audit-\d{4}-\d{2}-\d{2}\.log$/.test(f))
        .sort()
        .reverse()
        .map(f => path.join(LOG_DIR, f));
}

/* ---------------- 尾部反向读取 ----------------
 * query 只要「最新的 limit 条」，原来却整文件读进内存再逐行 parse（6MB 约 18ms，总览页一次调 3 遍）。
 * 改为按 64KB 分块从尾部向前读，凑够 limit 即停。
 * 边界处理：一行可能跨越多个块 —— 更新的块里读到的是它的「残尾」，更旧的块里读到的是「残头」，
 * 用 carry 把残尾带到下一块与残头拼接，拼接后才是完整一行；块首残尾先不解析。
 */
const TAIL_CHUNK = 64 * 1024;

function parseLine(line) {
    try { return JSON.parse(line); } catch (e) { return null; }
}

/** 从 file 尾部向前读，返回最多 want 条通过 accept 的记录（新→旧） */
function readRecordsReverse(file, want, accept) {
    const out = [];
    if (want <= 0) return out;
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch (e) { return out; }
    try {
        const size = fs.fstatSync(fd).size;
        const probe = Buffer.allocUnsafe(1);
        const byteAt = pos => { fs.readSync(fd, probe, 0, 1, pos); return probe[0]; };
        let carry = null;   // 更新一块的残尾，等更旧一块的残头来拼
        for (let end = size; end > 0 && out.length < want; ) {
            const from = Math.max(0, end - TAIL_CHUNK);
            const buf = Buffer.allocUnsafe(end - from);
            fs.readSync(fd, buf, 0, end - from, from);
            const lines = buf.toString('utf8').split('\n');
            lines[lines.length - 1] += carry || '';
            carry = from > 0 && byteAt(from - 1) !== 0x0a ? lines.shift() : null;
            for (let i = lines.length - 1; i >= 0 && out.length < want; i--) {
                const rec = parseLine(lines[i]);
                if (rec && accept(rec)) out.push(rec);
            }
            end = from;
        }
    } finally {
        fs.closeSync(fd);
    }
    return out;
}

/**
 * 查询审计日志（倒序返回）
 * @param {{type?:string,result?:string,keyword?:string,limit?:number}} query
 */
function query(query = {}) {
    const { type = 'all', result = 'all', keyword = '', limit = 200 } = query;
    const kw = String(keyword || '').trim().toLowerCase();
    const accept = rec => {
        if (type !== 'all' && rec.type !== type) return false;
        if (result !== 'all' && rec.result !== result) return false;
        if (kw && !(rec.user + rec.detail).toLowerCase().includes(kw)) return false;
        return true;
    };

    const out = [];
    for (const file of listFiles()) {
        for (const rec of readRecordsReverse(file, limit - out.length, accept)) out.push(rec);
        if (out.length >= limit) return out;
    }
    return out;
}

/* ---------------- stats 缓存 ----------------
 * stats 需要全量计数（无法尾部截断），但调用方是总览页这种低频轮询：
 * 文件 size+mtime 未变时直接复用上次结果，避免每次重解析整份当日日志。
 */
let statsCache = { key: '', value: null };

/** 审计概览统计 */
function stats() {
    const todayFile = logFilePath();
    let st = null;
    try { st = fs.statSync(todayFile); } catch (e) { /* 当日尚无日志 */ }
    const key = st ? `${todayFile}|${st.size}|${st.mtimeMs}` : `${todayFile}|missing`;
    if (statsCache.key !== key || !statsCache.value) {
        let todayTotal = 0, todayBlocked = 0, todayFailed = 0;
        if (st) {
            // 预筛是精确的：result 是 write() 固定的顶层字段且 JSON.stringify 不带空格，
            // 原始行里没有该子串就不可能解析出该值（detail 里的同名字样会进候选，再由真值纠正）。
            for (const line of fs.readFileSync(todayFile, 'utf8').split('\n')) {
                if (!line) continue;
                todayTotal++;
                if (!line.includes('"result":"blocked"') && !line.includes('"result":"failed"')) continue;
                const r = parseLine(line);
                if (r && r.result === 'blocked') todayBlocked++;
                else if (r && r.result === 'failed') todayFailed++;
            }
        }
        statsCache = { key, value: { todayTotal, todayBlocked, todayFailed } };
    }
    // files 不进缓存：日志轮转/清理后要立刻反映
    return { ...statsCache.value, files: listFiles().length };
}

/** 清理超出保留天数的日志文件 */
function cleanup(retentionDays) {
    const days = Number(retentionDays) || 180;
    const limit = Date.now() - days * 86400000;
    let removed = 0;
    for (const file of listFiles()) {
        const day = path.basename(file).replace('audit-', '').replace('.log', '');
        if (new Date(day + 'T00:00:00').getTime() < limit) {
            if (fdCache.path === file) closeFd();   // 别往已删除的 inode 上写
            fs.unlinkSync(file);
            removed++;
        }
    }
    return removed;
}

module.exports = { write, query, stats, listFiles, logFilePath, cleanup, LOG_DIR, dayStamp, nowText };
