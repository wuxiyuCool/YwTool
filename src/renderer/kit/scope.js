/**
 * 页面作用域：状态、监听器、定时器的统一生命周期
 * ------------------------------------------------------------------
 * 解决的 bug 类：
 *   旧代码每个页面用模块级 `let`（全项目 167 个）保存列表、编辑态、过滤词。
 *   模块级变量在切页后不销毁，回到页面会带着上次的编辑态和过滤词——
 *   这是真实存在的跨页污染 bug。
 *
 * 用法：
 *   export async function mount(root) {
 *       const scope = createScope();
 *       scope.on(root.querySelector('#btn'), 'click', handler);   // 自动随页面卸载
 *       scope.setInterval(poll, 5000);
 *       scope.defer(() => subscription());                          // 登记清理函数
 *       ...
 *       return () => scope.dispose();                              // router 切页时调用
 *   }
 *
 * 全部通过 scope 登记的东西，dispose() 时一次性清干净。
 * 页面不需要再手写任何 removeEventListener / clearInterval / unsubscribe。
 */

export function createScope() {
    let disposed = false;
    const cleanups = [];
    const timers = new Set();
    const intervals = new Set();

    /** 登记一个清理函数（订阅退订、ResizeObserver.disconnect、终端 dispose 等） */
    const defer = fn => {
        if (disposed) { try { fn(); } catch (e) { /* 已卸载，忽略 */ } return; }
        cleanups.push(fn);
    };

    /** 绑定事件，dispose 时自动解绑。返回解绑函数（极少需要） */
    const on = (target, type, handler, options) => {
        if (!target) throw new Error(`scope.on: 目标元素不存在（${type}）`);
        target.addEventListener(type, handler, options);
        const off = () => { try { target.removeEventListener(type, handler, options); } catch (e) { /* 节点已移除 */ } };
        cleanups.push(off);
        return off;
    };

    /** 事件委托：只绑一个监听器到容器，动态插入的子节点自动生效 */
    const delegate = (container, type, selector, handler, options) =>
        on(container, type, e => {
            const target = e.target && e.target.closest ? e.target.closest(selector) : null;
            if (target && container.contains(target)) handler(e, target);
        }, options);

    const setTimeout_ = (fn, ms) => {
        const id = setTimeout(() => { timers.delete(id); if (!disposed) fn(); }, ms);
        timers.add(id);
        return id;
    };
    const clearTimeout_ = id => { clearTimeout(id); timers.delete(id); };

    const setInterval_ = (fn, ms) => {
        const id = setInterval(() => { if (!disposed) fn(); }, ms);
        intervals.add(id);
        return id;
    };

    /** 防抖：同一 key 重复调用只保留最后一次。dispose 时自动清除 */
    const debounce = (fn, ms = 200) => {
        let id = null;
        const wrapped = (...args) => { clearTimeout_(id); id = setTimeout_(() => fn(...args), ms); };
        wrapped.cancel = () => clearTimeout_(id);
        return wrapped;
    };

    /** 页面是否已卸载。异步回调回来后先判这个，避免操作已移除的 DOM */
    const isDisposed = () => disposed;

    /** 一次性清理。幂等 */
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        timers.forEach(id => clearTimeout(id));
        intervals.forEach(id => clearInterval(id));
        timers.clear();
        intervals.clear();
        // 逆序清理：后登记的先清（依赖顺序与创建顺序相反）
        for (let i = cleanups.length - 1; i >= 0; i--) {
            try { cleanups[i](); } catch (e) { console.error('[scope] 清理失败', e); }
        }
        cleanups.length = 0;
    };

    return { defer, on, delegate, setTimeout: setTimeout_, clearTimeout: clearTimeout_, setInterval: setInterval_, debounce, isDisposed, dispose };
}

/**
 * 组件级状态：值 + 订阅。
 * 页面用它替代模块级 let。状态随作用域销毁，天然不会跨页泄漏。
 */
export function createStore(initial) {
    let value = initial;
    const subs = new Set();
    return {
        get: () => value,
        set(next) {
            value = typeof next === 'function' ? next(value) : next;
            subs.forEach(fn => { try { fn(value); } catch (e) { console.error('[store] 订阅回调异常', e); } });
            return value;
        },
        /** 订阅变更，返回退订函数 */
        subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
        clear() { subs.clear(); }
    };
}
