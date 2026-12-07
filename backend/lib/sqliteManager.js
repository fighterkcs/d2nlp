/**
 * lib/sqliteManager.js
 *
 * Opens SQLite databases READ-ONLY and caches the handles.
 * Domain-agnostic: any .db / .sqlite / .sqlite3 file can be attached.
 * Uses Node's built-in `node:sqlite` (Node >= 22.5), so there is no native build step.
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(process.env.SQLITE_DATA_DIR || path.join(__dirname, '..', 'data'));
const DB_EXTENSIONS = ['.db', '.sqlite', '.sqlite3'];

const handles = new Map(); // absolutePath -> DatabaseSync

/** Lists the SQLite files in the data directory (what the UI dropdown shows). */
function listDatabases() {
    if (!fs.existsSync(DATA_DIR)) return [];
    return fs.readdirSync(DATA_DIR)
        .filter(f => DB_EXTENSIONS.includes(path.extname(f).toLowerCase()))
        .sort();
}

/**
 * Resolves a database reference to an absolute path.
 * Accepts a bare file name from the data dir, or an absolute path to a .db file.
 */
function resolveDbPath(dbRef) {
    if (!dbRef || typeof dbRef !== 'string') throw new Error('No database selected.');
    const candidate = path.isAbsolute(dbRef) ? dbRef : path.join(DATA_DIR, path.basename(dbRef));
    const ext = path.extname(candidate).toLowerCase();
    if (!DB_EXTENSIONS.includes(ext)) {
        throw new Error(`Unsupported file type "${ext}". Use one of: ${DB_EXTENSIONS.join(', ')}`);
    }
    if (!fs.existsSync(candidate)) throw new Error(`Database file not found: ${candidate}`);
    return path.resolve(candidate);
}

/** Returns a cached read-only handle for the database. */
function getDb(dbRef) {
    const abs = resolveDbPath(dbRef);
    if (!handles.has(abs)) {
        const db = new DatabaseSync(abs, { readOnly: true });
        handles.set(abs, db);
    }
    return handles.get(abs);
}

function closeAll() {
    for (const db of handles.values()) {
        try { db.close(); } catch { /* ignore */ }
    }
    handles.clear();
}

module.exports = { DATA_DIR, listDatabases, resolveDbPath, getDb, closeAll };
