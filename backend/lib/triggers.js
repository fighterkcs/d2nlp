/**
 * lib/triggers.js
 *
 * Persistent, cron-based triggers that re-run an analysis and email the result
 * EVERY time they fire. Two kinds:
 *   - schedule: always runs the question and mails the answer
 *   - alert:    first runs a guarded "condition" SQL; mails only when it returns rows
 *
 * Triggers are stored in backend/data/triggers.json and re-scheduled on server start.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cron = require('node-cron');
const { DATA_DIR, getDb } = require('./sqliteManager');
const { validateSql } = require('./guardrail');
const { sendReport } = require('./mailer');

const STORE = path.join(DATA_DIR, 'triggers.json');
const TIMEZONE = process.env.APP_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;

const jobs = new Map();   // id -> cron task
const running = new Set();
let triggers = [];

function load() {
    try {
        triggers = fs.existsSync(STORE) ? JSON.parse(fs.readFileSync(STORE, 'utf8')) : [];
    } catch (err) {
        console.warn(`[Triggers] Could not read triggers.json: ${err.message}`);
        triggers = [];
    }
}

function save() {
    fs.writeFileSync(STORE, JSON.stringify(triggers, null, 2));
}

function unschedule(id) {
    const job = jobs.get(id);
    if (job) { job.stop(); job.destroy(); jobs.delete(id); }
}

function schedule(t) {
    unschedule(t.id);
    if (!t.active) return;
    jobs.set(t.id, cron.schedule(t.cron, () => runTrigger(t.id).catch(e => console.error(e)), { timezone: TIMEZONE }));
}

/** Runs a trigger now. Returns a status object (also stored on the trigger). */
async function runTrigger(id) {
    const t = triggers.find(x => x.id === id);
    if (!t) throw new Error(`Trigger ${id} not found.`);
    if (running.has(id)) return { status: 'skipped', detail: 'previous run still in progress' };
    running.add(id);

    const finish = (status, detail) => {
        Object.assign(t, { lastRunAt: new Date().toISOString(), lastStatus: status, lastDetail: detail, runCount: (t.runCount || 0) + 1 });
        save();
        console.log(`[Triggers] ${t.id} → ${status}${detail ? `: ${detail}` : ''}`);
        return { status, detail };
    };

    try {
        let conditionRows = null;
        if (t.conditionSql) {
            const guarded = validateSql(t.conditionSql);
            if (!guarded.ok) return finish('error', `condition SQL rejected: ${guarded.error}`);
            conditionRows = getDb(t.db).prepare(guarded.sql).all().map(r => ({ ...r }));
            if (!conditionRows.length) return finish('condition_not_met', 'no email sent');
        }

        // lazy requires avoid a require cycle. Advice questions ("how can we improve ROAS?") get the full
        // multi-analysis recommendations each time; everything else is one SQL answer.
        const { isAdvice } = require('./orchestrator');
        let result;
        if (isAdvice(t.question)) {
            result = await require('./advisorGraph').runAdvisor({ question: t.question, dbPath: t.db });
            if (!result.content) return finish('error', 'the advisor returned no answer');
            if (result.basedOn?.length) result.content += `\n\n**Based on:** ${result.basedOn.join(' · ')}`;
        } else {
            result = await require('./sqlAgentGraph').runAgent({ question: t.question, dbPath: t.db, forceQuery: true });
            if (!result.sql) return finish('error', result.content);
        }

        await sendReport({
            to: t.emails,
            subject: `${t.kind === 'alert' ? '🔔 Alert' : '⏰ Scheduled report'}: ${t.title}`,
            question: t.question,
            note: `${t.kind === 'alert' ? `Condition met: ${t.condition}. ` : ''}Trigger "${t.title}" (${t.scheduleText}).`,
            content: result.content,
            rows: result.rows,
            sql: result.sql
        });
        return finish('sent', `emailed ${t.emails.join(', ')}`);
    } catch (err) {
        return finish('error', err.message);
    } finally {
        running.delete(id);
    }
}

function createTrigger({ title, question, db, emails, cronExpr, scheduleText, condition, conditionSql }) {
    if (!cron.validate(cronExpr)) throw new Error(`Invalid schedule "${cronExpr}".`);
    if (!emails?.length) throw new Error('A trigger needs at least one email address.');
    if (conditionSql) {
        const g = validateSql(conditionSql);
        if (!g.ok) throw new Error(`Alert condition rejected by guardrail: ${g.error}`);
    }
    const t = {
        id: `trg_${crypto.randomBytes(4).toString('hex')}`,
        kind: conditionSql ? 'alert' : 'schedule',
        title: title || question.slice(0, 60),
        question,
        db,
        emails,
        cron: cronExpr,
        scheduleText: scheduleText || cronExpr,
        timezone: TIMEZONE,
        condition: condition || null,
        conditionSql: conditionSql || null,
        active: true,
        createdAt: new Date().toISOString(),
        lastRunAt: null,
        lastStatus: null,
        runCount: 0
    };
    triggers.push(t);
    save();
    schedule(t);
    return t;
}

function listTriggers() {
    return triggers.map(t => ({ ...t, nextRun: nextRun(t) }));
}

function nextRun(t) {
    try {
        const job = jobs.get(t.id);
        const d = job?.getNextRun?.();
        return d ? new Date(d).toISOString() : null;
    } catch { return null; }
}

function deleteTrigger(id) {
    const idx = triggers.findIndex(t => t.id === id);
    if (idx < 0) return false;
    unschedule(id);
    triggers.splice(idx, 1);
    save();
    return true;
}

function setActive(id, active) {
    const t = triggers.find(x => x.id === id);
    if (!t) return null;
    t.active = !!active;
    save();
    if (active) schedule(t); else unschedule(id);
    return t;
}

function initTriggers() {
    load();
    triggers.forEach(schedule);
    console.log(`   Triggers: ${triggers.filter(t => t.active).length} active (timezone ${TIMEZONE})`);
}

module.exports = { initTriggers, createTrigger, listTriggers, deleteTrigger, setActive, runTrigger, TIMEZONE };
