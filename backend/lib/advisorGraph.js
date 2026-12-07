/**
 * lib/advisorGraph.js — LangGraph "advisor" for marketing / program managers.
 *
 * Handles questions that need judgement, not a single number: "how can I improve ROAS?",
 * "why did revenue drop?", "where should we put more budget?", "how can I improve this?".
 *
 *  START → plan_analysis → gather_evidence → synthesize → check_grounding ─┬─ grounded ──► finalize → END
 *                                                 ▲                         └─ numbers not in evidence (≤ 2 tries)
 *                                                 └──────────────────────────┘
 *
 *  plan_analysis    – restates the goal (resolving "this" from the conversation) and plans 2–5 diagnostic
 *                     analyses (+ document searches when files are uploaded)
 *  gather_evidence  – runs every analysis through the SQL engine in parallel (guardrail + self-repair)
 *                     and searches the documents (FAISS)
 *  synthesize       – bottom line, findings with numbers, prioritised recommendations, KPIs to track
 *  check_grounding  – RAGAS faithfulness on the FACTUAL claims only: every number must come from the evidence
 *  finalize         – picks a supporting chart and returns the answer, evidence list and score
 */
const { StateGraph, Annotation, START, END } = require('@langchain/langgraph');
const { invokeLLM } = require('./llmClient');
const { buildMetadata, metadataToPrompt } = require('./metadata');
const { runSqlOnly } = require('./sqlAgentGraph');
const { buildVisualization } = require('./visualization');
const { search, getStatus } = require('./rag/vectorStore');
const { faithfulness, THRESHOLDS } = require('./rag/ragas');

const MAX_ANALYSES = 5;
const MAX_SYNTH_ATTEMPTS = 2;
const ROWS_IN_PROMPT = 25;
// Qwen3 can think for 9k+ tokens on a long evidence pack; cap it (ADVISOR_REASONING=low|medium|high)
const ADVISOR_REASONING = process.env.ADVISOR_REASONING || 'low';

const last = (_, b) => b;
const State = Annotation.Root({
    question: Annotation(),
    dbPath: Annotation(),
    turns: Annotation({ reducer: last, default: () => [] }),
    metadataText: Annotation(),
    docNames: Annotation({ reducer: last, default: () => [] }),
    plan: Annotation(),
    results: Annotation({ reducer: last, default: () => [] }),
    docContexts: Annotation({ reducer: last, default: () => [] }),
    answer: Annotation(),
    grounding: Annotation(),
    feedback: Annotation(),
    attempt: Annotation({ reducer: last, default: () => 0 }),
    result: Annotation()
});

const convo = turns => turns.slice(-4).map(t => `User: ${t.question}\nAssistant (${t.route}): ${String(t.answer || '').slice(0, 500)}`).join('\n\n');

// ─── plan_analysis ──────────────────────────────────────────────────────
const PLAN_PROMPT = `You are a senior marketing-analytics lead helping marketing and program managers make decisions.
Plan how to answer the user's question with evidence from their database (and uploaded documents, if any).

Return ONLY JSON:
{"goal":"the question restated precisely — resolve 'this/that/it' using the conversation",
 "analyses":[{"title":"short title","question":"precise question answerable by ONE SQL query on the catalog"}],
 "doc_queries":["search query for the uploaded documents"],
 "chart":0}

Rules:
- 2–5 analyses that together diagnose the situation: the headline metric, a breakdown by the most relevant
  dimension (campaign, channel/utm source, city, segment, product category), a trend over time, and
  efficiency / quality metrics (ROAS, CAC, AOV, cancellation rate, repeat share) when relevant.
- Each analysis question must be self-contained and name the metric AND the breakdown explicitly.
- Use an empty analyses list ONLY if the question has nothing to do with this database.
- doc_queries: 0–2 and only when documents are uploaded that may hold relevant goals, plans, benchmarks or context.
- chart: index (0-based) of the analysis that best visualises the main finding.`;

async function planNode(state) {
    const meta = buildMetadata(state.dbPath);
    const metadataText = metadataToPrompt(meta);
    const docNames = (getStatus().docs || []).map(d => d.name);

    let plan;
    try {
        plan = await invokeLLM(PLAN_PROMPT, [
            `DATA CATALOG:\n${metadataText}`,
            `UPLOADED DOCUMENTS: ${docNames.length ? docNames.join(', ') : 'none'}`,
            state.turns.length ? `CONVERSATION SO FAR:\n${convo(state.turns)}` : '',
            `QUESTION: ${state.question}`
        ].filter(Boolean).join('\n\n'), { json: true, maxTokens: 900, temperature: 0.2 });
    } catch (err) {
        if (/HuggingFace (401|402|403)/.test(err.message)) throw err;
        plan = {};
    }
    const analyses = (Array.isArray(plan.analyses) ? plan.analyses : [])
        .filter(a => a && typeof a.question === 'string' && a.question.trim())
        .slice(0, MAX_ANALYSES)
        .map(a => ({ title: String(a.title || a.question).slice(0, 80), question: a.question.trim() }));
    const docQueries = docNames.length ? (Array.isArray(plan.doc_queries) ? plan.doc_queries : []).filter(q => typeof q === 'string' && q.trim()).slice(0, 2) : [];

    const clean = { goal: String(plan.goal || state.question), analyses, docQueries, chart: Number.isInteger(plan.chart) ? plan.chart : 0 };
    console.log(`[Advisor] Goal: ${clean.goal}\n[Advisor] Plan: ${analyses.map(a => a.title).join(' | ') || '(no data analyses)'}${docQueries.length ? ` + docs: ${docQueries.join(' | ')}` : ''}`);
    return { plan: clean, metadataText, docNames };
}

// ─── gather_evidence ────────────────────────────────────────────────────
async function gatherNode(state) {
    const { analyses, docQueries } = state.plan;
    const [results, docHits] = await Promise.all([
        Promise.all(analyses.map(async a => {
            try {
                const r = await runSqlOnly({ question: a.question, dbPath: state.dbPath, metadataText: state.metadataText });
                return { ...a, ...r };
            } catch (err) {
                if (/HuggingFace (401|402|403)/.test(err.message)) throw err;
                return { ...a, error: err.message };
            }
        })),
        Promise.all(docQueries.map(q => search(q, 4).catch(() => [])))
    ]);

    // de-duplicated, reasonably relevant document excerpts
    const seen = new Set();
    const docContexts = docHits.flat()
        .filter(h => h.score >= 0.45 && !seen.has(h.text) && seen.add(h.text))
        .sort((a, b) => b.score - a.score)
        .slice(0, 6);

    results.forEach(r => console.log(`[Advisor]   ${r.error ? '✗' : '✓'} ${r.title}${r.error ? ` — ${r.error}` : ` (${r.rows.length} rows)`}`));
    return { results, docContexts };
}

/** Evidence blocks shared by the writer and the grounding judge. */
function evidenceBlocks(state) {
    const data = state.results.filter(r => !r.error).map((r, i) => ({
        text: `[A${i + 1}] ${r.title}\n${r.rows.length ? `Rows (${r.rows.length}${r.rows.length > ROWS_IN_PROMPT ? `, first ${ROWS_IN_PROMPT}` : ''}): ${JSON.stringify(r.rows.slice(0, ROWS_IN_PROMPT))}` : 'No rows.'}`
    }));
    const docs = state.docContexts.map((c, i) => ({ text: `[D${i + 1}] From document "${c.docName}"${c.page ? `, p.${c.page}` : ''}:\n${c.text}` }));
    return [...data, ...docs];
}

// ─── synthesize ─────────────────────────────────────────────────────────
const ADVISOR_PROMPT = `You are a senior marketing and growth advisor writing for marketing and program managers (non-technical).
Answer the question and recommend what to do, using ONLY the EVIDENCE for facts and numbers.

Format in Markdown:
**Bottom line:** 1–2 sentences that directly answer the question.

### What the data shows
3–5 bullets, each with specific numbers from the evidence (bold the key figures).

### Recommendations
3–5 numbered actions, highest impact first. Each: **the action** — why (cite the numbers) — the expected effect.
Be concrete: name the campaigns, channels, segments, cities or products, and suggest amounts or percentages where the data supports it.

### What to track
2–3 KPIs to monitor and the direction you want them to move.

Rules:
- Never invent numbers. Every figure must come from the evidence; if something needed is missing, say so briefly.
- Read each column for what it measures (revenue is not spend; a total over the whole period is not a monthly figure).
- Expected effects are estimates: derive them from evidence numbers and say "about"/"up to"; never invent time periods or new metrics.
- Do not add currency symbols or units the data does not state (write plain numbers).
- Keep it tight: about 350–500 words.
- You may add widely accepted marketing practice, but mark it "(general practice)".
- If the question is not about marketing performance, adapt the section titles but keep: direct answer, evidence, recommendations.
- Do not mention SQL, queries, "evidence", or labels like [A1]/[D1].`;

async function synthesizeNode(state) {
    const evidence = evidenceBlocks(state);
    const user = [
        state.turns.length ? `CONVERSATION SO FAR:\n${convo(state.turns)}` : '',
        `QUESTION: ${state.question}\nGOAL: ${state.plan.goal}`,
        `EVIDENCE:\n${evidence.length ? evidence.map(e => e.text).join('\n\n') : '(none — the database and documents have nothing relevant; give general guidance and say that it is general)'}`,
        state.feedback ? `YOUR PREVIOUS DRAFT FAILED THE FACT CHECK:\n${state.feedback}\nRewrite it so every number and factual claim matches the evidence.` : ''
    ].filter(Boolean).join('\n\n');
    const answer = await invokeLLM(ADVISOR_PROMPT, user, { maxTokens: 3000, temperature: state.attempt ? 0.2 : 0.3, reasoningEffort: ADVISOR_REASONING });
    return { answer: answer.trim(), attempt: state.attempt + 1 };
}

// ─── check_grounding ────────────────────────────────────────────────────
async function groundingNode(state) {
    const evidence = evidenceBlocks(state);
    if (!evidence.length) return { grounding: null, feedback: null };
    try {
        const f = await faithfulness(state.answer, evidence, { factsOnly: true });
        const score = Math.round(f.score * 1000) / 1000;
        console.log(`[Advisor] Attempt ${state.attempt}: faithfulness ${score} (${f.unsupported.length} unsupported)`);
        return {
            grounding: { faithfulness: score, unsupported: f.unsupported },
            feedback: f.unsupported.length ? `Unsupported statements:\n${f.unsupported.slice(0, 8).map(u => `- ${u}`).join('\n')}` : null
        };
    } catch (err) {
        console.warn(`[Advisor] Grounding check skipped: ${err.message}`);
        return { grounding: null, feedback: null };
    }
}

function afterGrounding(state) {
    if (!state.grounding || state.grounding.faithfulness >= THRESHOLDS.faithfulness || state.attempt >= MAX_SYNTH_ATTEMPTS) return 'finalize';
    return 'synthesize';
}

// ─── finalize ───────────────────────────────────────────────────────────
function finalizeNode(state) {
    const ok = state.results.filter(r => !r.error);

    // supporting chart: the planned analysis first, then any other one that makes a real chart;
    // failing that, force a bar/line chart from a simple "one label + numbers" result
    const order = [state.results[state.plan.chart], ...state.results].filter(r => r && !r.error && r.rows.length);
    let visualization = null, primary = ok[0] || null;
    const isChart = v => /_chart$/.test(v.uiType);
    for (const r of order) {
        const v = buildVisualization(r.rows, r.plan || {}, r.sql);
        if (isChart(v)) { visualization = v; primary = r; break; }
    }
    if (!visualization) {
        for (const r of order) {
            const cols = Object.keys(r.rows[0]);
            const labels = cols.filter(c => r.rows.some(row => typeof row[c] === 'string'));
            if (labels.length !== 1 || r.rows.length < 2 || r.rows.length > 30) continue;
            const timeLike = r.rows.every(row => /^\d{4}(-\d{2})?/.test(String(row[labels[0]])));
            const v = buildVisualization(r.rows, { ...(r.plan || {}), display: timeLike ? 'line' : 'bar', x_key: labels[0], y_key: r.plan?.y_key }, r.sql);
            if (isChart(v)) { visualization = { ...v, title: r.plan?.title || r.title }; primary = r; break; }
        }
    }

    let content = state.answer;
    const g = state.grounding;
    if (g && g.faithfulness < THRESHOLDS.faithfulness) {
        content += `\n\n> ⚠️ Some figures could not be fully verified against the data (fact-check score ${g.faithfulness}). Double-check before acting.`;
    }
    return {
        result: {
            content,
            visualization,
            basedOn: ok.map(r => r.title),
            sources: state.docContexts.map((c, i) => ({ n: i + 1, name: c.docName, page: c.page, score: Math.round(c.score * 1000) / 1000, excerpt: c.text.slice(0, 240) })),
            metrics: g ? { faithfulness: g.faithfulness, thresholds: { faithfulness: THRESHOLDS.faithfulness } } : null,
            attempts: state.attempt,
            rows: primary?.rows || [],
            sql: primary?.sql || null,
            title: state.question.slice(0, 80)
        }
    };
}

const graph = new StateGraph(State)
    .addNode('plan_analysis', planNode)
    .addNode('gather_evidence', gatherNode)
    .addNode('synthesize', synthesizeNode)
    .addNode('check_grounding', groundingNode)
    .addNode('finalize', finalizeNode)
    .addEdge(START, 'plan_analysis')
    .addEdge('plan_analysis', 'gather_evidence')
    .addEdge('gather_evidence', 'synthesize')
    .addEdge('synthesize', 'check_grounding')
    .addConditionalEdges('check_grounding', afterGrounding, ['finalize', 'synthesize'])
    .addEdge('finalize', END)
    .compile();

/** runAdvisor({ question, dbPath, turns }) → { content, visualization, basedOn, sources, metrics, attempts, rows, sql, title } */
async function runAdvisor({ question, dbPath, turns = [] }) {
    const s = await graph.invoke({ question, dbPath, turns }, { recursionLimit: 30 });
    return s.result;
}

module.exports = { runAdvisor };
