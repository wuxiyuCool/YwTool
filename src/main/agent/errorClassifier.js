'use strict';
/**
 * 工具失败错误分类器（P5）
 * ------------------------------------------------------------------
 * 给工具失败结果附上机器可读的 code，让模型能区分「可自修复」vs「需人工」。
 * 只做文本模式匹配，不抛错，不网络调用。
 *
 * 分类优先级（从上到下，第一个命中即返回）：
 *   PERMISSION_DENIED — 权限/认证不足
 *   NETWORK_ERROR     — 网络连接失败/超时
 *   RESOURCE_LIMIT    — 磁盘/内存/配额耗尽
 *   ENV_MISSING       — 命令/驱动/依赖缺失
 *   DB_ERROR          — 数据库原生错误码/状态（ORA-/MySQL/SQLSTATE）
 *   PATH_NOT_FOUND    — 目标路径/文件不存在（应先确认路径，而非重试）
 *   EXEC_FAILED       — 进程非零退出 / 被信号杀死
 *   INVALID_ARGS      — 参数格式/约束错误（调用方已设，此处备用）
 *   UNKNOWN           — 无法归类
 */

const PATTERNS = [
    ['PERMISSION_DENIED', /permission\s*denied|access\s*denied|forbidden|not\s*permitted|unauthorized|authentication\s*fail|权限不足|拒绝访问|认证失败|无权|密码错误|ORA-1017|ORA-1031|Host key verification failed/i],
    ['NETWORK_ERROR',     /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|connect\s+ECONNR|operation\s+timed?\s*out|network\s*(is\s*)?unreachable|连接被拒绝|连接超时|无法连接|网络不可达|主机不可达|Connection refused|No route to host|Broken pipe/i],
    ['RESOURCE_LIMIT',    /no\s+space\s+left|disk\s+full|quota\s+exceeded|out\s+of\s+(memory|disk)|ENOSPC|磁盘空间不足|空间已满|配额已超|内存不足/i],
    ['ENV_MISSING',       /command\s+not\s+found|not\s+found.*psql|not\s+found.*mysql|driver.*not\s+(found|installed)|module\s+not\s+found|No\s+module\s+named|命令未找到|未安装|驱动未找到|模块未找到/i],
    ['DB_ERROR',          /ORA-\d+|MySQL.*\d{4}|ERROR \d{4}|SQLSTATE|数据库错误|Table.*doesn't exist/i],
    ['PATH_NOT_FOUND',    /No such file or directory|no such file|路径不存在|文件不存在/i],
    ['EXEC_FAILED',       /exit\s+code\s+[1-9]|exited\s+with\s+code\s+[1-9]|non.?zero\s+exit|Killed|SIGTERM|SIGKILL|core dumped/i],
    ['INVALID_ARGS',      /invalid\s+(argument|parameter|input)|参数错误|expected.*got|required\s+field\s+missing/i],
];

/** 从错误文本中提取错误类别（见模块文档）。无匹配返回 'UNKNOWN'。 */
function classifyError(errorText) {
    const s = String(errorText || '');
    for (const [code, re] of PATTERNS) {
        if (re.test(s)) return code;
    }
    return 'UNKNOWN';
}

/** 给工具结果对象补充 code 字段（若已有则不覆盖）。就地修改并返回同一对象。 */
function annotate(result) {
    if (!result || result.ok || result.code) return result;
    result.code = classifyError(result.error || result.stderr || result.output || '');
    return result;
}

module.exports = { classifyError, annotate, PATTERNS };
