require('dotenv').config();
const db = require('../config/db');
const { releaseEscrowRow } = require('../services/escrowRelease.service');

async function autoReleaseEscrow() {
  console.log('Running escrow auto-release...');
  const client = await db.pool.connect();

  try {
    await client.query('BEGIN');

    const due = await client.query(
      `SELECT et.*, o.id AS order_id, o.status AS order_status, o.delivery_confirmed_at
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

    console.log(`Found ${due.rows.length} escrows to auto-release`);

    for (const row of due.rows) {
      const releaseReason = row.delivery_confirmed_at
        ? 'Auto-released 24 hours after delivery confirmation'
        : 'Auto-released 48 hours after payment';
      const netAmount = await releaseEscrowRow(client, row, releaseReason);

      // Update order status
      await client.query(
        `UPDATE orders SET status='delivered', updated_at=NOW()
         WHERE id=$1 AND status='shipped'`,
        [row.order_id]
      );

      // Notify seller
      await client.query(
        `INSERT INTO notifications(user_id,title,message,type,is_read,is_deleted,created_at,updated_at)
         VALUES($1,$2,$3,'payment',FALSE,FALSE,NOW(),NOW())`,
        [row.seller_id, 'Funds Auto-Released', `₦${netAmount.toFixed(2)} has been ${releaseReason.toLowerCase()}.`]
      );

      // Notify buyer
      await client.query(
        `INSERT INTO notifications(user_id,title,message,type,is_read,is_deleted,created_at,updated_at)
         VALUES($1,$2,$3,'order',FALSE,FALSE,NOW(),NOW())`,
        [row.buyer_id, 'Order Auto-Completed', `Your order has been marked as delivered and payment released to the seller.`]
      );
    }

    await client.query('COMMIT');
    console.log('Auto-release complete.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Auto-release error:', err.message);
  } finally {
    client.release();
    await db.closePool();
  }
}

autoReleaseEscrow();