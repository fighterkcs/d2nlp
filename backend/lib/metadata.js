/**
 * lib/metadata.js
 *
 * Builds a two-layer metadata catalog for ANY SQLite database:
 *
 *  1. Technical profile (automatic, no hardcoding)
 *     tables, columns, declared types, PK / FK, relationships (both directions),
 *     row counts, null counts, distinct counts, min / max / avg, date ranges,
 *     top values for categorical columns, inferred column role
 *     (identifier | foreign_key | measure | dimension | date | flag | text), sample rows.
 *
 *  2. Semantic layer (optional, hand-curated) from <db-name>.semantic.json:
 *     table & column descriptions, synonyms, units, business metric definitions
 *     with reference SQL, business rules and example questions.
 *
 * The merged catalog drives SQL generation (compact prompt rendering), is served
 * by GET /api/db/metadata, and can be exported to <db>.metadata.json / .md.
 * Cached per file and rebuilt automatically when the .db or .semantic.json changes.
 */

const fs = require('fs');
const path = require('path');
const { getDb, resolveDbPath } = require('./sqliteManager');

const TOP_VALUES = 15;
const DIMENSION_MAX_DISTINCT = 25;
const cache = new Map(); // absPath -> { fingerprint, meta }

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const round = (n, d = 2) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);

function semanticPath(absDb) {
    return absDb.replace(/\.(db|sqlite3?|sqlite)$/i, '') + '.semantic.json';
}

function fingerprint(absDb) {
    const parts = [absDb];
    for (const f of [absDb, semanticPath(absDb)]) {
        if (fs.existsSync(f)) {
            const s = fs.statSync(f);
            parts.push(`${s.size}:${s.mtimeMs}`);
        }
    }
    return parts.join('|');
}

function loadSemantic(absDb) {
    const p = semanticPath(absDb);
    if (!fs.existsSync(p)) return {};
    try {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (err) {
        console.warn(`[Metadata] Ignoring invalid ${path.basename(p)}: ${err.message}`);
        return {};
    }
}

// ─── Column profiling ───────────────────────────────────────────────────
function profileColumn(db, table, col, rowCount, fkCols) {
    const c = q(col.name);
    const t = q(table);
    const stats = db.prepare(
        `SELECT COUNT(*) - COUNT(${c}) AS nulls, COUNT(DISTINCT ${c}) AS distinct_count,
                MIN(${c}) AS min_v, MAX(${c}) AS max_v,
                SUM(CASE WHEN typeof(${c}) IN ('integer','real') THEN 1 ELSE 0 END) AS numeric_count
         FROM ${t}`
    ).get();

    const nonNull = rowCount - stats.nulls;
    const isNumeric = nonNull > 0 && stats.numeric_count === nonNull;
    const sampleText = typeof stats.min_v === 'string' ? stats.min_v : null;
    const dateFormat = sampleText && /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(sampleText)
        ? (sampleText.length > 10 ? 'YYYY-MM-DD HH:MM:SS' : 'YYYY-MM-DD') : null;

    let role;
    if (col.pk) role = 'identifier';
    else if (fkCols.has(col.name)) role = 'foreign_key';
    else if (dateFormat) role = 'date';
    else if (isNumeric && stats.distinct_count <= 2 && stats.min_v >= 0 && stats.max_v <= 1) role = 'flag';
    else if (isNumeric && /(^id$|_id$)/i.test(col.name)) role = 'identifier';
    else if (isNumeric) role = 'measure';
    else if (/(^id$|_id$)/i.test(col.name)) role = 'identifier';
    else if (stats.distinct_count <= DIMENSION_MAX_DISTINCT) role = 'dimension';
    else role = 'text';

    const profile = {
        name: col.name,
        type: col.type || 'ANY',
        role,
        nullable: !col.notnull && !col.pk,
        nullCount: stats.nulls,
        distinctCount: stats.distinct_count
    };
    if (col.pk) profile.primaryKey = true;
    if (dateFormat) Object.assign(profile, { dateFormat, min: stats.min_v, max: stats.max_v });
    if (role === 'measure') {
        const avg = db.prepare(`SELECT AVG(${c}) AS a, SUM(${c}) AS s FROM ${t}`).get();
        Object.assign(profile, { min: stats.min_v, max: stats.max_v, avg: round(avg.a), sum: round(avg.s) });
    }
    if (role === 'dimension' || role === 'flag') {
        profile.topValues = db.prepare(
            `SELECT ${c} AS value, COUNT(*) AS count FROM ${t} WHERE ${c} IS NOT NULL GROUP BY ${c} ORDER BY count DESC LIMIT ${TOP_VALUES}`
        ).all().map(r => ({ value: r.value, count: r.count }));
    }
    return profile;
}

// ─── Catalog build ──────────────────────────────────────────────────────
function buildMetadata(dbRef, { refresh = false } = {}) {
    const abs = resolveDbPath(dbRef);
    const fp = fingerprint(abs);
    const hit = cache.get(abs);
    if (!refresh && hit && hit.fingerprint === fp) return hit.meta;

    const db = getDb(abs);
    const semantic = loadSemantic(abs);
    const semTables = semantic.tables || {};

    const objects = db.prepare(
        "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all();

    const relationships = [];
    const tables = objects.map(({ name, type }) => {
        const rawCols = db.prepare(`PRAGMA table_info(${q(name)})`).all();
        const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${q(name)})`).all()
            .map(fk => ({ column: fk.from, references: `${fk.table}.${fk.to}` }));
        foreignKeys.forEach(fk => relationships.push({
            from: `${name}.${fk.column}`, to: fk.references, type: 'many-to-one'
        }));
        const fkCols = new Set(foreignKeys.map(f => f.column));
        const rowCount = db.prepare(`SELECT COUNT(*) AS n FROM ${q(name)}`).get().n;
        const semT = semTables[name] || {};

        const columns = rawCols.map(col => {
            const p = profileColumn(db, name, col, rowCount, fkCols);
            const fk = foreignKeys.find(f => f.column === col.name);
            if (fk) p.references = fk.references;
            const semC = (semT.columns || {})[col.name] || {};
            if (semC.description) p.description = semC.description;
            if (semC.synonyms) p.synonyms = semC.synonyms;
            if (semC.unit) p.unit = semC.unit;
            return p;
        });

        return {
            name,
            type,
            description: semT.description || null,
            grain: semT.grain || null,
            synonyms: semT.synonyms || [],
            rowCount,
            primaryKey: rawCols.filter(c => c.pk).map(c => c.name),
            foreignKeys,
            columns,
            sampleRows: db.prepare(`SELECT * FROM ${q(name)} LIMIT 2`).all().map(r => ({ ...r }))
        };
    });

    const meta = {
        database: {
            file: path.basename(abs),
            name: semantic.database?.name || path.basename(abs).replace(/\.[^.]+$/, ''),
            description: semantic.database?.description || null,
            domain: semantic.database?.domain || null,
            notes: [semantic.database?.grain_notes, semantic.database?.date_coverage].filter(Boolean),
            sizeBytes: fs.statSync(abs).size,
            tableCount: tables.length,
            totalRows: tables.reduce((s, t) => s + t.rowCount, 0),
            hasSemanticLayer: Object.keys(semantic).length > 0,
            profiledAt: new Date().toISOString()
        },
        tables,
        relationships,
        metrics: semantic.metrics || {},
        businessRules: semantic.business_rules || [],
        exampleQuestions: semantic.example_questions || []
    };

    cache.set(abs, { fingerprint: fp, meta });
    return meta;
}

// ─── Renderers ──────────────────────────────────────────────────────────

/** Compact catalog for the SQL-generation prompt. */
function metadataToPrompt(meta) {
    const lines = [];
    if (meta.database.description) lines.push(`DATABASE: ${meta.database.name} — ${meta.database.description}`);
    meta.database.notes.forEach(n => lines.push(`NOTE: ${n}`));

    for (const t of meta.tables) {
        lines.push('', `TABLE ${t.name} (${t.rowCount} rows${t.grain ? `, ${t.grain}` : ''})${t.description ? ` — ${t.description}` : ''}`);
        for (const c of t.columns) {
            let s = `  - ${c.name} ${c.type} [${c.role}]`;
            if (c.references) s += ` → ${c.references}`;
            if (c.description) s += ` : ${c.description}`;
            if (c.dateFormat) s += ` (format ${c.dateFormat}, ${c.min} … ${c.max})`;
            if (c.role === 'measure') s += ` (range ${c.min} … ${c.max})`;
            if (c.topValues) s += ` values: ${c.topValues.map(v => typeof v.value === 'string' ? `'${v.value}'` : v.value).join(', ')}`;
            if (c.nullCount > 0) s += ` (${c.nullCount} NULLs)`;
            if (c.synonyms?.length) s += ` (aka ${c.synonyms.join(', ')})`;
            lines.push(s);
        }
    }

    if (meta.relationships.length) {
        lines.push('', 'JOINS:');
        meta.relationships.forEach(r => lines.push(`  ${r.from} = ${r.to}`));
    }
    const metricNames = Object.keys(meta.metrics);
    if (metricNames.length) {
        lines.push('', 'BUSINESS METRICS (use these definitions):');
        for (const [name, m] of Object.entries(meta.metrics)) {
            lines.push(`  ${name}${m.synonyms?.length ? ` (aka ${m.synonyms.join(', ')})` : ''}: ${m.description}\n    SQL: ${m.sql}`);
        }
    }
    if (meta.businessRules.length) {
        lines.push('', 'BUSINESS RULES:');
        meta.businessRules.forEach(r => lines.push(`  - ${r}`));
    }
    return lines.join('\n');
}

/** Human-readable data dictionary. */
function metadataToMarkdown(meta) {
    const d = meta.database;
    const out = [`# Data dictionary: ${d.name}`, ''];
    if (d.description) out.push(d.description, '');
    out.push(`- **File:** \`${d.file}\` (${(d.sizeBytes / 1024).toFixed(0)} KB)`,
        `- **Tables:** ${d.tableCount} · **Total rows:** ${d.totalRows.toLocaleString()}`,
        ...d.notes.map(n => `- ${n}`),
        `- **Profiled:** ${d.profiledAt}`, '');

    if (meta.relationships.length) {
        out.push('## Relationships', '', '| From | To | Type |', '|---|---|---|',
            ...meta.relationships.map(r => `| \`${r.from}\` | \`${r.to}\` | ${r.type} |`), '');
    }

    for (const t of meta.tables) {
        out.push(`## ${t.name}`, '');
        if (t.description) out.push(t.description, '');
        out.push(`Rows: **${t.rowCount}**${t.grain ? ` · Grain: ${t.grain}` : ''} · Primary key: \`${t.primaryKey.join(', ') || '—'}\``, '',
            '| Column | Type | Role | Description | Profile |', '|---|---|---|---|---|');
        for (const c of t.columns) {
            const prof = [];
            if (c.references) prof.push(`→ \`${c.references}\``);
            if (c.role === 'measure') prof.push(`min ${c.min}, max ${c.max}, avg ${c.avg}`);
            if (c.dateFormat) prof.push(`${c.min} → ${c.max}`);
            if (c.topValues) prof.push(c.topValues.map(v => `${v.value} (${v.count})`).join(', '));
            if (!c.topValues && !c.dateFormat && c.role !== 'measure') prof.push(`${c.distinctCount} distinct`);
            if (c.nullCount) prof.push(`${c.nullCount} nulls`);
            out.push(`| \`${c.name}\` | ${c.type} | ${c.role} | ${(c.description || '').replace(/\|/g, '\\|')} | ${prof.join('; ').replace(/\|/g, '\\|')} |`);
        }
        out.push('');
    }

    if (Object.keys(meta.metrics).length) {
        out.push('## Business metrics', '');
        for (const [name, m] of Object.entries(meta.metrics)) {
            out.push(`### ${name}`, '', m.description, '', '```sql', m.sql, '```', '');
        }
    }
    if (meta.businessRules.length) out.push('## Business rules', '', ...meta.businessRules.map(r => `- ${r}`), '');
    if (meta.exampleQuestions.length) out.push('## Example questions', '', ...meta.exampleQuestions.map(r => `- ${r}`), '');
    return out.join('\n');
}

/** Writes <db>.metadata.json and <db>.metadata.md next to the database. */
function exportMetadata(dbRef) {
    const meta = buildMetadata(dbRef, { refresh: true });
    const base = resolveDbPath(dbRef).replace(/\.(db|sqlite3?|sqlite)$/i, '');
    fs.writeFileSync(`${base}.metadata.json`, JSON.stringify(meta, null, 2));
    fs.writeFileSync(`${base}.metadata.md`, metadataToMarkdown(meta));
    return { json: `${base}.metadata.json`, markdown: `${base}.metadata.md`, meta };
}

module.exports = { buildMetadata, metadataToPrompt, metadataToMarkdown, exportMetadata };
