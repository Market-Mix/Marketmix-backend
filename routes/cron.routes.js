const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { releaseEscrowRow } = require('../services/escrowRelease.service');

router.get('/release-escrow', async (req, res) => {
  // Simple secret to prevent abuse
  const secret = req.query.secret;
  if (secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const due = await client.query(
      `SELECT et.*, o.status AS order_status, o.delivery_confirmed_at
       FROM escrow_transactions et
       JOIN orders o ON o.id = et.order_id
       WHERE et.status = 'held' AND o.status IN ('shipped', 'delivered')
         AND ((o.delivery_confirmed_at IS NULL AND et.held_at <= NOW() - INTERVAL '2 days')
           OR o.delivery_confirmed_at <= NOW() - INTERVAL '24 hours')
         AND NOT EXISTS (
           SELECT 1 FROM order_reports r
           WHERE r.order_id = o.id AND r.status IN ('pending','under_review')
         )
       FOR UPDATE SKIP LOCKED`
    );

    let released = 0;

    for (const row of due.rows) {
      await releaseEscrowRow(client, row, 'Auto-released by cron');
      released++;
    }

    await client.query('COMMIT');
    res.json({ success: true, released, timestamp: new Date() });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Simple keepalive ping
router.get('/process-broadcasts', async (req, res) => {
  if (req.query.secret !== process.env.CRON_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  const processed = await require('../services/adminBroadcast.service').processDue();
  res.json({ success: true, processed });
});

router.get('/ping', (req, res) => {
  res.json({ status: 'alive', timestamp: new Date() });
});

module.exports = router;