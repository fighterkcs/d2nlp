/**
 * lib/guardrail.js
 *
 * Deterministic read-only guardrail, run BEFORE any SQL touches the database.
 *   - only a single SELECT / WITH statement is allowed
 *   - write / DDL / admin keywords are rejected
 *   - a row LIMIT is enforced (capped at MAX_ROWS)
 * The connection itself is also opened read-only as a second line of defence.
 */

const MAX_ROWS = 500;

const FORBIDDEN = [
    'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE', 'REPLACE', 'TRUNCATE',
    'ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'REINDEX', 'ANALYZE', 'GRANT', 'REVOKE',
    'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'UPSERT'
];

/** Removes comments and string/identifier literals so keyword checks don't misfire. */
function stripLiterals(sql) {
    return sql
        .replace(/--[^\n]*/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/'(?:[^']|'')*'/g, "''")
        .replace(/"(?:[^"]|"")*"/g, '""')
        .replace(/`[^`]*`/g, '``')
        .replace(/\[[^\]]*\]/g, '[]');
}

function validateSql(rawSql) {
    if (!rawSql || typeof rawSql !== 'string' || !rawSql.trim()) {
        return { ok: false, error: 'Empty SQL query.' };
    }

    let sql = rawSql.trim().replace(/^```(?:sql)?\s*/i, '').replace(/\s*```$/, '').trim();
    sql = sql.replace(/;\s*$/, '').trim();

    const bare = stripLiterals(sql);

    if (bare.includes(';')) {
        return { ok: false, error: 'Only a single SQL statement is allowed.' };
    }
    if (!/^\s*(SELECT|WITH)\b/i.test(bare)) {
        return { ok: false, error: 'Only read-only SELECT (or WITH ... SELECT) queries are allowed.' };
    }
    const hit = FORBIDDEN.find(k => new RegExp(`\\b${k}\\b`, 'i').test(bare));
    if (hit) {
        return { ok: false, error: `Blocked: the keyword ${hit} is not allowed in read-only mode.` };
    }

    // Enforce/cap the row limit on the outermost query
    const limitMatch = bare.match(/\bLIMIT\s+(\d+)\s*(?:OFFSET\s+\d+\s*)?$/i);
    if (limitMatch) {
        if (Number(limitMatch[1]) > MAX_ROWS) {
            sql = `SELECT * FROM (${sql}) LIMIT ${MAX_ROWS}`;
        }
    } else {
        sql = `${sql}\nLIMIT ${MAX_ROWS}`;
    }

    return { ok: true, sql };
}

module.exports = { validateSql, MAX_ROWS };
