/**
 * routes/rag.js — document knowledge base.
 *   GET    /api/rag/status        → { ready, state, model, dims, chunks, docs: [...] }
 *   POST   /api/rag/upload        multipart "files" (up to 10, 25 MB each) → per-file result
 *   DELETE /api/rag/docs/:id      → removes a document and its vectors
 */
const express = require('express');
const multer = require('multer');
const { initRag, addDocument, removeDocument, getStatus } = require('../lib/rag/vectorStore');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 10 } });

router.get('/status', (req, res) => res.json(getStatus()));

router.post('/upload', (req, res) => {
    upload.array('files', 10)(req, res, async (err) => {
        if (err) return res.status(400).json({ success: false, error: err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than 25 MB.' : err.message });
        if (!req.files?.length) return res.status(400).json({ success: false, error: 'No files received.' });

        try { await initRag(); } catch (e) {
            return res.status(503).json({ success: false, error: `The document engine failed to start: ${e.message}` });
        }

        const results = [];
        for (const f of req.files) {
            // multer decodes names as latin1; restore UTF-8 names (e.g. "résumé.pdf")
            const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
            try {
                results.push({ name, ok: true, doc: await addDocument(f.buffer, name, f.mimetype) });
            } catch (e) {
                console.error(`[RAG] Failed to index "${name}":`, e.message);
                results.push({ name, ok: false, error: e.message });
            }
        }
        res.status(results.some(r => r.ok) ? 200 : 422).json({ success: results.some(r => r.ok), results, status: getStatus() });
    });
});

router.delete('/docs/:id', async (req, res) => {
    try {
        const removed = await removeDocument(req.params.id);
        res.status(removed ? 200 : 404).json({ success: removed, status: getStatus() });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

module.exports = router;
