/**
 * SgOps UI 内核 · 统一出口
 * ------------------------------------------------------------------
 * 零依赖 ES 模块。页面只从这里导入。
 *
 *   import { createScope, resource, table, form, drawer, confirm, status } from '../kit/index.js';
 *
 * 迁移一个页面的标准结构：
 *
 *   export function render() {
 *       return '<div class="page"></div>';          // 只放骨架容器
 *   }
 *
 *   export async function mount(root) {
 *       const scope = createScope();
 *       const host = root.querySelector('.page');
 *
 *       const list = resource(() => api.hosts.list());
 *       const t = table(host, { columns: [...], actions: [...], onRowClick: openDetail });
 *       scope.defer(() => list.dispose());
 *       list.subscribe(() => t.update({ rows: list.data || [], loading: list.loading, error: list.error }));
 *       await list.load();
 *
 *       return () => scope.dispose();               // router 切页时调用
 *   }
 */

export { createScope, createStore } from './scope.js';
export { createLifecycle } from './lifecycle.js';
export { resource, action } from './async.js';
export { esc, escOr, raw, html, str, truncate, shortTime } from './escape.js';
export { status, statusOf, tag, TONE } from './status.js';
export { table } from './table.js';
export { form } from './form.js';
export { drawer, modal } from './drawer.js';
export { confirm, prompt } from './confirm.js';
export { stats, toolbar, segmented, searchBox, notice, card, descList } from './blocks.js';
