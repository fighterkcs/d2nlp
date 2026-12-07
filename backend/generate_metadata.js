/**
 * generate_metadata.js — profiles a SQLite database and writes
 * <db>.metadata.json and <db>.metadata.md next to it.
 *   npm run metadata                      (default: SQLITE_DB or every db in backend/data)
 *   npm run metadata -- my_other.db
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { exportMetadata } = require('./lib/metadata');
const { listDatabases } = require('./lib/sqliteManager');

const targets = process.argv.slice(2).length ? process.argv.slice(2) : listDatabases();
for (const db of targets) {
    const { json, markdown, meta } = exportMetadata(db);
    console.log(`✔ ${meta.database.file}: ${meta.database.tableCount} tables, ${meta.database.totalRows} rows` +
        `${meta.database.hasSemanticLayer ? ' (+ semantic layer)' : ' (no .semantic.json — technical profile only)'}`);
    console.log(`   ${json}\n   ${markdown}`);
}
