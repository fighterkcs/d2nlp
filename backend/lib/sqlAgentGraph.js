/**
 * lib/sqlAgentGraph.js
 *
 * Domain-agnostic Text-to-SQL agent as a stateful, cyclic LangGraph.
 *
 *  START → route_intent ─┬─► discover_metadata → generate_sql → validate_guardrail → execute_sql → synthesize_response ─┬─► END
 *                        │                         ▲               │ blocked            │ SQL error                    └─► send_email → END
 *                        │                         └───────────────┴────────────────────┘ (≤ 3 retries, then fallback)
 *                        ├─► send_email      ("mail this to a@b.com" – mails the previous answer)
 *                        ├─► create_trigger  ("every Monday 9am mail revenue by campaign to a@b.com", alerts)
 *                        ├─► list_triggers / delete_trigger
 *                        └─► END             (clarifying question, e.g. missing email address)
 */

const { StateGraph, Annotation, START, END } = require('@langchain/langgraph');
const { invokeLLM } = require('./llmClient');
const { getDb } = require('./sqliteManager');
const { buildMetadata, metadataToPrompt } = require('./metadata');
const { validateSql, MAX_ROWS } = require('./guardrail');
const { buildVisualization } = require('./visualization');
const { sendReport, extractEmails } = require('./mailer');
const triggers = require('./triggers');

const MAX_RETRIES = 3;
const ACTION_RE = /\b(e-?mail|mail|send|forward|schedule|every|daily|weekly|monthly|hourly|alert|notify|remind|trigger|triggers|automate|cron|whenever)\b/i;

// Words that carry no analytical meaning in "mail …" / "every Monday …" requests
const FILLER = new Set(('a an the this that these those it its above below previous last same result results answer report reports data ' +
    'mail email e-mail send sent share forward to me us my our please pls can could you would kindly over and also with of on in for as ' +
    'every each daily weekly monthly hourly day days week weeks month months hour hours minute minutes morning evening night noon midnight ' +
    'monday tuesday wednesday thursday friday saturday sunday weekday weekdays weekend at am pm o clock oclock ' +
    'schedule scheduled trigger alert notify remind me when whenever if goes gets is are').split(' '));

/** Text that remains after removing emails, times and filler words — the real question, if any. */
function residualQuestion(text) {
    const words = String(text).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ')
        .replace(/\b\d{1,2}(:\d{2})?\s*(am|pm)\b/gi, ' ')
        .replace(/[^\w\s%.-]/g, ' ')
        .split(/\s+/).filter(Boolean);
    const meaningful = words.filter(w => !FILLER.has(w.toLowerCase()));
    return meaningful.length >= 2 ? meaningful.join(' ') : '';
}

const INTENTS = ['query', 'query_and_mail', 'mail_previous', 'schedule', 'list_triggers', 'delete_trigger'];
// Unambiguous scheduling cues ("weekly revenue" alone is NOT a schedule, so bare daily/weekly are left to the model)
const SCHEDULE_RE = /\b(every\s+(day|week|month|hour|morning|evening|night|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d+)|each\s+(day|week|month|morning)|alert\s+me|notify\s+me|remind\s+me|whenever|schedule)\b/i;

/** Makes the model's intent valid and consistent with unambiguous wording in the message. */
function normalizeIntent(parsed, message) {
    const raw = String(parsed.intent || '').toLowerCase();
    let intent = INTENTS.includes(raw) ? raw : (INTENTS.find(i => raw.includes(i)) || 'query');
    if (/\b(delete|remove|cancel|stop)\b.*\b(trigger|schedule|alert)s?\b|trg_[a-f0-9]+/i.test(message)) return 'delete_trigger';
    if (/\b(show|list|what are|view)\b.*\b(triggers|schedules|alerts)\b/i.test(message)) return 'list_triggers';
    if (SCHEDULE_RE.test(message) || raw.includes('schedule') || parsed.cron || parsed.condition) intent = 'schedule';
    return intent;
}

const last = (_, b) => b;
const AgentState = Annotation.Root({
    question: Annotation(),
    dbPath: Annotation(),
    history: Annotation({ reducer: last, default: () => [] }),
    previous: Annotation(),        // last data answer in this thread (for "mail this")
    lastEmails: Annotation({ reducer: last, default: () => [] }),
    forceQuery: Annotation(),
    actionMode: Annotation(),
    // routing
    intent: Annotation(),
    analysisQuestion: Annotation(),
    emails: Annotation({ reducer: last, default: () => [] }),
    parsed: Annotation(),
    // query pipeline
    metadata: Annotation(),
    metadataText: Annotation(),
    plan: Annotation(),
    sql: Annotation(),
    rows: Annotation(),
    error: Annotation(),
    errorHistory: Annotation({ reducer: (a, b) => a.concat(b), default: () => [] }),
    retryCount: Annotation({ reducer: last, default: () => 0 }),
    // output
    content: Annotation(),
    visualization: Annotation(),
    actions: Annotation({ reducer: (a, b) => a.concat(b), default: () => [] }),
    done: Annotation()
});

// ─── NODE: route_intent ─────────────────────────────────────────────────
const INTENT_PROMPT = `You route messages for a data-analytics assistant that can (a) answer questions about a SQL database,
(b) email results, and (c) create triggers that run an analysis on a schedule and email it every time.

Return ONLY JSON:
{"intent":"query|query_and_mail|mail_previous|schedule|list_triggers|delete_trigger",
 "question":"the analytical question with all mailing/scheduling words removed ('' if none)",
 "cron":"5-field cron expression (minute hour day-of-month month day-of-week) or ''",
 "schedule_text":"human-readable schedule, e.g. 'every Monday at 09:00' or ''",
 "condition":"plain-English alert condition if the user wants mail ONLY when something happens, else ''",
 "trigger_id":"trg_... if deleting a specific trigger, else ''",
 "title":"short title (max 6 words) for the report"}

Intents:
- query: a data question, no mailing or scheduling.
- query_and_mail: a data question AND they want it emailed now.
- mail_previous: "mail this / send it / email the above / share that result" — email the previous answer.
- schedule: recurring or conditional delivery ("every day at 9", "weekly", "alert me when revenue drops below 500").
  If no time is given for an alert, check hourly ("0 * * * *"). If no time is given for a daily/weekly report use 09:00.
- list_triggers: "show my triggers / schedules / alerts".
- delete_trigger: "delete / stop / cancel trigger ...".`;

async function routeIntentNode(state) {
    const emails = extractEmails(state.question);
    if (state.forceQuery || (!state.actionMode && !emails.length && !ACTION_RE.test(state.question))) {
        return { intent: 'query', analysisQuestion: state.question, emails };
    }

    let parsed;
    try {
        parsed = await invokeLLM(INTENT_PROMPT,
            `Now: ${new Date().toString()}\nPrevious answer available: ${state.previous ? `yes — "${state.previous.question}"` : 'no'}\nMessage: ${state.question}`,
            { json: true, maxTokens: 400 });
    } catch (err) {
        console.warn(`[Agent] Intent parse failed, treating as query: ${err.message}`);
        return { intent: 'query', analysisQuestion: state.question, emails };
    }

    let intent = normalizeIntent(parsed, state.question);
    let analysisQuestion = (parsed.question || '').trim();
    const residual = residualQuestion(state.question);
    const echoesPrevious = state.previous && analysisQuestion.toLowerCase() === state.previous.question.toLowerCase();

    // Small models sometimes reuse the previous question; trust the user's own words when they contain a new question
    if (echoesPrevious && residual) analysisQuestion = parsed.condition ? '' : residual;
    if (intent === 'mail_previous' && residual) intent = 'query_and_mail';
    if (intent === 'query_and_mail' && !analysisQuestion) analysisQuestion = residual;
    if (intent === 'schedule' && parsed.condition && !analysisQuestion) analysisQuestion = parsed.condition;
    if (intent === 'schedule' && parsed.condition) {
        // "when total revenue falls below 1000" → report on "total revenue"
        analysisQuestion = analysisQuestion.replace(/^\s*(when|if|whenever)\s+/i, '')
            .replace(/\s+(falls?|drops?|goes|gets|is|rises?|exceeds?|crosses)?\s*(below|under|above|over|less than|more than|greater than|beyond)\s+[\d.,]+.*$/i, '').trim() || analysisQuestion;
    }
    if (intent === 'schedule' && !parsed.cron && parsed.condition) parsed.cron = '0 * * * *';
    if (intent === 'schedule' && parsed.cron && !parsed.schedule_text) parsed.schedule_text = parsed.cron === '0 * * * *' ? 'every hour' : parsed.cron;

    if (intent === 'mail_previous' && !state.previous) {
        if (!analysisQuestion) {
            return { done: true, content: "There's no previous result to email yet. Ask a question first, or say e.g. *\"mail revenue by campaign to someone@example.com\"*." };
        }
        intent = 'query_and_mail';
    }
    if (intent === 'query_and_mail' && !analysisQuestion && state.previous) intent = 'mail_previous';
    if (intent === 'schedule' && !analysisQuestion && state.previous) analysisQuestion = state.previous.question;
    if (intent === 'query' || intent === 'query_and_mail') analysisQuestion = analysisQuestion || state.question;

    const needsEmail = ['query_and_mail', 'mail_previous', 'schedule'].includes(intent);
    const to = emails.length ? emails : state.lastEmails;
    if (needsEmail && !to.length) {
        return { done: true, intent, content: 'Which email address should I send it to? For example: *"mail this to name@example.com"*.' };
    }
    if (intent === 'schedule' && !analysisQuestion) {
        return { done: true, intent, content: 'What should the trigger report on? For example: *"every Monday at 9am mail revenue by campaign to name@example.com"*.' };
    }

    analysisQuestion = analysisQuestion
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '')
        .replace(/^\s*(please\s+)?(e-?mail|mail|send|forward)\s+(me\s+)?/i, '')
        .replace(/\s+(to|for)\s*$/i, '').trim();
    console.log(`[Agent] Intent: ${intent}${analysisQuestion ? ` | question: "${analysisQuestion}"` : ''}${to.length ? ` | to: ${to.join(', ')}` : ''}`);
    return { intent, analysisQuestion, emails: to, parsed };
}

function afterRoute(state) {
    if (state.done) return END;
    switch (state.intent) {
        case 'mail_previous': return 'send_email';
        case 'schedule': return 'discover_metadata';
        case 'list_triggers': return 'list_triggers';
        case 'delete_trigger': return 'delete_trigger';
        default: return 'discover_metadata';
    }
}

// ─── NODE: discover_metadata ────────────────────────────────────────────
async function discoverMetadataNode(state) {
    if (state.metadata) return {};
    const metadata = buildMetadata(state.dbPath);
    return { metadata, metadataText: metadataToPrompt(metadata) };
}

function afterMetadata(state) {
    return state.intent === 'schedule' ? 'create_trigger' : 'generate_sql';
}

// ─── NODE: generate_sql ─────────────────────────────────────────────────
const SQL_PROMPT = `You are an expert SQLite analyst inside an analytics app used by non-technical people.
Translate the user's question into ONE read-only SQLite SELECT query using the DATA CATALOG.

Rules:
- Use ONLY tables/columns in the catalog. Join via the listed JOINS.
- When the question matches a BUSINESS METRIC, follow its SQL definition exactly. Obey the BUSINESS RULES.
- SQLite dialect: dates are TEXT; use strftime('%Y-%m', col), date(col), julianday().
- Use the exact listed values for categorical filters (case-sensitive).
- Every non-aggregated SELECT column must be in GROUP BY; aggregate measures over groups.
- For ratios across tables, aggregate each side per group first (CTE), then divide.
- Do NOT add filters the user did not ask for.
- Give computed columns short snake_case aliases; ROUND money/ratios to 2 decimals; guard divisions with NULLIF.
- Rankings: ORDER BY ... DESC with LIMIT (default 10). Time trends: GROUP BY period, ORDER BY period ASC.
- Prefer LEFT JOIN when the join key can be NULL.

Choose "display":
- "metric": a single number.
- "bar": comparing a measure across categories (3+ rows).
- "line": a measure over time (3+ periods).
- "pie": share of a whole, 2–8 slices.
- "table": many rows / many columns the user wants to browse.
- "text": lookups, short lists, details of one or two records, yes/no answers — anything a chart would not make clearer.
Use a chart only when it genuinely helps; if the user explicitly asks for a chart/graph, use one.
x_key / y_key must be real aliases from your SELECT (only for charts).

If a question CAN be answered from the catalog, ALWAYS write SQL (including lookups of a single record).
Only if the message is NOT about the data (greeting, thanks, "what can you do"), return {"type":"answer","answer":"..."} with a brief reply
and 3 example questions for this database.

Respond with ONLY JSON:
{"type":"sql","sql":"SELECT ...","display":"bar","x_key":"...","y_key":"...","title":"short title"}`;

async function generateSqlNode(state) {
    const parts = [`DATA CATALOG:\n${state.metadataText}`];
    if (state.history?.length) {
        parts.push('CONVERSATION SO FAR (resolve follow-ups like "now by month" against it):\n' +
            state.history.slice(-4).map((h, i) => `${i + 1}. Q: ${h.question}\n   SQL: ${h.sql || '(none)'}`).join('\n'));
    }
    parts.push(`QUESTION: ${state.analysisQuestion}`);
    if (state.error) {
        parts.push(`YOUR PREVIOUS ATTEMPT FAILED (attempt ${state.retryCount} of ${MAX_RETRIES}).\nPrevious SQL:\n${state.plan?.sql || '(none)'}\nError: ${state.error}\nFix it; check names against the catalog exactly.`);
    }

    let plan;
    try {
        plan = await invokeLLM(SQL_PROMPT, parts.join('\n\n'), { json: true, maxTokens: 1200 });
    } catch (err) {
        if (/HuggingFace (401|402|403)/.test(err.message)) throw err; // billing/auth: surface immediately
        plan = { type: 'sql', sql: '' };
    }
    if (plan.type === 'answer' && plan.answer) {
        return { plan, done: true, content: String(plan.answer) };
    }
    return { plan };
}

function afterGenerate(state) {
    return state.done ? END : 'validate_guardrail';
}

// ─── NODE: validate_guardrail ───────────────────────────────────────────
async function validateGuardrailNode(state) {
    const r = validateSql(state.plan?.sql);
    if (!r.ok) {
        return { error: `Guardrail: ${r.error}`, errorHistory: [r.error], retryCount: state.retryCount + 1, sql: null };
    }
    return { sql: r.sql, error: null };
}

function afterGuardrail(state) {
    if (!state.error) return 'execute_sql';
    return state.retryCount >= MAX_RETRIES ? 'fallback' : 'generate_sql';
}

// ─── NODE: execute_sql ──────────────────────────────────────────────────
async function executeSqlNode(state) {
    try {
        const t0 = Date.now();
        const rows = getDb(state.dbPath).prepare(state.sql).all().map(r => ({ ...r }));
        console.log(`[Agent] Executed in ${Date.now() - t0}ms → ${rows.length} rows`);
        return { rows: rows.slice(0, MAX_ROWS), error: null };
    } catch (err) {
        console.warn(`[Agent] SQL error (attempt ${state.retryCount + 1}): ${err.message}`);
        return { rows: null, error: `SQLite error: ${err.message}`, errorHistory: [err.message], retryCount: state.retryCount + 1 };
    }
}

function afterExecute(state) {
    if (!state.error) return 'synthesize_response';
    return state.retryCount >= MAX_RETRIES ? 'fallback' : 'generate_sql';
}

// ─── NODE: synthesize_response ──────────────────────────────────────────
function plainSummary(rows) {
    if (!rows.length) return 'The query ran successfully but **no rows matched**.';
    if (rows.length === 1) return Object.entries(rows[0]).map(([k, v]) => `- **${k.replace(/_/g, ' ')}:** ${v}`).join('\n');
    const cols = Object.keys(rows[0]);
    const label = cols.find(c => typeof rows[0][c] === 'string');
    const num = cols.find(c => typeof rows[0][c] === 'number');
    if (label && num) {
        const top = rows.reduce((a, b) => (Number(b[num]) > Number(a[num]) ? b : a));
        return `**${top[label]}** has the highest ${num.replace(/_/g, ' ')} at **${Number(top[num]).toLocaleString('en-US', { maximumFractionDigits: 2 })}** (${rows.length} results).`;
    }
    return `Found **${rows.length} results**.`;
}

// Users are marketing / program managers: performance results get a short, concrete next step
const SUGGESTION_RULE = `
If the result is a business-performance figure (revenue, spend, ROAS, CAC, orders, cancellations, channels, campaigns, products,
segments, cities, trends), finish with a blank line and "**💡 Suggestion:**" followed by 1–2 short, concrete actions a marketing
manager could take, justified by these numbers (e.g. shift budget from the weakest to the strongest performer, investigate a drop).
Read each number for what it measures (revenue is not spend or budget) and do not invent figures.
Skip the suggestion for simple lookups (one record's details, a name, a yes/no, a plain list).`;

async function synthesizeResponseNode(state) {
    const rows = state.rows || [];
    const visualization = buildVisualization(rows, state.plan || {}, state.sql);
    const textMode = visualization.uiType === 'text';

    let content = plainSummary(rows);
    if (rows.length) {
        const sys = textMode
            ? `You are a business data analyst. Answer the question directly from the result rows as well-formatted Markdown:
a one-line direct answer first, then bullets or a compact Markdown table if there are several items. Bold the key numbers.
Use only numbers that appear in the rows. No SQL, no headings, no preamble.${SUGGESTION_RULE}`
            : `You are a business data analyst. Write a 2–3 sentence insight in Markdown that answers the question with the actual numbers
(bold the key figures). For rankings/breakdowns name the leader and the notable gap or trend; for a single number state it with brief context.
Use only numbers that appear in the rows. No SQL, no headings, no bullet lists (except the suggestion).${SUGGESTION_RULE}`;
        try {
            content = await invokeLLM(sys,
                `Question: ${state.analysisQuestion}\nRow count: ${rows.length}\nRows${rows.length > 40 ? ' (first 40)' : ''}: ${JSON.stringify(rows.slice(0, 40))}`,
                { temperature: 0.2, maxTokens: 900 });
        } catch (err) {
            console.warn(`[Agent] Summary failed, using plain summary: ${err.message}`);
        }
    }
    return { content, visualization };
}

function afterSynthesize(state) {
    return state.intent === 'query_and_mail' ? 'send_email' : END;
}

// ─── NODE: fallback ─────────────────────────────────────────────────────
async function fallbackNode(state) {
    const lastErr = state.errorHistory[state.errorHistory.length - 1] || 'unknown error';
    return {
        content: `I couldn't build a working query after ${MAX_RETRIES} attempts. The last problem was: \`${lastErr}\`.\n\n` +
            'Try rephrasing, or name the metric and breakdown you want (e.g. *"revenue by utm source"*).',
        visualization: null
    };
}

// ─── NODE: send_email ───────────────────────────────────────────────────
async function sendEmailNode(state) {
    const src = state.intent === 'mail_previous'
        ? state.previous
        : { question: state.analysisQuestion, content: state.content, rows: state.rows || [], sql: state.sql, title: state.plan?.title };

    try {
        const { to } = await sendReport({
            to: state.emails,
            subject: (state.intent === 'mail_previous' ? src.title || state.parsed?.title : state.plan?.title || state.parsed?.title) || src.question,
            question: src.question,
            content: src.content,
            rows: src.rows,
            sql: src.sql
        });
        const note = `📧 Emailed to **${to.join(', ')}**${src.rows?.length ? ` (with ${src.rows.length} rows as CSV)` : ''}.`;
        return {
            content: state.intent === 'mail_previous' ? `${note}\n\n> ${src.question}` : `${state.content}\n\n${note}`,
            visualization: state.intent === 'mail_previous' ? null : state.visualization,
            actions: [{ type: 'email', to }]
        };
    } catch (err) {
        const msg = `⚠️ Couldn't send the email: ${err.message}`;
        return { content: state.intent === 'mail_previous' ? msg : `${state.content}\n\n${msg}` };
    }
}

// ─── NODE: create_trigger ───────────────────────────────────────────────
const CONDITION_PROMPT = `Write ONE read-only SQLite SELECT that returns at least one row ONLY when the alert condition is currently true,
and zero rows otherwise. Use only tables/columns from the catalog and follow its BUSINESS METRICS definitions.
Pattern: SELECT * FROM (SELECT <aggregate> AS value FROM ...) WHERE value < <threshold>
Return ONLY JSON: {"sql":"SELECT ..."}`;

/** Asks the model for the alert check SQL; retries once with the error. */
async function buildConditionSql(state, condition) {
    let lastErr = '';
    for (let attempt = 0; attempt < 2; attempt++) {
        const out = await invokeLLM(CONDITION_PROMPT,
            `DATA CATALOG:\n${state.metadataText}\n\nALERT CONDITION: ${condition}${lastErr ? `\n\nPrevious attempt failed: ${lastErr}` : ''}`,
            { json: true, maxTokens: 600 });
        const sql = out.sql || out.query || Object.values(out).find(v => typeof v === 'string' && /^\s*(SELECT|WITH)\b/i.test(v));
        const g = validateSql(sql);
        if (!g.ok) { lastErr = g.error; continue; }
        try {
            getDb(state.dbPath).prepare(g.sql).all(); // must run
            return sql;
        } catch (err) { lastErr = err.message; }
    }
    throw new Error(lastErr);
}

async function createTriggerNode(state) {
    const p = state.parsed || {};
    const cronExpr = (p.cron || '').trim();
    if (!cronExpr) {
        return { content: 'When should this run? For example *"every day at 9am"* or *"every Monday at 10:30"*.' };
    }

    let conditionSql = null;
    if (p.condition) {
        try {
            const out = await invokeLLM(CONDITION_PROMPT, `DATA CATALOG:\n${state.metadataText}\n\nALERT CONDITION: ${p.condition}`, { json: true, maxTokens: 600 });
            const g = validateSql(out.sql);
            if (!g.ok) throw new Error(g.error);
            getDb(state.dbPath).prepare(g.sql).all(); // must at least run
            conditionSql = out.sql;
        } catch (err) {
            return { content: `I couldn't turn the alert condition *"${p.condition}"* into a working check (${err.message}). Try stating it with a concrete number, e.g. *"when completed revenue today is below 500"*.` };
        }
    }

    try {
        const t = triggers.createTrigger({
            title: p.title,
            question: state.analysisQuestion,
            db: state.dbPath,
            emails: state.emails,
            cronExpr,
            scheduleText: p.schedule_text,
            condition: p.condition || null,
            conditionSql
        });
        const next = triggers.listTriggers().find(x => x.id === t.id)?.nextRun;
        return {
            content: [
                `✅ **Trigger created** (\`${t.id}\`)`,
                `- **What:** ${t.question}`,
                `- **When:** ${t.scheduleText} (\`${t.cron}\`, ${t.timezone})`,
                t.condition ? `- **Only if:** ${t.condition}` : null,
                `- **Email to:** ${t.emails.join(', ')}`,
                next ? `- **Next run:** ${new Date(next).toLocaleString()}` : null,
                '',
                'It runs every time on schedule while the backend is running. Type *\"show my triggers\"* here to see or remove them.'
            ].filter(v => v !== null).join('\n'),
            actions: [{ type: 'trigger_created', id: t.id }]
        };
    } catch (err) {
        return { content: `⚠️ Couldn't create the trigger: ${err.message}` };
    }
}

// ─── NODE: list_triggers / delete_trigger ──────────────────────────────
async function listTriggersNode() {
    const all = triggers.listTriggers();
    if (!all.length) return { content: 'You have no triggers yet. Try: *"every Monday at 9am mail revenue by campaign to name@example.com"*.' };
    return {
        content: '| ID | Report | Schedule | Email | Last run |\n|---|---|---|---|---|\n' +
            all.map(t => `| \`${t.id}\` | ${t.title}${t.condition ? ` _(if ${t.condition})_` : ''} | ${t.scheduleText}${t.active ? '' : ' (paused)'} | ${t.emails.join(', ')} | ${t.lastStatus ? `${t.lastStatus} · ${new Date(t.lastRunAt).toLocaleString()}` : '—'} |`).join('\n')
    };
}

async function deleteTriggerNode(state) {
    const all = triggers.listTriggers();
    const id = state.parsed?.trigger_id || (state.question.match(/trg_[a-f0-9]+/i) || [])[0] || (all.length === 1 ? all[0].id : null);
    if (!id) return { content: 'Which trigger should I delete? Say e.g. *"delete trigger trg_1a2b3c4d"* (type *"show my triggers"* to see the ids).' };
    return { content: triggers.deleteTrigger(id) ? `🗑️ Deleted trigger \`${id}\`.` : `No trigger with id \`${id}\`.` };
}

// ─── GRAPH ──────────────────────────────────────────────────────────────
const graph = new StateGraph(AgentState)
    .addNode('route_intent', routeIntentNode)
    .addNode('discover_metadata', discoverMetadataNode)
    .addNode('generate_sql', generateSqlNode)
    .addNode('validate_guardrail', validateGuardrailNode)
    .addNode('execute_sql', executeSqlNode)
    .addNode('synthesize_response', synthesizeResponseNode)
    .addNode('fallback', fallbackNode)
    .addNode('send_email', sendEmailNode)
    .addNode('create_trigger', createTriggerNode)
    .addNode('list_triggers', listTriggersNode)
    .addNode('delete_trigger', deleteTriggerNode)
    .addEdge(START, 'route_intent')
    .addConditionalEdges('route_intent', afterRoute, ['discover_metadata', 'send_email', 'list_triggers', 'delete_trigger', END])
    .addConditionalEdges('discover_metadata', afterMetadata, ['generate_sql', 'create_trigger'])
    .addConditionalEdges('generate_sql', afterGenerate, ['validate_guardrail', END])
    .addConditionalEdges('validate_guardrail', afterGuardrail, ['execute_sql', 'generate_sql', 'fallback'])
    .addConditionalEdges('execute_sql', afterExecute, ['synthesize_response', 'generate_sql', 'fallback'])
    .addConditionalEdges('synthesize_response', afterSynthesize, ['send_email', END])
    .addEdge('fallback', END)
    .addEdge('send_email', END)
    .addEdge('create_trigger', END)
    .addEdge('list_triggers', END)
    .addEdge('delete_trigger', END)
    .compile();

/**
 * runAgent({ question, dbPath, history, previous, lastEmails, forceQuery })
 * forceQuery=true skips intent routing (used by triggers).
 */
async function runAgent({ question, dbPath, history = [], previous = null, lastEmails = [], forceQuery = false, actionMode = false }) {
    const s = await graph.invoke({ question, dbPath, history, previous, lastEmails, forceQuery, actionMode }, { recursionLimit: 30 });
    const isData = !!s.sql && !!s.rows && ['query', 'query_and_mail'].includes(s.intent);
    return {
        intent: s.intent || 'query',
        content: s.content,
        visualization: isData ? s.visualization : null,
        sql: isData ? s.sql : null,
        rows: isData ? s.rows : [],
        title: s.plan?.title || null,
        analysisQuestion: s.analysisQuestion || question,
        emails: s.emails || [],
        actions: s.actions || [],
        retries: s.retryCount || 0
    };
}

/**
 * runSqlOnly({ question, dbPath, metadataText, history }) → { sql, rows, plan } | { error }
 * generate → guardrail → execute with the same self-repair loop, but no prose summary.
 * Used by the advisor, which runs several analyses and writes one combined answer.
 */
async function runSqlOnly({ question, dbPath, metadataText, history = [] }) {
    const st = { analysisQuestion: question, dbPath, metadataText, history, retryCount: 0, error: null, plan: null, sql: null };
    while (true) {
        Object.assign(st, await generateSqlNode(st));
        if (st.done) return { error: 'not answerable from the database' };
        const { errorHistory: _g, ...g } = await validateGuardrailNode(st);
        Object.assign(st, g);
        if (!st.error) {
            const { errorHistory: _e, ...e } = await executeSqlNode(st);
            Object.assign(st, e);
            if (!st.error) return { sql: st.sql, rows: st.rows || [], plan: st.plan };
        }
        if (st.retryCount >= MAX_RETRIES) return { error: st.error };
    }
}

/** True when a message asks to mail / schedule / alert / manage triggers (rather than ask a question). */
function isActionRequest(text) {
    return extractEmails(text).length > 0 || ACTION_RE.test(text) || /trg_[a-f0-9]+/i.test(text);
}

module.exports = { runAgent, runSqlOnly, isActionRequest, graph, MAX_RETRIES };
