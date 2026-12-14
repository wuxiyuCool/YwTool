/**
 * 日志审计 IPC
 * 通道：audit:query / audit:stats / audit:append / audit:cleanup / audit:paths
 */
const audit = require('../auditLogger');
const store = require('../store');

function setup(ipcMain) {
    ipcMain.handle('audit:query', (e, query = {}) => ({
        ok: true,
        records: audit.query(query)
    }));

    ipcMain.handle('audit:stats', () => audit.stats());

    /** 前端手动补记（如导出、查看等交互）
     *  只接受固定字段：渲染层不得借 auditLogger 的 extras 透传往日志里注入任意键（大对象 / 伪造结构化字段） */
    ipcMain.handle('audit:append', (e, entry) => {
        const src = entry && typeof entry === 'object' ? entry : {};
        return audit.write({
            type: src.type,
            user: src.user || (store.get('config') || {}).currentUser,
            source: src.source,
            detail: src.detail,
            result: src.result
        });
    });

    ipcMain.handle('audit:cleanup', (e, days) => {
        const removed = audit.cleanup(days || (store.get('config') || {}).logRetentionDays);
        audit.write({ type: '操作', detail: `清理审计日志文件 ${removed} 个（保留 ${days} 天）` });
        return { ok: true, removed };
    });

    ipcMain.handle('audit:paths', () => ({
        logDir: audit.LOG_DIR,
        today: audit.logFilePath(),
        dataFile: store.DB_FILE
    }));
}

module.exports = { setup };
