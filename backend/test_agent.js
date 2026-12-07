/**
 * test_agent.js — end-to-end check of the agent from the command line.
 *   npm test                      (full conversation: charts, text, mail, triggers)
 *   npm test -- "your question"   (ask your own questions)
 * Set MAIL_DRY_RUN=1 to build emails without sending them.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { validateSql } = require('./lib/guardrail');
const { buildMetadata } = require('./lib/metadata');
const { runAgent } = require('./lib/sqlAgentGraph');
const triggers = require('./lib/triggers');

const DB = process.env.SQLITE_DB || 'marketing_analytics.db';

(async () => {
    console.log('── Guardrail');
    for (const s of ['SELECT * FROM orders', 'DROP TABLE orders', 'SELECT 1; DELETE FROM orders', "SELECT * FROM campaigns WHERE name = 'drop table'"]) {
        const r = validateSql(s);
        console.log(r.ok ? '  ALLOW' : '  BLOCK', '|', s);
    }

    console.log('── Metadata');
    const meta = buildMetadata(DB);
    console.log(`  ${meta.database.name}: ${meta.tables.length} tables, ${meta.database.totalRows} rows, ${Object.keys(meta.metrics).length} metrics, semantic=${meta.database.hasSemanticLayer}`);

    triggers.initTriggers();
    const thread = { history: [], previous: null, lastEmails: [] };
    const questions = process.argv.slice(2).length ? process.argv.slice(2) : [
        'hi, what can you do?',
        'Show the monthly revenue trend',
        'Which campaign has the best ROAS?',
        'Which city does customer cust_001 live in and what segment are they?',
        'mail this to analyst@example.com',
        'mail cancellation rate by utm source to team@example.com',
        'every Monday at 9am mail revenue by campaign to boss@example.com',
        'alert me at analyst@example.com when total completed revenue falls below 100000',
        'show my triggers'
    ];

    for (const q of questions) {
        console.log(`\n── Q: ${q}`);
        const r = await runAgent({ question: q, dbPath: DB, ...thread });
        if (r.sql) {
            thread.history.push({ question: r.analysisQuestion, sql: r.sql });
            thread.previous = { question: r.analysisQuestion, content: r.content, rows: r.rows, sql: r.sql, title: r.title };
        }
        if (r.emails.length) thread.lastEmails = r.emails;
        console.log(`  intent=${r.intent} display=${r.visualization?.uiType || '-'} rows=${r.rows.length} retries=${r.retries}`);
        if (r.sql) console.log('  SQL:', r.sql.replace(/\s+/g, ' '));
        console.log('  →', r.content.replace(/\n/g, '\n    '));
    }

    if (!process.argv.slice(2).length) {
        for (const t of triggers.listTriggers()) {
            if (t.emails.some(e => e.endsWith('@example.com'))) {
                if (t.kind === 'alert') console.log(`\n── Run alert now: ${JSON.stringify(await triggers.runTrigger(t.id))}`);
                else console.log(`\n── Run schedule now: ${JSON.stringify(await triggers.runTrigger(t.id))}`);
                triggers.deleteTrigger(t.id);
            }
        }
    }
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
