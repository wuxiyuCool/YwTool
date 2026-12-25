/**
 * 脚本包装工具：把脚本内容安全地转为可远程执行的命令
 */
const crypto = require('crypto');

/**
 * 生成每次调用唯一的 heredoc 终止符，格式 SGOPS_<12位十六进制>。
 * 若脚本内容恰好包含该终止符行则抛出错误，彻底消除终止符碰撞注入风险。
 */
function makeMarker() {
    return 'SGOPS_' + crypto.randomBytes(6).toString('hex').toUpperCase();
}

function assertNoMarker(content, marker) {
    // 检测脚本中是否存在与终止符完全匹配的独立行（前后仅含可选空白）
    if (new RegExp(`^\\s*${marker}\\s*$`, 'm').test(content)) {
        throw new Error(
            `脚本内容包含与 heredoc 终止符冲突的行（${marker}），拒绝执行。请检查脚本内容。`
        );
    }
}

/** Shell：heredoc 方式交给远端 bash 执行，避免引号转义问题 */
function wrapShell(content) {
    const marker = makeMarker();
    assertNoMarker(content, marker);
    return `bash -s <<'${marker}'\n${content}\n${marker}`;
}

/** Python：写入临时文件后执行，执行完清理；interactive 模式不追加 exit（否则会退出登录 shell） */
function wrapPython(content, { interactive = false } = {}) {
    const marker = makeMarker();
    assertNoMarker(content, marker);
    return [
        `cat > /tmp/sgops_task.py <<'${marker}'`,
        content,
        marker,
        interactive ? 'python3 /tmp/sgops_task.py; rm -f /tmp/sgops_task.py'
            : 'python3 /tmp/sgops_task.py; _rc=$?; rm -f /tmp/sgops_task.py; exit $_rc'
    ].join('\n');
}

/**
 * 根据脚本类型生成远程命令
 * @param {{type:string, content:string}} script
 * @param {{interactive?:boolean}} opts interactive=true 用于交互式终端（不 exit）
 */
function buildScriptCommand(script, { interactive = false } = {}) {
    if (script.type === 'compose') {
        throw new Error('compose 编排文件请在「服务器运维 → 容器运维」页执行，不走远程脚本通道');
    }
    return script.type === 'python' ? wrapPython(script.content, { interactive }) : wrapShell(script.content);
}

module.exports = { wrapShell, wrapPython, buildScriptCommand };
