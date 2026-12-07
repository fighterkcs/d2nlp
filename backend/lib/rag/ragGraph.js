/**
 * lib/rag/ragGraph.js — LangGraph agent that answers from the uploaded documents.
 *
 *  START → condense → retrieve → generate → evaluate ─┬─ passed (RAGAS ≥ thresholds) ──► finalize → END
 *                        ▲                             ├─ attempts left ─► refine ─┘ (feedback, rewritten
 *                        └─────────────────────────────┘                             query, wider k)
 *                                                      └─ out of attempts ──────────► finalize (best attempt)
 *
 *  condense  – turns a follow-up ("and the second one?") into a standalone question using the chat history
 *  retrieve  – FAISS top-k over the document chunks
 *  generate  – Qwen answers ONLY from the numbered chunks, citing them as [n]
 *  evaluate  – RAGAS faithfulness / answer relevancy / context precision
 *  refine    – builds feedback from the failing metrics (unsupported claims, off-topic, weak retrieval)
 *  finalize  – returns the best-scoring attempt, its sources and its scores
 *
 *   RAG_TOP_K (default 6), RAG_MAX_ATTEMPTS (default 3)
 */
const { StateGraph, Annotation, START, END } = require('@langchain/langgraph');
const { invokeLLM } = require('../llmClient');
const { search } = require('./vectorStore');
const { evaluate, THRESHOLDS } = require('./ragas');

const TOP_K = Number(process.env.RAG_TOP_K) || 6;
const MAX_K = 16;
const MAX_ATTEMPTS = Number(process.env.RAG_MAX_ATTEMPTS) || 3;
const NOT_FOUND = 'NOT_FOUND';

const last = (_, b) => b;
const State = Annotation.Root({
    question: Annotation(),
    history: Annotation({ reducer: last, default: () => [] }),
    standalone: Annotation(),
    searchQuery: Annotation(),
    k: Annotation({ reducer: last, default: () => TOP_K }),
    contexts: Annotation({ reducer: last, default: () => [] }),
    answer: Annotation(),
    metrics: Annotation(),
    feedback: Annotation(),
    attempt: Annotation({ reducer: last, default: () => 1 }),
    attempts: Annotation({ reducer: (a, b) => a.concat(b), default: () => [] }),
    result: Annotation()
});

const fmtSource = c => `${c.docName}${c.page ? ` · p.${c.page}` : ''}`;

async function condense(state) {
    if (!state.history.length) return { standalone: state.question, searchQuery: state.question };
    const convo = state.history.slice(-4).map(h => `User: ${h.question}\nAssistant: ${h.answer.slice(0, 400)}`).join('\n\n');
    let q = await invokeLLM(
        'Rewrite the user\'s latest message as one standalone question that can be understood without the conversation. If it is already standalone, return it unchanged. Return only the question.',
        `CONVERSATION:\n${convo}\n\nLATEST MESSAGE: ${state.question}`,
        { maxTokens: 120, temperature: 0 }
    ).catch(() => state.question);
    q = String(q).split('\n')[0].replace(/^["']|["']$/g, '').trim() || state.question;
    return { standalone: q, searchQuery: q };
}

async function retrieve(state) {
    const hits = await search(state.searchQuery, state.k);
    // keep anything plausibly related; very weak matches only add noise
    const contexts = hits.filter((h, i) => i < 2 || h.score >= 0.3);
    return { contexts };
}

async function generate(state) {
    if (!state.contexts.length) return { answer: NOT_FOUND };
    const ctx = state.contexts.map((c, i) => `[${i + 1}] (${fmtSource(c)})\n${c.text}`).join('\n\n');
    const text = await invokeLLM(
        'You answer questions using ONLY the provided document excerpts.\n' +
        '- Every fact must come from the excerpts; cite them inline like [1] or [2][3].\n' +
        '- Be direct: lead with the answer, then supporting detail. Use Markdown (short paragraphs, bullets, or a small table when comparing).\n' +
        '- Do not add outside knowledge, guesses or filler.\n' +
        `- If the excerpts do not contain the answer, reply with exactly ${NOT_FOUND}.`,
        `EXCERPTS:\n${ctx}\n\nQUESTION: ${state.standalone}` +
        (state.feedback ? `\n\nYOUR PREVIOUS ATTEMPT WAS REJECTED BY THE QUALITY CHECK:\n${state.feedback}\nWrite an improved answer.` : ''),
        { maxTokens: 1200, temperature: state.attempt > 1 ? 0.3 : 0.1 }
    );
    return { answer: text.trim() };
}

async function evaluateNode(state) {
    const notFound = !state.answer || state.answer.replace(/[^A-Z_]/g, '') === NOT_FOUND || state.answer.startsWith(NOT_FOUND);
    if (notFound) {
        const metrics = { faithfulness: 0, answer_relevancy: 0, context_precision: 0, overall: 0, passed: false, failing: ['not_found'], unsupported: [] };
        return { metrics, attempts: [{ answer: null, contexts: state.contexts, metrics, notFound: true }] };
    }
    const metrics = await evaluate({ question: state.standalone, answer: state.answer, contexts: state.contexts });
    console.log(`[RAG] Attempt ${state.attempt}: faithfulness ${metrics.faithfulness}, relevancy ${metrics.answer_relevancy}, context precision ${metrics.context_precision} → ${metrics.passed ? 'pass' : 'retry'}`);
    return { metrics, attempts: [{ answer: state.answer, contexts: state.contexts, metrics, notFound: false }] };
}

async function refine(state) {
    const m = state.metrics;
    const notes = [];
    let { k, searchQuery } = state;

    if (m.failing.includes('faithfulness') && m.unsupported.length) {
        notes.push(`These statements are NOT supported by the excerpts — remove or correct them:\n${m.unsupported.slice(0, 8).map(s => `- ${s}`).join('\n')}`);
    }
    if (m.failing.includes('answer_relevancy')) notes.push('The answer did not address the question directly. Answer exactly what was asked, first, without hedging.');

    // weak or missing retrieval → search again with a richer query and more chunks
    if (m.failing.includes('context_precision') || m.failing.includes('not_found')) {
        const rewritten = await invokeLLM(
            'Rewrite the question as a search query for a document index: include key terms, likely synonyms and related phrasing. Return only the query.',
            state.standalone, { maxTokens: 80, temperature: 0.2 }
        ).catch(() => state.standalone);
        searchQuery = `${state.standalone} ${String(rewritten).split('\n')[0]}`.slice(0, 500);
        k = Math.min(k + 4, MAX_K);
    }
    return { feedback: notes.join('\n\n'), k, searchQuery, attempt: state.attempt + 1 };
}

function finalize(state) {
    const scored = state.attempts.filter(a => !a.notFound);
    if (!scored.length) {
        return {
            result: {
                content: "I couldn't find this in the uploaded documents. Try rephrasing, or switch to **Default data** to ask the database.",
                sources: [], metrics: null, attempts: state.attempts.length, notFound: true
            }
        };
    }
    // prefer an attempt that passed, then the highest overall score
    const best = scored.slice().sort((a, b) => (b.metrics.passed - a.metrics.passed) || (b.metrics.overall - a.metrics.overall))[0];

    const cited = new Set([...best.answer.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1])));
    const sources = best.contexts
        .map((c, i) => ({ n: i + 1, name: c.docName, page: c.page, score: Math.round(c.score * 1000) / 1000, excerpt: c.text.slice(0, 240) }))
        .filter(s => cited.has(s.n) || (!cited.size && s.n <= 3));

    let content = best.answer;
    if (!best.metrics.passed) {
        content += `\n\n> ⚠️ Low confidence: after ${state.attempts.length} attempt(s) the answer still scored below the quality threshold (${best.metrics.failing.join(', ').replace(/_/g, ' ')}). Check the cited sources.`;
    }
    const { unsupported, verdicts, ...metrics } = best.metrics;
    return { result: { content, sources, metrics: { ...metrics, thresholds: THRESHOLDS }, attempts: state.attempts.length, notFound: false } };
}

const graph = new StateGraph(State)
    .addNode('condense', condense)
    .addNode('retrieve', retrieve)
    .addNode('generate', generate)
    .addNode('evaluate', evaluateNode)
    .addNode('refine', refine)
    .addNode('finalize', finalize)
    .addEdge(START, 'condense')
    .addEdge('condense', 'retrieve')
    .addEdge('retrieve', 'generate')
    .addEdge('generate', 'evaluate')
    .addConditionalEdges('evaluate', s => (s.metrics.passed || s.attempt >= MAX_ATTEMPTS ? 'finalize' : 'refine'), ['finalize', 'refine'])
    .addEdge('refine', 'retrieve')
    .addEdge('finalize', END)
    .compile();

/** runRag({ question, history }) → { content, sources, metrics, attempts, standalone, notFound } */
async function runRag({ question, history = [] }) {
    const s = await graph.invoke({ question, history }, { recursionLimit: 40 });
    return { ...s.result, standalone: s.standalone };
}

module.exports = { runRag };
