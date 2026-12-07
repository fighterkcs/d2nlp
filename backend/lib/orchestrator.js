/**
 * lib/orchestrator.js — decides HOW to answer each question, then runs the right agent.
 *
 *   docs    → RAG over the uploaded documents          (lib/rag/ragGraph.js)
 *   data    → one Text-to-SQL answer (+ a suggestion)  (lib/sqlAgentGraph.js)
 *   advice  → multi-analysis diagnosis + recommendations, using data and documents (lib/advisorGraph.js)
 *
 * The header switch ("Answer from documents / default data") is the user's PREFERENCE for factual questions.
 * Questions asking for improvement, recommendations or a diagnosis always go to the advisor, and an
 * explicit mention of the documents goes to the documents — so "how can I improve this?" after a document
 * answer still analyses the data. A document question that finds nothing falls back to the data.
 */
const { invokeLLM } = require('./llmClient');
const { runAgent } = require('./sqlAgentGraph');
const { runAdvisor } = require('./advisorGraph');
const { runRag } = require('./rag/ragGraph');
const { search, getStatus } = require('./rag/vectorStore');
const { buildMetadata } = require('./metadata');

// improvement / recommendation / diagnosis wording
const ADVICE_RE = new RegExp([
    '\\b(improve|improving|improvement|increase|boost|grow|optimi[sz]e|maximi[sz]e|minimi[sz]e|reduce|lower|cut down)\\b',
    '\\b(recommend|recommendations?|suggest|suggestions?|advice|advise|strateg(y|ies)|action plan|next steps|game plan|tips)\\b',
    '\\bwhat (should|can|could) (i|we)\\b', '\\bhow (can|do|should|could|might) (i|we)\\b', '\\bshould (i|we)\\b',
    '\\bwhy (is|are|did|does|do|has|have|was|were)\\b', '\\bwhat(\'s| is) (wrong|going on|driving|causing|holding)\\b',
    '\\b(root cause|insights?|opportunit(y|ies)|underperform\\w*|losing|wasting|waste|bottleneck|health check|diagnos\\w*)\\b',
    '\\b(where|which \\w+) should\\b', '\\b(focus on|prioriti[sz]e|allocate|reallocat\\w*|shift (the )?budget)\\b'
].join('|'), 'i');

const DOC_RE = /\b(documents?|docs?|files?|pdfs?|uploaded|upload|attachments?|according to the|in the (report|handbook|policy|deck|plan|brief|image|photo|picture))\b/i;

const isAdvice = q => ADVICE_RE.test(q);

/** Decides docs | data | advice for one question. */
async function route({ question, source, turns, db }) {
    const docs = getStatus().docs || [];
    if (isAdvice(question)) return 'advice';
    if (!docs.length) return 'data';

    const named = docs.some(d => question.toLowerCase().includes(d.name.toLowerCase().replace(/\.[^.]+$/, '')));
    if (DOC_RE.test(question) || named) return 'docs';
    if (source !== 'docs') return 'data';

    // "Answer from documents" is selected: still send clear database questions to the data
    const hits = await search(question, 3).catch(() => []);
    const meta = buildMetadata(db);
    try {
        const r = await invokeLLM(
            'You route questions in an analytics assistant. Return only JSON: {"route":"docs|data"}.\n' +
            'docs = the answer is content of the uploaded documents (facts, policies, text, figures written in a file).\n' +
            'data = a number, list, ranking or trend computed from the database.\n' +
            'When unsure, prefer docs (the user selected "answer from documents").',
            [
                `DATABASE: ${meta.database.name} — ${meta.database.description || ''} Tables: ${meta.tables.map(t => t.name).join(', ')}`,
                `UPLOADED DOCUMENTS: ${docs.map(d => d.name).join(', ')}`,
                `BEST DOCUMENT MATCH (similarity ${hits[0] ? hits[0].score.toFixed(2) : 'n/a'}): ${hits[0] ? hits[0].text.slice(0, 300) : '(none)'}`,
                turns.length ? `PREVIOUS TURN: ${turns[turns.length - 1].question} (answered from ${turns[turns.length - 1].route})` : '',
                `QUESTION: ${question}`
            ].filter(Boolean).join('\n'),
            { json: true, maxTokens: 60, temperature: 0 }
        );
        return r.route === 'data' ? 'data' : 'docs';
    } catch {
        return hits[0]?.score >= 0.5 ? 'docs' : 'data';
    }
}

/**
 * answer({ question, source, db, thread }) → unified response for the chat.
 * thread: { history (SQL follow-ups), docHistory (RAG follow-ups), turns (all routes) }
 */
async function answer({ question, source, db, thread }) {
    const r = await route({ question, source, turns: thread.turns, db });
    console.log(`\n[Router] "${question}" → ${r}${source === 'docs' ? ' (docs selected)' : ''}`);

    if (r === 'docs') {
        const rag = await runRag({ question, history: thread.docHistory });
        if (!rag.notFound) {
            return { route: 'docs', content: rag.content, sources: rag.sources, metrics: rag.metrics, attempts: rag.attempts, standalone: rag.standalone, rows: [], sql: null, title: question };
        }
        console.log('[Router] Not in the documents → trying the database');
        const viaData = await runAgent({ question, dbPath: db, history: thread.history, forceQuery: true });
        if (!viaData.sql) return { route: 'docs', content: rag.content, notFound: true, rows: [], sql: null };
        const d = dataResult(viaData);
        return { route: 'data', ...d, content: `_Not found in your documents, so this comes from the database._\n\n${d.content}` };
    }

    if (r === 'advice') {
        const a = await runAdvisor({ question, dbPath: db, turns: thread.turns });
        return { route: 'advice', ...a };
    }

    return { route: 'data', ...dataResult(await runAgent({ question, dbPath: db, history: thread.history, forceQuery: true })) };
}

const dataResult = d => ({
    content: d.content, visualization: d.visualization, sql: d.sql, rows: d.rows, title: d.title,
    analysisQuestion: d.analysisQuestion, retries: d.retries
});

module.exports = { answer, route, isAdvice };
