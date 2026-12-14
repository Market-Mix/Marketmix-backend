const express = require('express');
const router = express.Router();
const { sendSuccess, sendError } = require('../utils/response');
const db = require('../config/db');
const { protect } = require('../middlewares/auth.middleware');
const { isSeller, isBuyer, isAdmin } = require('../middlewares/role.middleware');
const { notifySeller } = require('../utils/sellerEmailService');
const { notifyBuyer } = require('../utils/sellerEmailService');
const { createDedupedNotification } = require('../controllers/notification.controller');
const { getPaymentSummaryForRefundCase } = require('../services/refundPaymentPreparationService');
const { syncRefundCase } = require('../utils/refundSync');

async function notifyRefundStakeholders({ refundCase, title, message, link = null }) {
  if (!refundCase) return;

  const targetUserIds = [];
  if (refundCase.buyer_id) targetUserIds.push(refundCase.buyer_id);
  if (refundCase.seller_id) targetUserIds.push(refundCase.seller_id);

  try {
    const adminRes = await db.query("SELECT id FROM users WHERE role = 'admin'");
    adminRes.rows.forEach(row => {
      if (row.id && !targetUserIds.includes(row.id)) {
        targetUserIds.push(row.id);
      }
    });
  } catch (err) {
    console.warn('⚠️ Could not resolve admin recipients for refund notification:', err.message);
  }

  await Promise.allSettled(targetUserIds.map(userId => createDedupedNotification({
    userId,
    title,
    message,
    type: 'refund',
    link
  })));
}

// ─── GET /api/refunds/seller — Get seller's refund count ────────────────────
router.get('/seller', protect, isSeller, async (req, res) => {
  try {
    const sellerId = req.user.id;
    const [refundCasesRes, countRes] = await Promise.all([
      db.query('SELECT * FROM refund_cases WHERE seller_id = $1', [sellerId]),
      db.query('SELECT COUNT(*) AS count FROM refund_cases WHERE seller_id = $1', [sellerId])
    ]);
    const refundCases = refundCasesRes.rows;
    const count = parseInt(countRes.rows[0]?.count || 0, 10);

    console.log(`✅ Refund count fetched for seller ${sellerId}: ${count}`);
    return sendSuccess(res, 200, 'Seller refunds fetched successfully', {
      count,
      refunds: refundCases
    });
  } catch (error) {
    console.error('❌ Error in /api/refunds/seller:', error);
    return sendError(res, 500, 'Unable to fetch seller refunds', error.message);
  }
});

// ─── POST /api/refunds/create — Create refund case ───────────────────────────
router.post('/create', protect, async (req, res) => {
  try {
    const {
      order_id,
      order_item_id,
      product_id,
      product_name,
      complaint_text,
      evidence_url
    } = req.body;
    const buyer_id = req.user.id;

    console.log('➡️ /api/refunds/create hit with body:', req.body);

    const requiredFields = ['order_id', 'order_item_id', 'product_id', 'product_name', 'complaint_text'];
    const missing = requiredFields.filter(field => !req.body[field]);
    if (missing.length > 0) {
      console.error('❌ Missing required refund fields:', missing);
      return res.status(400).json({ success: false, message: 'Missing required fields', missing });
    }

    const orderItemRes = await db.query(
      `SELECT oi.seller_id, oi.product_id
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       WHERE o.id = $1 AND o.buyer_id = $2 AND oi.id = $3
       LIMIT 1`,
      [order_id, req.user.id, order_item_id]
    );
    if (!orderItemRes.rows.length) {
      return res.status(404).json({ success: false, message: 'Order item not found' });
    }
    const resolvedSellerId = orderItemRes.rows[0].seller_id;
    if (!resolvedSellerId) {
      return res.status(400).json({ success: false, message: 'Unable to resolve seller for this order item' });
    }
    if (String(orderItemRes.rows[0].product_id) !== String(product_id)) {
      return res.status(400).json({ success: false, message: 'Product does not match the order item' });
    }

    // Resolve store/seller name for display in refund case to avoid relying on order enrichment later
    let storeName = null;
    let sellerName = null;
    try {
      // Try stores table first
      const storeRes = await db.query('SELECT business_name FROM stores WHERE (user_id = $1 OR id = $1) AND is_deleted = FALSE LIMIT 1', [resolvedSellerId]);
      if (storeRes.rows.length > 0 && storeRes.rows[0].business_name) {
        storeName = storeRes.rows[0].business_name;
      }
    } catch (e) {
      // ignore
    }
    if (!storeName) {
      try {
        const profileRes = await db.query('SELECT business_name FROM seller_profiles WHERE user_id = $1 AND is_deleted = FALSE LIMIT 1', [resolvedSellerId]);
        if (profileRes.rows.length > 0 && profileRes.rows[0].business_name) storeName = profileRes.rows[0].business_name;
      } catch (e) {}
    }
    if (!storeName) {
      try {
        const userRes = await db.query('SELECT first_name, last_name FROM users WHERE id = $1 LIMIT 1', [resolvedSellerId]);
        if (userRes.rows.length > 0) {
          const r = userRes.rows[0];
          sellerName = `${r.first_name || ''} ${r.last_name || ''}`.trim();
          storeName = sellerName || null;
        }
      } catch (e) {}
    }

    const refundPayload = {
      buyer_id: req.user.id,
      seller_id: resolvedSellerId,
      order_id: String(order_id),
      order_item_id: order_item_id || null,
      product_id: product_id || null,
      product_name,
      complaint_text,
      evidence_url: evidence_url || null,
      status: 'pending',
      resolution_status: 'pending',
      seller_marked_resolved: false,
      buyer_confirmed_resolution: false,
      escalated_to_marketmix: false,
      chat_started: false,
      seller_resolved_at: null,
      escalated_at: null,
      buyer_confirmed_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    console.log('Final refund insert payload:', refundPayload);

    const fields = Object.keys(refundPayload);
    const values = Object.values(refundPayload);
    const placeholders = values.map((_, index) => `$${index + 1}`).join(', ');
    const insertResult = await db.query(
      `INSERT INTO refund_cases (${fields.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      values
    );
    const refundCase = insertResult.rows[0];

    syncRefundCase(refundCase).catch(() => {});

    console.log('✅ Refund case inserted successfully:', { id: refundCase.id, buyer_id: refundCase.buyer_id, order_id: refundCase.order_id });

    if (resolvedSellerId) {
      notifySeller(resolvedSellerId, 'refundRequest', {
        orderId: order_id, buyerName: 'A buyer',
        productName: product_name, reason: complaint_text
      }).catch(() => {});
    }

    // Create a confirmation notification for the buyer in local notifications table
    try {
      await createDedupedNotification({
        userId: buyer_id,
        title: 'Refund Case Created',
        message: `Your refund case for order ${order_id} has been created successfully.`,
        type: 'refund',
        link: '/buyers/buyers%20return%20report.html',
        referenceId: refundCase.id
      });
    } catch (e) {
      console.warn('Could not create buyer notification:', e.message || e);
    }

    notifyBuyer(buyer_id, 'disputeOpened', {
      orderId: order_id,
      caseId: refundCase.id
    }).catch(() => {});

    if (resolvedSellerId) {
      try {
        await createDedupedNotification({
          userId: resolvedSellerId,
          title: 'New Refund Request',
          message: `A buyer has requested a refund for Order #${order_id}. Review the request.`,
          type: 'refund',
          link: '/sellers/sellers%20returns.html',
          referenceId: refundCase.id
        });
      } catch (e) {
        console.warn('Could not create seller notification:', e.message || e);
      }
    }

    return res.status(200).json({ success: true, refundCase });
  } catch (error) {
    console.error('❌ Error in /api/refunds/create:', error);
    console.error('Refund insert error:', error);
    console.error('Refund payload received:', req.body);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

async function fetchRefundCaseById(id) {
  const result = await db.query('SELECT * FROM refund_cases WHERE id = $1', [id]);
  return result.rows[0] || null;
}

async function updateRefundCaseById(id, fields) {
  const entries = Object.entries(fields);
  const assignments = entries.map(([column], index) => `${column} = $${index + 2}`).join(', ');
  const values = entries.map(([, value]) => value);
  const result = await db.query(
    `UPDATE refund_cases SET ${assignments} WHERE id = $1 RETURNING *`,
    [id, ...values]
  );
  return result.rows[0] || null;
}

function isRefundParticipant(refundCase, userId) {
  return [refundCase?.buyer_id, refundCase?.seller_id]
    .some(participantId => participantId && String(participantId) === String(userId));
}

router.post('/chat-started', protect, async (req, res) => {
  try {
    const { refund_id } = req.body;
    console.log('➡️ /api/refunds/chat-started hit with refund_id:', refund_id);

    if (!refund_id) {
      return res.status(400).json({ success: false, message: 'Missing refund_id' });
    }

    const refundCase = await fetchRefundCaseById(refund_id);
    if (!refundCase) {
      return res.status(404).json({ success: false, message: 'Refund case not found' });
    }
    if (!isRefundParticipant(refundCase, req.user.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    if (refundCase.chat_started) {
      console.log(`ℹ️ Chat already started for refund ${refund_id}`);
      return res.status(200).json({ success: true, message: 'Chat already started', refundCase });
    }

    const updatePayload = {
      chat_started: true,
      updated_at: new Date().toISOString()
    };

    const updatedCase = await updateRefundCaseById(refund_id, updatePayload);
    if (!updatedCase) return res.status(404).json({ success: false, message: 'Refund case not found' });
    console.log(`✅ Chat started marked for refund ${refund_id}`);
    syncRefundCase(updatedCase).catch(() => {});
    return res.status(200).json({ success: true, refundCase: updatedCase });
  } catch (error) {
    console.error('❌ Error in /api/refunds/chat-started:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

router.post('/mark-resolved', protect, isSeller, async (req, res) => {
  try {
    const { refund_id } = req.body;
    console.log('➡️ /api/refunds/mark-resolved hit with refund_id:', refund_id);

    if (!refund_id) {
      return res.status(400).json({ success: false, message: 'Missing refund_id' });
    }

    const refundCase = await fetchRefundCaseById(refund_id);
    if (!refundCase) {
      return res.status(404).json({ success: false, message: 'Refund case not found' });
    }
    if (String(refundCase.seller_id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const updatePayload = {
      seller_marked_resolved: true,
      seller_resolved_at: new Date().toISOString(),
      resolution_status: 'waiting_buyer_confirmation',
      updated_at: new Date().toISOString()
    };

    const updatedCase = await updateRefundCaseById(refund_id, updatePayload);
    if (!updatedCase) return res.status(404).json({ success: false, message: 'Refund case not found' });
    console.log(`✅ Seller marked refund ${refund_id} resolved`);
      syncRefundCase(updatedCase).catch(() => {});
      // Notify buyer that seller confirmed receipt of returned product
      try {
        const updated = updatedCase;
        if (updated && updated.buyer_id) {
          await createDedupedNotification({
            userId: updated.buyer_id,
            title: 'Product Received',
            message: 'The seller confirmed receiving your returned product.\n\nYour refund is now being processed.',
            type: 'refund',
            referenceId: refund_id,
            link: '/buyers/buyers%20return%20report.html'
          });
        }
      } catch (e) {
        console.warn('Could not create product-received notification:', e.message || e);
      }

      return res.status(200).json({ success: true, refundCase: updatedCase });
  } catch (error) {
    console.error('❌ Error in /api/refunds/mark-resolved:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

router.post('/buyer-satisfied', protect, isBuyer, async (req, res) => {
  try {
    const { refund_id } = req.body;
    console.log('➡️ /api/refunds/buyer-satisfied hit with refund_id:', refund_id);

    if (!refund_id) {
      return res.status(400).json({ success: false, message: 'Missing refund_id' });
    }

    const refundCase = await fetchRefundCaseById(refund_id);
    if (!refundCase) {
      return res.status(404).json({ success: false, message: 'Refund case not found' });
    }
    if (String(refundCase.buyer_id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const updatePayload = {
      buyer_confirmed_resolution: true,
      buyer_confirmed_at: new Date().toISOString(),
      resolution_status: 'resolved',
      updated_at: new Date().toISOString()
    };

    const updatedCase = await updateRefundCaseById(refund_id, updatePayload);
    if (!updatedCase) return res.status(404).json({ success: false, message: 'Refund case not found' });
    console.log(`✅ Buyer confirmed resolution for refund ${refund_id}`);
      syncRefundCase(updatedCase).catch(() => {});
      // Notify buyer and seller that refund has been completed
      try {
        const updated = updatedCase;
        if (updated && updated.buyer_id) {
          await createDedupedNotification({
            userId: updated.buyer_id,
            title: 'Refund Completed',
            message: 'Your refund has been completed successfully.',
            type: 'refund',
            referenceId: refund_id,
            link: '/buyers/buyers%20return%20report.html'
          });
        }
        if (updated && updated.seller_id) {
          await createDedupedNotification({
            userId: updated.seller_id,
            title: 'Refund Completed',
            message: 'The refund process has been completed successfully.',
            type: 'refund',
            referenceId: refund_id,
            link: '/sellers/sellers%20returns.html'
          });
        }
      } catch (e) {
        console.warn('Could not create refund completed notifications:', e.message || e);
      }

      return res.status(200).json({ success: true, refundCase: updatedCase });
  } catch (error) {
    console.error('❌ Error in /api/refunds/buyer-satisfied:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

router.post('/escalate', protect, async (req, res) => {
  try {
    const { refund_id } = req.body;
    console.log('➡️ /api/refunds/escalate hit with refund_id:', refund_id, 'escalated_by:', req.user.id);

    if (!refund_id) {
      return res.status(400).json({ success: false, message: 'Missing refund_id' });
    }

    const refundCase = await fetchRefundCaseById(refund_id);
    if (!refundCase) {
      return res.status(404).json({ success: false, message: 'Refund case not found' });
    }
    if (!isRefundParticipant(refundCase, req.user.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const updatePayload = {
      escalated_to_marketmix: true,
      escalated_at: new Date().toISOString(),
      resolution_status: 'escalated',
      updated_at: new Date().toISOString()
    };

    const updatedCase = await updateRefundCaseById(refund_id, updatePayload);
    if (!updatedCase) return res.status(404).json({ success: false, message: 'Refund case not found' });

    console.log(`✅ Refund ${refund_id} escalated to MarketMix by ${req.user.id}`);

    // Notify buyer and seller that refund has been escalated to MarketMix
    try {
      const updated = updatedCase;
      if (updated && updated.buyer_id) {
        await createDedupedNotification({
          userId: updated.buyer_id,
          title: 'Refund Escalated',
          message: 'The seller has escalated your refund request to MarketMix. We will review the case shortly.',
          type: 'refund',
          referenceId: refund_id,
          link: '/buyers/buyers%20return%20report.html'
        });
      }
      if (updated && updated.seller_id) {
        await createDedupedNotification({
          userId: updated.seller_id,
          title: 'Case Escalated',
          message: 'Your refund case has been sent to MarketMix for review.',
          type: 'refund',
          referenceId: refund_id,
          link: '/sellers/sellers%20returns.html'
        });
      }
    } catch (e) {
      console.warn('Could not create escalation notifications:', e.message || e);
    }

    syncRefundCase(updatedCase).catch(() => {});
    return res.status(200).json({ success: true, refundCase: updatedCase });
  } catch (error) {
    console.error('❌ Error in /api/refunds/escalate:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

// ─── GET /api/refunds/buyer/:buyerId — Fetch buyer refund cases ─────────────
router.get('/buyer/:buyerId', protect, async (req, res) => {
  try {
    const { buyerId } = req.params;
    const currentUserId = String(req.user?.id || '');

    console.log('➡️ /api/refunds/buyer/:buyerId hit for buyerId:', buyerId);
    console.log('Current buyer:', currentUserId);

    if (!buyerId) {
      return res.status(400).json({ success: false, message: 'Missing buyerId parameter' });
    }

    if (currentUserId !== String(buyerId)) {
      console.warn(`⚠️ Unauthorized refund fetch attempt: current user ${currentUserId} requested buyerId ${buyerId}`);
      return res.status(403).json({ success: false, message: 'Forbidden: buyer may only access their own refund cases' });
    }

    const refundCasesResult = await db.query(
      'SELECT * FROM refund_cases WHERE buyer_id = $1 ORDER BY created_at DESC',
      [buyerId]
    );
    const enrichedRefundCases = await Promise.all(refundCasesResult.rows.map(async (refundCase) => {
      try {
        const paymentSummary = await getPaymentSummaryForRefundCase(refundCase.id);
        return paymentSummary ? { ...refundCase, payment_summary: paymentSummary } : refundCase;
      } catch (err) {
        console.warn('⚠️ Could not enrich refund case with payment summary:', refundCase?.id, err.message || err);
        return refundCase;
      }
    }));

    console.log('Refund cases loaded:', enrichedRefundCases);
    console.log('Refund owners:', enrichedRefundCases.map(r => r.buyer_id));
    console.log('✅ Refund cases fetched successfully:', enrichedRefundCases.length);
    return res.status(200).json({ success: true, refundCases: enrichedRefundCases });
  } catch (error) {
    console.error('❌ Error in /api/refunds/buyer/:buyerId:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

router.post('/:refundId/shipment-update', protect, async (req, res) => {
  try {
    const { refundId } = req.params;
    const currentUserId = req.user?.id;
    const { courier_name, tracking_number, shipping_receipt_url, shipment_notes, notes } = req.body;

    if (!refundId) {
      return res.status(400).json({ success: false, message: 'Missing refundId' });
    }

    if (!currentUserId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const refundCaseRes = await db.query('SELECT * FROM refund_cases WHERE id = $1 LIMIT 1', [refundId]);
    const refundCase = refundCaseRes.rows[0];

    if (!refundCase) {
      return res.status(404).json({ success: false, message: 'Refund case not found' });
    }

    if (refundCase.buyer_id !== currentUserId) {
      return res.status(403).json({ success: false, message: 'You can only update your own return shipment details' });
    }

    if (refundCase.return_received) {
      return res.status(409).json({ success: false, message: 'The seller has already received the return, so shipment details can no longer be updated' });
    }

    if (refundCase.seller_return_choice !== 'return_product') {
      return res.status(400).json({ success: false, message: 'Shipment update is only available for return-product cases' });
    }

    const trimmedCourier = typeof courier_name === 'string' ? courier_name.trim() : '';
    const trimmedTracking = typeof tracking_number === 'string' ? tracking_number.trim() : '';
    const trimmedReceiptUrl = typeof shipping_receipt_url === 'string' ? shipping_receipt_url.trim() : '';
    const trimmedNotes = typeof shipment_notes === 'string'
      ? shipment_notes.trim()
      : (typeof notes === 'string' ? notes.trim() : '');

    const hasShipmentPayload = trimmedCourier || trimmedTracking || trimmedReceiptUrl || trimmedNotes;
    if (!hasShipmentPayload) {
      return res.status(400).json({ success: false, message: 'Please provide at least one shipment detail' });
    }

    const alreadySubmitted = Boolean(
      refundCase.buyer_shipped_at ||
      refundCase.courier_name ||
      refundCase.tracking_number ||
      refundCase.shipping_receipt_url ||
      refundCase.shipment_notes ||
      refundCase.shipping_status
    );

    if (alreadySubmitted) {
      return res.status(409).json({ success: false, message: 'Shipment details have already been submitted for this refund case.' });
    }

    const timestamp = new Date().toISOString();
    const updateQuery = `
      UPDATE refund_cases
      SET updated_at = $1,
          resolution_status = $2,
          shipping_status = $3,
          buyer_shipped_at = $4,
          courier_name = COALESCE($5, courier_name),
          tracking_number = COALESCE($6, tracking_number),
          shipping_receipt_url = COALESCE($7, shipping_receipt_url),
          shipment_notes = COALESCE($8, shipment_notes)
      WHERE id = $9
      RETURNING *
    `;

    const updateValues = [timestamp, 'return_in_transit', 'in_transit', timestamp, trimmedCourier || null, trimmedTracking || null, trimmedReceiptUrl || null, trimmedNotes || null, refundId];
    const updateRes = await db.query(updateQuery, updateValues);
    const updatedCase = updateRes.rows[0];

    if (!updatedCase) {
      return res.status(500).json({ success: false, message: 'Failed to update shipment details' });
    }

    // Notify seller and buyer after shipping proof is submitted
    try {
      if (updatedCase.seller_id) {
        await createDedupedNotification({
          userId: updatedCase.seller_id,
          title: 'Product Shipped',
          message: 'The buyer has uploaded shipping proof. Please inspect the shipment and confirm receipt after receiving the product.',
          type: 'refund',
          referenceId: updatedCase.id,
          link: '/sellers/sellers%20returns.html'
        });
      }
      if (updatedCase.buyer_id) {
        await createDedupedNotification({
          userId: updatedCase.buyer_id,
          title: 'Shipment Uploaded',
          message: 'Your shipping proof has been received. The seller will confirm product receipt after delivery.',
          type: 'refund',
          referenceId: updatedCase.id,
          link: '/buyers/buyers%20return%20report.html'
        });
      }
    } catch (e) {
      console.warn('Could not create shipment notifications:', e.message || e);
    }

    syncRefundCase(updatedCase).catch(() => {});
    return res.status(200).json({ success: true, refundCase: updatedCase });
  } catch (error) {
    console.error('❌ Error in POST /api/refunds/:refundId/shipment-update:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

router.patch('/:caseId/status', protect, isAdmin, async (req, res) => {
  try {
    const { caseId } = req.params;
    const { status } = req.body;

    if (!caseId || !status) {
      return res.status(400).json({ success: false, message: 'Missing caseId or status' });
    }

    const updatedCase = await updateRefundCaseById(caseId, {
      status,
      updated_at: new Date().toISOString()
    });
    if (!updatedCase) return res.status(404).json({ success: false, message: 'Refund case not found' });
    syncRefundCase(updatedCase).catch(() => {});
    return res.status(200).json({ success: true, refundCase: updatedCase });
  } catch (error) {
    console.error('❌ Error in /api/refunds/:caseId/status:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

// ─── GET /api/refunds/:refundId — Poll refund case for real-time updates ────
router.get('/:refundId', protect, async (req, res) => {
  try {
    const { refundId } = req.params;
    const userId = req.user.id;

    if (!refundId) {
      return res.status(400).json({ success: false, message: 'Missing refundId' });
    }

    const refundCase = await fetchRefundCaseById(refundId);

    if (!refundCase) {
      return res.status(404).json({ success: false, message: 'Refund case not found' });
    }

    // Verify user has access (buyer, seller, or admin)
    if (req.user.role !== 'admin' && refundCase.buyer_id !== userId && refundCase.seller_id !== userId) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    // Count unread messages from other party
    let unreadCount = 0;
    try {
      let senderType = null;
      if (refundCase.buyer_id === userId) senderType = 'seller';
      else if (refundCase.seller_id === userId) senderType = 'buyer';
      else if (req.user.role === 'admin') senderType = 'all'; // admins see all unread

      const countRes = await db.query(
        `SELECT COUNT(*) FROM refund_messages WHERE refund_case_id = $1 AND is_read = false
         ${senderType !== 'all' ? 'AND sender_type = $2' : ''}`,
        senderType !== 'all' ? [refundId, senderType] : [refundId]
      );
      unreadCount = parseInt(countRes.rows[0]?.count || 0, 10);
    } catch (err) {
      console.warn('⚠️ Failed to count unread messages:', err.message);
    }

    console.log(`✅ Refund case ${refundId} fetched for polling. Unread: ${unreadCount}`);
    return res.status(200).json({
      success: true,
      refundCase: {
        ...refundCase,
        unreadCount
      }
    });
  } catch (error) {
    console.error('❌ Error in GET /api/refunds/:refundId:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
  }
});

module.exports = router;
