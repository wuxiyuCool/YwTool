/**
 * LLM 协议层（P4 从 ai.js 原样迁出）：请求体构造 + 响应归一化 + SSE 增量。
 * 纯函数，不依赖 store / ctxCompress。双协议在引擎内部归一化为 OpenAI 形状。
 * 行为逐字不变；唯一置顶 system 的合并（buildMessages）仍留 ai.js，不在本层。
 */

const parseArgs = raw => {
    if (!raw) return {};
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch (e) { return {}; }
};

/** effort 四档 → 各方言原生值（DeepSeek 官方无 medium，归一到 high） */
const EFFORT_OPENAI = { low: 'low', medium: 'medium', high: 'high', max: 'high' };
const EFFORT_DEEPSEEK = { low: 'low', medium: 'high', high: 'high', max: 'max' };
const EFFORT_BUDGET = { low: 2048, medium: 8192, high: 16384, max: 32768 };

/**
 * 采样/思考参数落到请求体（D2 护栏：thinking=on 时不发 temperature/top_p——
 * Anthropic 会 400、DeepSeek 不生效，一条规则覆盖所有方言）。
 * anthropic：thinking=on → budget_tokens 随 effort，max_tokens = budget + 4096。
 */
function applyParams(body, cfg, anthropic) {
    const thinking = cfg.thinking || 'default';
    const effort = cfg.thinkingEffort || 'high';
    if (thinking !== 'on') {
        if (cfg.temperature !== undefined) body.temperature = cfg.temperature;
        if (cfg.topP !== undefined) body.top_p = cfg.topP;
    }
    if (anthropic) {
        if (thinking === 'on') {
            const budget = EFFORT_BUDGET[effort] || 16384;
            body.thinking = { type: 'enabled', budget_tokens: budget };
            body.max_tokens = budget + 4096;
        }
        return;
    }
    const dialect = cfg.paramDialect || 'standard';
    if (dialect === 'deepseek') {
        if (thinking === 'on') {
            body.thinking = { type: 'enabled' };
            body.reasoning_effort = EFFORT_DEEPSEEK[effort] || 'high';
        } else if (thinking === 'off') {
            body.thinking = { type: 'disabled' };
        }
    } else if (dialect === 'qwen') {
        if (thinking !== 'default') body.chat_template_kwargs = { enable_thinking: thinking === 'on' };
    } else {
        if (thinking === 'on') body.reasoning_effort = EFFORT_OPENAI[effort] || 'high';
        else if (thinking === 'off') body.reasoning_effort = 'none';
    }
}

function openaiBody(cfg, messages, { stream, model, tools, toolChoice }) {
    const body = { model: model || cfg.model, messages, stream: !!stream };
    if (tools && tools.length) {
        body.tools = tools;
        body.tool_choice = toolChoice || 'auto';
    }
    applyParams(body, cfg, false);
    return body;
}

/** OpenAI 形状消息 → Anthropic messages（system 抽出、tool_calls→tool_use、tool→tool_result）
 *  扩展思考 + 工具轮：Anthropic 要求把带 signature 的 thinking 块原样回传，
 *  否则下一轮 /v1/messages 直接 400（thinking 块不签名会破坏工具决策链）。
 *  归一化侧把 thinking 块保存在 assistant 消息的 thinking_blocks 字段，此处还原。 */
function toAnthropicMessages(msgs) {
    const out = [];
    let pending = null;
    const flush = () => {
        if (pending) { out.push({ role: 'user', content: pending }); pending = null; }
    };
    for (const m of msgs) {
        if (m.role === 'tool') {
            pending = pending || [];
            pending.push({
                type: 'tool_result',
                tool_use_id: m.tool_call_id,
                content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
            });
            continue;
        }
        flush();
        if (m.role === 'assistant') {
            const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
            const thinks = Array.isArray(m.thinking_blocks)
                ? m.thinking_blocks.filter(b => b && b.thinking)
                : [];
            if (calls.length || thinks.length) {
                const blocks = [];
                thinks.forEach(b => blocks.push({
                    type: 'thinking', thinking: String(b.thinking),
                    signature: String(b.signature || '')
                }));
                if (m.content) blocks.push({ type: 'text', text: String(m.content) });
                calls.forEach(c => blocks.push({
                    type: 'tool_use', id: c.id,
                    name: c.function?.name, input: parseArgs(c.function?.arguments)
                }));
                out.push({ role: 'assistant', content: blocks });
            } else {
                out.push({ role: 'assistant', content: String(m.content || '') });
            }
        } else {
            out.push({ role: 'user', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
        }
    }
    flush();
    return out;
}

function anthropicBody(cfg, messages, { stream, model, tools, toolChoice }) {
    const sysParts = [];
    const conv = [];
    for (const m of messages) {
        if (m.role === 'system') { if (m.content) sysParts.push(String(m.content)); continue; }
        conv.push(m);
    }
    const body = {
        model: model || cfg.model,
        max_tokens: 4096,
        stream: !!stream,
        messages: toAnthropicMessages(conv)
    };
    if (sysParts.length) body.system = sysParts.join('\n\n');
    if (tools && tools.length) {
        body.tools = tools.map(t => ({
            name: t.function.name,
            description: t.function.description || '',
            input_schema: t.function.parameters || { type: 'object', properties: {} }
        }));
        body.tool_choice = toolChoice && toolChoice.function
            ? { type: 'tool', name: toolChoice.function.name }
            : { type: 'auto' };
    }
    applyParams(body, cfg, true);
    return body;
}

/** 响应归一化为 OpenAI 形状 {content, tool_calls}，Agent 循环无需感知协议 */
function normalizeResponse(json, protocol) {
    if (protocol === 'anthropic') {
        const blocks = Array.isArray(json.content) ? json.content : [];
        let text = '';
        let thinking = '';
        const thinkBlocks = [];
        const tool_calls = [];
        for (const b of blocks) {
            if (b.type === 'text') text += b.text || '';
            else if (b.type === 'thinking') {
                thinking += b.thinking || '';
                if (b.thinking) thinkBlocks.push({ thinking: b.thinking, signature: b.signature || '' });
            }
            else if (b.type === 'tool_use') {
                tool_calls.push({
                    id: b.id, type: 'function',
                    function: { name: b.name, arguments: JSON.stringify(b.input || {}) }
                });
            }
        }
        return {
            role: 'assistant', content: text,
            reasoning_content: thinking || undefined,
            thinking_blocks: thinkBlocks.length ? thinkBlocks : undefined,
            tool_calls: tool_calls.length ? tool_calls : undefined
        };
    }
    const msg = json.choices?.[0]?.message || {};
    return { ...msg, role: 'assistant' };
}

/** SSE 单行 data → 增量 {text, reasoning}（按协议解析；思考流与正文分离） */
function sseDelta(data, protocol) {
    try {
        const j = JSON.parse(data);
        if (protocol === 'anthropic') {
            if (j.type === 'content_block_delta') {
                if (j.delta?.type === 'text_delta') return { text: j.delta.text || '', reasoning: '' };
                if (j.delta?.type === 'thinking_delta') return { text: '', reasoning: j.delta.thinking || '' };
            }
            return { text: '', reasoning: '' };
        }
        const d = j.choices?.[0]?.delta || {};
        return { text: d.content || '', reasoning: d.reasoning_content || '' };
    } catch (e) { return { text: '', reasoning: '' }; }
}

module.exports = {
    parseArgs, EFFORT_BUDGET, applyParams,
    openaiBody, anthropicBody, toAnthropicMessages,
    normalizeResponse, sseDelta
};
