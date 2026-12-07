/**
 * routes/triggers.js — manage scheduled / alert triggers.
 */
const express = require('express');
const triggers = require('../lib/triggers');

const router = express.Router();

router.get('/', (req, res) => res.json({ success: true, timezone: triggers.TIMEZONE, triggers: triggers.listTriggers() }));

router.post('/:id/run', async (req, res) => {
    try {
        res.json({ success: true, ...(await triggers.runTrigger(req.params.id)) });
    } catch (err) {
        res.status(404).json({ success: false, error: err.message });
    }
});

router.patch('/:id', (req, res) => {
    const t = triggers.setActive(req.params.id, req.body?.active);
    if (!t) return res.status(404).json({ success: false, error: 'Trigger not found' });
    res.json({ success: true, trigger: t });
});

router.delete('/:id', (req, res) => {
    const ok = triggers.deleteTrigger(req.params.id);
    res.status(ok ? 200 : 404).json({ success: ok });
});

module.exports = router;
