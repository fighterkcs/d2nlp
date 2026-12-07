/**
 * lib/llmClient.js
 *
 * Single LLM client: Qwen on the HuggingFace Inference Router
 * (OpenAI-compatible /chat/completions endpoint).
 *
 *   HF_TOKEN   – HuggingFace access token (needs Inference Provider credits)
 *   HF_MODEL   – default Qwen/Qwen3.8-27B (mid-size, strong at SQL, widely served)
 *   VISION_MODEL – default Qwen/Qwen3-VL-8B-Instruct (describes uploaded images for RAG)
 *   LLM_BASE_URL – default https://router.huggingface.co/v1 (override only for testing)
 */

const HF_TOKEN = process.env.HF_TOKEN;
const HF_MODEL = process.env.HF_MODEL || 'Qwen/Qwen3.8-27B';
const VISION_MODEL = process.env.VISION_MODEL || 'Qwen/Qwen3-VL-8B-Instruct';
const BASE_URL = (process.env.LLM_BASE_URL || 'https://router.huggingface.co/v1').replace(/\/$/, '');
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 90_000;
const REASONING_BUDGET = Number(process.env.LLM_REASONING_TOKENS) || 3000;

/** Removes Qwen "thinking" blocks and surrounding whitespace. */
function cleanContent(text) {
    return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();
}

/** Pulls a JSON object out of text that may be wrapped in markdown or prose. */
function extractJson(text) {
    let s = cleanContent(text);
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fence) s = fence[1].trim();
    const obj = s.match(/\{[\s\S]*\}/);
    if (obj) s = obj[0];
    try { return JSON.parse(s); } catch { return null; }
}

async function callOnce(messages, { temperature, maxTokens, model = HF_MODEL, reasoningEffort }) {
    if (!HF_TOKEN) throw new Error('HF_TOKEN is missing in .env.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        const res = await fetch(`${BASE_URL}/chat/completions`, {
            method: 'POST',
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${HF_TOKEN}` },
            // Qwen3 "thinks" first and that reasoning counts toward max_tokens, so add a reasoning allowance
            body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens + REASONING_BUDGET, ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}) })
        });
        const body = await res.text();
        if (!res.ok) {
            let msg = body.slice(0, 300);
            try { msg = JSON.parse(body).error?.message || JSON.parse(body).error || msg; } catch { /* keep raw */ }
            const err = new Error(`HuggingFace ${res.status}: ${msg}`);
            err.status = res.status;
            throw err;
        }
        const data = JSON.parse(body);
        const content = cleanContent(data?.choices?.[0]?.message?.content);
        if (!content) {
            const u = data?.usage || {};
            console.warn(`[LLM] Empty answer: finish=${data?.choices?.[0]?.finish_reason} prompt=${u.prompt_tokens} completion=${u.completion_tokens} reasoning=${u.completion_tokens_details?.reasoning_tokens} max=${maxTokens + REASONING_BUDGET} provider=${data?.provider || '?'}`);
            const err = new Error(`Model returned no answer text (finish_reason: ${data?.choices?.[0]?.finish_reason || 'unknown'}).`);
            err.status = 'empty';
            throw err;
        }
        return content;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * invokeLLM(system, user, { temperature, maxTokens, json, reasoningEffort })
 * reasoningEffort: 'low' | 'medium' | 'high' caps Qwen3's thinking (sent as reasoning_effort).
 * Returns text, or a parsed object when json=true. Retries once on 429/5xx
 * and once when JSON was requested but not returned.
 */
async function invokeLLM(system, user, { temperature = 0.1, maxTokens = 1200, json = false, reasoningEffort } = {}) {
    const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];

    let text;
    try {
        text = await callOnce(messages, { temperature, maxTokens, reasoningEffort });
    } catch (err) {
        if (err.status === 429 || err.status === 'empty' || err.status >= 500 || err.name === 'AbortError') {
            await new Promise(r => setTimeout(r, 1500));
            // out of tokens (runaway reasoning) → retry once with low reasoning effort and a bigger budget
            text = await callOnce(messages, err.status === 'empty'
                ? { temperature, maxTokens: maxTokens * 2, reasoningEffort: 'low' }
                : { temperature, maxTokens, reasoningEffort });
        } else {
            throw err;
        }
    }

    if (!json) return text;

    const parsed = extractJson(text);
    if (parsed) return parsed;

    messages.push({ role: 'assistant', content: text },
        { role: 'user', content: 'Return ONLY the JSON object, nothing else. Start with { and end with }.' });
    const retry = extractJson(await callOnce(messages, { temperature: 0, maxTokens, reasoningEffort: 'low' }));
    if (retry) return retry;
    throw new Error('The model did not return valid JSON.');
}

/** describeImage(dataUrl) → text: a factual description of an image plus any text in it (for RAG indexing). */
async function describeImage(dataUrl) {
    const messages = [{
        role: 'user',
        content: [
            { type: 'text', text: 'Describe this image factually and in detail for a search index: what it shows, every visible number, label, table value and piece of text (transcribe it), and what any chart or diagram says. No preamble.' },
            { type: 'image_url', image_url: { url: dataUrl } }
        ]
    }];
    return callOnce(messages, { temperature: 0, maxTokens: 900, model: VISION_MODEL });
}

module.exports = { invokeLLM, describeImage, HF_MODEL, VISION_MODEL };
