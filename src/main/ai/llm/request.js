/**
 * LLM 请求/传输层（P4 从 ai.js 原样迁出）：请求构造 + 上下文压缩 + 校准 + 摘要缓存 + 重试 + 超窗自愈。
 * 行为逐字不变：ctxCompress.prepareOutbound 的入参与预算、退避、错误解析、归一出口全部保留。
 * 依赖 store / ctxCompress 单例；buildMessages（唯一置顶 system）仍留 ai.js。
 */
const store = require('../../store');
const ctxCompress = require('../../ctxCompress');
const protocol = require('./protocol');

const { openaiBody, anthropicBody, normalizeResponse } = protocol;

/** 非流式总超时（毫秒）：思考型模型完整响应可超 2 分钟，给足余量 */
const TIMEOUT_MS = 300000;
/** 流式空闲超时（毫秒）：每收到数据重置倒计时，持续传输不中断；
 *  扩展思考模型在重负载服务上首 token 可能延迟 2+ 分钟 */
const IDLE_MS = 180000;

/** 合并超时信号与用户中止信号（AbortSignal.any 不可用时手动桥接） */
function combineSignals(signals) {
    const list = signals.filter(Boolean);
    if (list.length <= 1) return list[0];
    if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
    const ctrl = new AbortController();
    for (const s of list) {
        if (s.aborted) { ctrl.abort(s.reason); break; }
        s.addEventListener('abort', () => ctrl.abort(s.reason), { once: true });
    }
    return ctrl.signal;
}

/** 流式空闲看门狗：仅连续 ms 无数据才 abort；touch() 重置倒计时，stop() 结束清理 */
function idleWatchdog(ms) {
    const ctrl = new AbortController();
    let timer = null;
    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => ctrl.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    };
    arm();
    return { signal: ctrl.signal, touch: arm, stop: () => clearTimeout(timer) };
}

/** 构造 fetch 入参：按协议选择 URL / 鉴权头 / 请求体。
 *  C 线收口：设置了 contextLimit 时先过压缩管道 + 硬校验，绝不超限发送。
 *  noCompress：摘要子调用自身专用（防递归）。 */
async function requestSpec(cfg, messages, options = {}) {
    const { stream = false, model, tools = null, toolChoice = null, signal, noCompress = false, onCompressed, ctxLimitOverride = 0 } = options;
    let finalMessages = messages;
    // 超窗自愈重试时以服务端回报的真实窗口收紧（只紧不松）
    const limit = ctxLimitOverride ? Math.min(ctxLimitOverride, cfg.contextLimit || ctxLimitOverride) : cfg.contextLimit;
    if (!noCompress && limit) {
        // tools schema 随请求发送但不进 messages：必须从预算扣除，否则 Agent 轮系统性低估
        const toolsReserve = tools ? ctxCompress.estimateText(JSON.stringify(tools)) : 0;
        const prep = await ctxCompress.prepareOutbound(messages, {
            limit,
            outputReserve: outputReserveOf(cfg) + toolsReserve,
            factor: calibFactor(cfg),
            summarize: range => summarizeRange(cfg, range, model),
            cache: { get: ctxCacheGet, set: ctxCacheSet }
        });
        finalMessages = prep.messages;
        if (prep.info && typeof onCompressed === 'function') onCompressed(prep.info);
    }
    const anthropic = cfg.protocol === 'anthropic';
    const body = anthropic
        ? anthropicBody(cfg, finalMessages, { stream, model, tools, toolChoice })
        : openaiBody(cfg, finalMessages, { stream, model, tools, toolChoice });
    const headers = { 'Content-Type': 'application/json' };
    let url;
    if (anthropic) {
        url = cfg.baseURL.replace(/\/v1$/, '') + '/v1/messages';
        headers['x-api-key'] = cfg.apiKey;
        headers['anthropic-version'] = '2023-06-01';
    } else {
        url = `${cfg.baseURL}/chat/completions`;
        headers['Authorization'] = `Bearer ${cfg.apiKey}`;
    }
    return {
        url,
        sentMessages: finalMessages,
        init: {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal
        }
    };
}

/** 输出预留：anthropic 思考开启 = budget+4096（与 anthropicBody 联动），否则 4096 */
function outputReserveOf(cfg) {
    if (cfg.protocol === 'anthropic' && cfg.thinking === 'on') {
        return (protocol.EFFORT_BUDGET[cfg.thinkingEffort || 'high'] || 16384) + 4096;
    }
    return 4096;
}

/** 摘要缓存（db.aiCtxSummaries，200 条 LRU，D12）：区间内容 sha256 为键；
 *  original 存原文供 search_context/decompress 回查（C6） */
function ctxCacheGet(key) {
    const list = store.get('aiCtxSummaries') || [];
    const hit = list.find(x => x.key === key);
    if (!hit) return null;
    hit.lastUsed = Date.now();
    store.persist();
    return hit.summary;
}
function ctxCacheSet(key, summary, original) {
    let list = (store.get('aiCtxSummaries') || []).filter(x => x.key !== key);
    list.push({ key, summary, original: original || '', createdAt: Date.now(), lastUsed: Date.now() });
    if (list.length > 200) {
        list.sort((a, b) => a.lastUsed - b.lastUsed);
        list = list.slice(list.length - 200);
    }
    store.set('aiCtxSummaries', list);
}

/* ---------------- usage 校准环（估算器偏差收敛，借鉴 billion-context） ---------------- */

const calibKey = cfg => cfg.profileId || 'custom';
function calibFactor(cfg) {
    const c = (store.get('aiCalib') || {})[calibKey(cfg)];
    return c && Number.isFinite(c.factor) ? Math.min(Math.max(c.factor, 0.5), 2) : 1;
}
/** 用真实 prompt_tokens 修正估算系数（EMA 0.7/0.3，异常样本丢弃） */
function calibUpdate(cfg, estimated, promptTokens) {
    const actual = Number(promptTokens);
    if (!actual || !estimated || estimated < 20) return;
    const ratio = actual / estimated;
    if (ratio < 0.2 || ratio > 5) return;
    const key = calibKey(cfg);
    const all = store.get('aiCalib') || {};
    const prev = all[key] || { factor: 1, samples: 0 };
    const factor = Math.min(Math.max(prev.factor * 0.7 + ratio * 0.3, 0.5), 2);
    all[key] = { factor: Number(factor.toFixed(3)), samples: (prev.samples || 0) + 1, updatedAt: Date.now() };
    store.set('aiCalib', all);
}

/** L2 摘要子调用：结构化摘要提示词；noCompress 防递归；失败由管道落 L3 */
async function summarizeRange(cfg, range, model) {
    const sys = '你是对话压缩器。把给定的对话片段折叠成结构化摘要，依次保留：任务目标 / 已确认事实 / 已执行工具与关键结论 / 未决事项。只输出摘要正文，不超过 300 字，不要编造片段中没有的内容。';
    const payload = range.map(m => `${m.role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')}`).join('\n').slice(0, 12000);
    const spec = await requestSpec(cfg, [{ role: 'system', content: sys }, { role: 'user', content: payload }], { stream: false, model, noCompress: true });
    const { res } = await fetchWithRetry(spec.url, spec.init, {});
    const json = await res.json();
    const text = normalizeResponse(json, cfg.protocol).content || '';
    if (!text.trim()) throw new Error('摘要为空');
    return text.trim().slice(0, 2000);
}

/** 统一的错误解析：提炼各家返回体中的 message（Anthropic 为 {error:{message}}，OpenAI 同形）；
 *  顺带解析超窗报错里的真实输入 token 计数（供校准环立即修正） */
async function httpError(res) {
    const text = await res.text().catch(() => '');
    let detail = text;
    try { detail = JSON.parse(text).error?.message || text; } catch (e) { /* 保持原文 */ }
    const err = new Error(`AI 接口错误 ${res.status}：${detail}`);
    err.status = res.status;
    // OpenAI/DeepSeek 括号句式 与 SGLang/LiteLLM 冒号句式
    const m = String(detail).match(/requested(?: a total of)? (\d+) tokens\s*[:(]?\s*(?:(\d+) in the messages|(\d+) tokens from the input messages)/i);
    if (m) err.inputTokens = Number(m[2] || m[3] || 0) || undefined;
    // llama.cpp 句式：request (N tokens) exceeds the available context size (M tokens)
    const lc = String(detail).match(/request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i);
    if (lc) { err.inputTokens = Number(lc[1]); err.contextSize = Number(lc[2]); }
    // OpenAI 句式顺带回报模型窗口总量（供无 contextLimit 时自愈重试启用压缩）
    const oc = String(detail).match(/maximum context length is (\d+) tokens/i);
    if (oc) err.contextSize = Number(oc[1]);
    return err;
}

/**
 * 带自动重试的 fetch：仅对瞬时故障（超时 / 网络抖动 / 5xx / 429）重试，
 * 最多 2 次递增退避（800ms / 2400ms，D9）；用户主动中止与 4xx 业务错误不重试。
 * 重试前回调 onRetry 供界面/日志提示。
 * 超时策略：opts.idle（流式）用空闲看门狗，持续有数据不中断；否则总超时。
 * 每次尝试独立计时，重试不受上一次已 abort 的信号影响。
 * @returns {Promise<{res: Response, watchdog: object|null}>} 流式调用方负责 touch/stop
 */
const RETRY_BACKOFFS = [800, 2400];
async function fetchWithRetry(url, init, opts = {}) {
    const attempt = async () => {
        const wd = opts.idle ? idleWatchdog(IDLE_MS) : null;
        try {
            const signal = combineSignals([wd ? wd.signal : AbortSignal.timeout(TIMEOUT_MS), opts.signal]);
            const res = await fetch(url, { ...init, signal });
            if (!res.ok) {
                const err = await httpError(res);
                err.retryable = res.status >= 500 || res.status === 429;
                // 网关把「模型输出的 tool_calls 解析失败」包成 500：确定性坏输出，重试只会原样再失败
                if (res.status >= 500 && /(?:tool|function)[_ -]?call/i.test(err.message) && /pars|json|invalid|解析|格式/i.test(err.message)) {
                    err.retryable = false;
                }
                throw err;
            }
            return { res, watchdog: wd };
        } catch (err) {
            if (wd) wd.stop();
            // fetch failed 只说半句话：把 undici 的 cause（ENOTFOUND/ECONNRESET/TLS 等）拼进消息，工单报告可直接定位网络根因
            if (err && err.cause && !err.retryable && String(err.message || '').includes('fetch failed')) {
                const c = err.cause;
                err.message = `${err.message}：${c.code || c.errno || c.message || '未知底层原因'}`;
            }
            throw err;
        }
    };
    for (let i = 0; ; i++) {
        try {
            return await attempt();
        } catch (err) {
            if (opts.signal && opts.signal.aborted) throw err;          // 用户中止：不重试
            // POST 超时不能盲目重放，模型可能已经开始生成或执行工具。
            // 网络连接在收到响应前失败仍按原策略重试。
            if (err.name === 'TimeoutError') {
                // 非流式路径：总超时到达（流式路径的空闲超时由看门狗在调用层捕获）
                throw Object.assign(
                    new Error(`AI 接口请求超时（${Math.round(TIMEOUT_MS / 60000)} 分钟），请检查网络连接与模型服务；若使用思考型模型，可切换为流式模式（面板默认）`),
                    { name: 'TimeoutError' }
                );
            }
            const transient = err.retryable ||
                /timeout|aborted|network|fetch failed|ECONNRESET|ETIMEDOUT|socket|UND_ERR/i.test(err.message || '');
            if (!transient || i >= RETRY_BACKOFFS.length) throw err;
            if (typeof opts.onRetry === 'function') opts.onRetry(err.message);
            await new Promise(r => setTimeout(r, RETRY_BACKOFFS[i]));
            if (opts.signal && opts.signal.aborted) throw err;
        }
    }
}

/** 发送 + 超窗自愈统一出口：400 超窗时把校准系数立即抬到实测比例（不等 EMA 收敛），
 *  再强制压缩重试一次；无窗口信息可收紧时保持原错误。返回 {spec, res, watchdog}。 */
async function fetchWithCtxRecovery(cfg, messages, specOpts, fetchOpts = {}) {
    let spec = await requestSpec(cfg, messages, specOpts);
    try {
        const { res, watchdog } = await fetchWithRetry(spec.url, spec.init, fetchOpts);
        return { spec, res, watchdog };
    } catch (err) {
        if (!(err && err.status === 400 && err.inputTokens) || (fetchOpts.signal && fetchOpts.signal.aborted)) throw err;
        const raw = ctxCompress.estimateMessages(spec.sentMessages);
        const key = calibKey(cfg);
        const all = store.get('aiCalib') || {};
        const prev = all[key] || { factor: 1, samples: 0 };
        let raised = false;
        if (raw >= 20) {
            const ratio = err.inputTokens / raw;
            if (ratio > prev.factor) {
                all[key] = { factor: Number(Math.min(ratio, 2).toFixed(3)), samples: prev.samples || 0, updatedAt: Date.now() };
                store.set('aiCalib', all);
                raised = true;
            }
        }
        const newLimit = err.contextSize ? Math.min(err.contextSize, cfg.contextLimit || err.contextSize) : cfg.contextLimit;
        const tightened = !!newLimit && newLimit < (cfg.contextLimit || Infinity);
        // 压缩已启用且系数/窗口都没变化 → 重试只会原样再撞墙，保留原错误
        if (!newLimit || (!raised && !tightened)) throw err;
        if (typeof fetchOpts.onRetry === 'function') fetchOpts.onRetry(`上下文超窗（实际 ${err.inputTokens} tokens），已自动压缩重试`);
        spec = await requestSpec(cfg, messages, { ...specOpts, ctxLimitOverride: err.contextSize || 0 });
        const { res, watchdog } = await fetchWithRetry(spec.url, spec.init, fetchOpts);
        return { spec, res, watchdog };
    }
}

module.exports = {
    TIMEOUT_MS, IDLE_MS, combineSignals, idleWatchdog,
    requestSpec, outputReserveOf, ctxCacheGet, ctxCacheSet,
    calibKey, calibFactor, calibUpdate, summarizeRange, httpError,
    RETRY_BACKOFFS, fetchWithRetry, fetchWithCtxRecovery
};
