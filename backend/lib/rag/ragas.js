/**
 * lib/rag/ragas.js
 *
 * RAGAS evaluation metrics (same definitions as the `ragas` Python library), computed with the
 * project's Qwen model as the judge and the local embedder. Reference-free, so they work on
 * live questions without a ground-truth answer:
 *
 *  faithfulness       = supported statements / all statements in the answer
 *                       (the answer is split into atomic claims, each checked against the context)
 *  answer_relevancy   = mean cosine(question, questions generated back from the answer)
 *                       × 0 when the answer is non-committal ("I don't know", evasive)
 *  context_precision  = Σ_k precision@k · v_k / Σ v_k   (v_k = 1 if retrieved chunk k was useful)
 *                       — rewards retrieval that ranks the useful chunks first
 *
 * Thresholds (env, 0–1): RAGAS_MIN_FAITHFULNESS 0.8, RAGAS_MIN_RELEVANCY 0.7, RAGAS_MIN_CONTEXT_PRECISION 0.5
 */
const { invokeLLM } = require('../llmClient');
const { embed, cosine } = require('./embedder');

const THRESHOLDS = {
    faithfulness: Number(process.env.RAGAS_MIN_FAITHFULNESS) || 0.8,
    answer_relevancy: Number(process.env.RAGAS_MIN_RELEVANCY) || 0.7,
    context_precision: Number(process.env.RAGAS_MIN_CONTEXT_PRECISION) || 0.5
};

const numbered = contexts => contexts.map((c, i) => `[${i + 1}] ${c.text}`).join('\n\n');
const round = x => Math.round(x * 1000) / 1000;

/**
 * factsOnly: score only statements of fact (numbers, rankings, comparisons, trends, what a document says)
 * and ignore recommendations, opinions and general best practice — used to ground the advisor's answers.
 */
async function faithfulness(answer, contexts, { factsOnly = false } = {}) {
    const r = await invokeLLM(
        'You are a strict RAGAS faithfulness judge. Return only JSON.',
        `CONTEXT:\n${numbered(contexts)}\n\nANSWER:\n${answer}\n\n` +
        'Step 1: break the ANSWER into short standalone factual statements (ignore citation markers like [2], headings, greetings and formatting).\n' +
        (factsOnly ? 'Only include statements that claim a FACT about the data or documents (numbers, rankings, comparisons, trends, what a document says). ' +
            'Do NOT include recommendations, suggested actions, expected impacts, opinions, or statements labelled as general practice.\n' : '') +
        'Step 2: for each statement give verdict 1 if it can be directly inferred from the CONTEXT, else 0. Be strict: numbers, names and dates must match.\n' +
        'Return {"statements":[{"statement":"...","verdict":1}]}',
        { json: true, maxTokens: factsOnly ? 2500 : 1500, temperature: 0, reasoningEffort: factsOnly ? 'low' : undefined }
    );
    const st = (Array.isArray(r.statements) ? r.statements : []).filter(s => s && s.statement);
    if (!st.length) return { score: 1, unsupported: [] };
    const ok = st.filter(s => Number(s.verdict) === 1).length;
    return { score: ok / st.length, unsupported: st.filter(s => Number(s.verdict) !== 1).map(s => s.statement) };
}

async function answerRelevancy(question, answer) {
    const r = await invokeLLM(
        'You are a RAGAS answer-relevancy judge. Return only JSON.',
        `ANSWER:\n${answer}\n\nWrite 3 different questions that this answer directly answers. ` +
        'Also set noncommittal to 1 if the answer is evasive, vague or says it does not know, else 0.\n' +
        'Return {"questions":["...","...","..."],"noncommittal":0}',
        { json: true, maxTokens: 500, temperature: 0.2 }
    );
    const qs = (Array.isArray(r.questions) ? r.questions : []).filter(q => typeof q === 'string' && q.trim()).slice(0, 3);
    if (!qs.length) return { score: 0, noncommittal: Number(r.noncommittal) === 1 };
    const [qv, ...gv] = await embed([question, ...qs], { query: true });
    const sim = gv.reduce((s, v) => s + cosine(qv, v), 0) / gv.length;
    const noncommittal = Number(r.noncommittal) === 1;
    return { score: noncommittal ? 0 : Math.max(0, sim), noncommittal };
}

async function contextPrecision(question, answer, contexts) {
    const r = await invokeLLM(
        'You are a RAGAS context-precision judge. Return only JSON.',
        `QUESTION: ${question}\n\nANSWER: ${answer}\n\nRETRIEVED CONTEXTS (in rank order):\n${numbered(contexts)}\n\n` +
        `For each of the ${contexts.length} contexts, give 1 if it was useful for arriving at the answer, else 0.\n` +
        `Return {"verdicts":[${contexts.map(() => '0').join(',')}]} with exactly ${contexts.length} numbers in order.`,
        { json: true, maxTokens: 400, temperature: 0 }
    );
    const v = contexts.map((_, i) => (Number((r.verdicts || [])[i]) === 1 ? 1 : 0));
    const relevant = v.reduce((a, b) => a + b, 0);
    if (!relevant) return { score: 0, verdicts: v };
    let hits = 0, sum = 0;
    v.forEach((vk, k) => { if (vk) { hits++; sum += hits / (k + 1); } });
    return { score: sum / relevant, verdicts: v };
}

/** evaluate({ question, answer, contexts }) → { faithfulness, answer_relevancy, context_precision, passed, failing, unsupported, verdicts } */
async function evaluate({ question, answer, contexts }) {
    const [f, a, c] = await Promise.all([
        faithfulness(answer, contexts),
        answerRelevancy(question, answer),
        contextPrecision(question, answer, contexts)
    ]);
    const scores = { faithfulness: round(f.score), answer_relevancy: round(a.score), context_precision: round(c.score) };
    const failing = Object.keys(THRESHOLDS).filter(k => scores[k] < THRESHOLDS[k]);
    return {
        ...scores,
        overall: round((scores.faithfulness + scores.answer_relevancy + scores.context_precision) / 3),
        passed: failing.length === 0,
        failing,
        unsupported: f.unsupported,
        noncommittal: a.noncommittal,
        verdicts: c.verdicts
    };
}

module.exports = { evaluate, faithfulness, THRESHOLDS };
