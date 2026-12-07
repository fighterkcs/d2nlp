/**
 * routes/database.js — SQLite database selection and metadata catalog.
 */
const express = require('express');
const { listDatabases, DATA_DIR } = require('../lib/sqliteManager');
const { buildMetadata, metadataToMarkdown, exportMetadata } = require('../lib/metadata');

const router = express.Router();

// GET /api/db/list → SQLite files in backend/data
router.get('/list', (req, res) => {
    const databases = listDatabases();
    res.json({ success: true, dataDir: DATA_DIR, databases, defaultDb: databases.includes(process.env.SQLITE_DB) ? process.env.SQLITE_DB : databases[0] || null });
});

// POST /api/db/connect { db } → overview (db = file name in data dir or absolute path)
router.post('/connect', (req, res) => {
    try {
        const meta = buildMetadata(req.body?.db, { refresh: true });
        res.json({
            success: true,
            db: req.body.db,
            dbName: meta.database.name,
            file: meta.database.file,
            description: meta.database.description,
            exampleQuestions: meta.exampleQuestions,
            tables: meta.tables.map(t => ({ name: t.name, rowCount: t.rowCount, description: t.description, columns: t.columns.map(c => c.name) }))
        });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// GET /api/db/metadata?db=...&format=json|md → full data catalog
router.get('/metadata', (req, res) => {
    try {
        const meta = buildMetadata(req.query.db);
        if (req.query.format === 'md') return res.type('text/markdown').send(metadataToMarkdown(meta));
        res.json({ success: true, metadata: meta });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// POST /api/db/metadata/export { db } → writes <db>.metadata.json / .md
router.post('/metadata/export', (req, res) => {
    try {
        const { json, markdown } = exportMetadata(req.body?.db);
        res.json({ success: true, json, markdown });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

module.exports = router;
