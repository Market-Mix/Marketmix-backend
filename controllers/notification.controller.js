const db = require('../config/db');
const { sendSuccess, sendError } = require('../utils/response');

let notificationHasLinkColumnCache = null;

async function notificationHasLinkColumn() {
  if (notificationHasLinkColumnCache !== null) {
    return notificationHasLinkColumnCache;
  }

  const query = `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_name = 'notifications' AND column_name = 'link'
  `;

  const result = await db.query(query);
  notificationHasLinkColumnCache = result.rows.length > 0;
  return notificationHasLinkColumnCache;
}

async function createDedupedNotification({ userId, title, message, type = 'account', link = null, referenceId = null }) {
  if (!userId || !title || !message) {
    throw new Error('Missing required fields for deduped notification');
  }

  const hasLink = await notificationHasLinkColumn();
  const existingQuery = referenceId
    ? hasLink
      ? `SELECT id FROM notifications
         WHERE user_id = $1 AND type = $2 AND title = $3
           AND link LIKE $4 AND is_deleted = FALSE
         LIMIT 1`
      : `SELECT id FROM notifications
         WHERE user_id = $1 AND type = $2 AND title = $3
           AND data->>'reference_id' = $4 AND is_deleted = FALSE
         LIMIT 1`
    : `SELECT id FROM notifications
       WHERE user_id = $1 AND type = $2 AND title = $3 AND message = $4
         AND is_deleted = FALSE
       LIMIT 1`;
  const existingParams = referenceId
    ? hasLink
      ? [userId, type, title, `%reference_id=${encodeURIComponent(referenceId)}%`]
      : [userId, type, title, String(referenceId)]
    : [userId, type, title, message];
  const existingResult = await db.query(existingQuery, existingParams);
  if (existingResult.rows.length > 0) {
    return existingResult.rows[0];
  }

  if (hasLink) {
    // If the schema has a dedicated `link` column we can't store arbitrary JSON there.
    // Append the referenceId to the link as a query param when provided so callers
    // can still include a reference identifier without altering the schema.
    let finalLink = link || null;
    if (referenceId) {
      try {
        const sep = finalLink && finalLink.includes('?') ? '&' : '?';
        finalLink = (finalLink ? finalLink : '') + `${sep}reference_id=${encodeURIComponent(referenceId)}`;
      } catch (e) { /* ignore */ }
    }

    const insertQuery = `
      INSERT INTO notifications (user_id, title, message, type, link, is_read, is_deleted, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, FALSE, FALSE, NOW(), NOW())
      RETURNING id
    `;
    const result = await db.query(insertQuery, [userId, title, message, type, finalLink || null]);
    return result.rows[0];
  }

  // When `data` JSONB is available, store both link and reference_id inside it.
  const insertQuery = `
    INSERT INTO notifications (user_id, title, message, type, data, is_read, is_deleted, created_at, updated_at)
    VALUES ($1, $2, $3, $4, jsonb_build_object('link', $5, 'reference_id', $6), FALSE, FALSE, NOW(), NOW())
    RETURNING id
  `;
  const result = await db.query(insertQuery, [userId, title, message, type, link || null, referenceId || null]);
  return result.rows[0];
}

/**
 * @desc    Create a notification for a user
 * @route   POST /api/notifications
 * @access  Private (Admin/System)
 *
 * Body: { user_id, title, message, type, link }
 */
    const createNotification = async (req, res) => {
  try {
    const { user_id, title, message, type = 'info', link, reference_id } = req.body;

    // Normalize common link shapes to avoid storing broken relative paths
    let normalizedLink = (link || '').toString().trim();
    if (normalizedLink) {
      const lower = normalizedLink.toLowerCase();
      // Fix common wishlist filename mismatches
      if (/^\/?(?:buyers\/)?buyers(?:%20|\s)wishlist\.html(?:\?.*)?$/i.test(normalizedLink)
          || /^\/?(?:buyers\/)?wishlist\.html(?:\?.*)?$/i.test(normalizedLink)
          || /^wishlist\.html(?:\?.*)?$/i.test(normalizedLink)) {
        normalizedLink = '/buyers/buyers%20wishlist.html';
      } else if (lower === 'buyers homepage.html' || lower === 'buyers/homepage.html' || lower === '/buyers/homepage.html') {
        normalizedLink = '/buyers/buyers%20homepage.html';
      } else if (/^\/?(?:buyers\/)?store-id\.html(?:\?.*)?$/i.test(normalizedLink)) {
        normalizedLink = '/buyers/store-id.html' + (normalizedLink.includes('?') ? normalizedLink.slice(normalizedLink.indexOf('?')) : '');
      } else {
        // If it's a bare filename like cart.html, assume it's under /buyers/
        if (/^[^/]+\.html(?:\?.*)?$/i.test(normalizedLink)) {
          normalizedLink = '/buyers/' + encodeURI(normalizedLink);
        } else if (!/^https?:\/\//i.test(normalizedLink) && !normalizedLink.startsWith('/')) {
          // Ensure leading slash for other relative paths and encode spaces
          normalizedLink = '/' + encodeURI(normalizedLink);
        } else {
          // Already absolute or starts with slash - encode any spaces
          normalizedLink = encodeURI(normalizedLink);
        }
      }
    } else {
      normalizedLink = null;
    }

    console.log('📩 createNotification request body:', req.body);

    if (!user_id || !title || !message) {
      return sendError(res, 400, 'Please provide user_id, title, and message');
    }

    const userResult = await db.query(
      'SELECT id FROM users WHERE id = $1',
      [user_id]
    );

    if (userResult.rows.length === 0) {
      return sendError(res, 404, 'User not found');
    }

    const hasLink = await notificationHasLinkColumn();

    let insertQuery;
    let params;

    if (hasLink) {
      insertQuery = `
        INSERT INTO notifications (user_id, title, message, type, link, is_read, is_deleted, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, FALSE, FALSE, NOW(), NOW())
        RETURNING id, user_id, title, message, type, is_read, link, created_at, updated_at, is_deleted
      `;
      // Append reference_id as query param if provided
      let finalLink = normalizedLink || null;
      if (reference_id) {
        try {
          const sep = finalLink && finalLink.includes('?') ? '&' : '?';
          finalLink = (finalLink ? finalLink : '') + `${sep}reference_id=${encodeURIComponent(reference_id)}`;
        } catch (e) { /* ignore */ }
      }
      params = [user_id, title, message, type, finalLink || null];
    } else {
      insertQuery = `
        INSERT INTO notifications (user_id, title, message, type, data, is_read, is_deleted, created_at, updated_at)
        VALUES ($1, $2, $3, $4, jsonb_build_object('link', $5, 'reference_id', $6), FALSE, FALSE, NOW(), NOW())
        RETURNING id, user_id, title, message, type, is_read, data->>'link' AS link, created_at, updated_at, is_deleted
      `;
      params = [user_id, title, message, type, normalizedLink || null, reference_id || null];
    }

    const result = await db.query(insertQuery, params);
    const notification = result.rows[0];

    console.log('✅ Notification inserted:', notification);

    return sendSuccess(res, 201, 'Notification created successfully', {
      notification: {
        id: notification.id,
        userId: notification.user_id,
        title: notification.title,
        message: notification.message,
        type: notification.type,
        isRead: notification.is_read,
        link: notification.link || null,
        createdAt: notification.created_at,
        updatedAt: notification.updated_at,
        isDeleted: notification.is_deleted
      }
    });

  } catch (error) {
    console.error('Create notification error:', error);
    return sendError(res, 500, 'Error creating notification', error);
  }
};

/**
 * @desc    Get all notifications for current user
 * @route   GET /api/notifications
 * @access  Private
 * @query   unread (boolean) - filter only unread notifications
 */
const getNotifications = async (req, res) => {
  try {
    const user_id = req.user.id;
    const { unread } = req.query;

    const hasLink = await notificationHasLinkColumn();
      const linkSelect = hasLink ? 'link' : `data->>'link' AS link`;
      const referenceSelect = hasLink ? null : `data->>'reference_id' AS reference_id`;

    // Include reference_id column when available in the data JSONB
    const selectParts = ['id', 'user_id', 'title', 'message', 'type', linkSelect, 'is_read', 'created_at', 'updated_at'];
    if (referenceSelect) selectParts.push(referenceSelect);
    selectParts.push(`data->>'banner_url' AS banner_url`);
    let query = `
      SELECT ${selectParts.join(', ')}
      FROM notifications
      WHERE user_id = $1 AND is_deleted = FALSE
    `;

    let params = [user_id];

    // Filter by unread if requested
    if (unread === 'true' || unread === '1') {
      query += ' AND is_read = FALSE';
    }

    query += ' ORDER BY created_at DESC LIMIT 50';

    const result = await db.query(query, params);

    const notifications = result.rows.map(notif => {
      // Try to obtain reference_id either from selected column or from link query param
      let referenceId = notif.reference_id || null;
      if (!referenceId && notif.link) {
        try {
          const url = new URL(notif.link, 'http://localhost');
          referenceId = url.searchParams.get('reference_id') || url.searchParams.get('ref') || null;
        } catch (e) {
          // fallback: attempt regex
          const m = String(notif.link).match(/[?&]reference_id=([^&]+)/);
          if (m) referenceId = decodeURIComponent(m[1]);
        }
      }
      return {
        id: notif.id,
        userId: notif.user_id,
        title: notif.title,
        message: notif.message,
        type: notif.type,
        link: notif.link,
        referenceId: referenceId || null,
        bannerUrl: notif.banner_url || null,
        isRead: notif.is_read,
        createdAt: notif.created_at,
        updatedAt: notif.updated_at
      };
    });

    // Count unread
    const unreadResult = await db.query(
      'SELECT COUNT(*) as count FROM notifications WHERE user_id = $1 AND is_deleted = FALSE AND is_read = FALSE',
      [user_id]
    );

    const unreadCount = parseInt(unreadResult.rows[0].count, 10);

    return sendSuccess(res, 200, 'Notifications retrieved successfully', {
      notifications,
      totalCount: notifications.length,
      unreadCount
    });
  } catch (error) {
    console.error('Get notifications error:', error);
    return sendError(res, 500, 'Error retrieving notifications', error);
  }
};

/**
 * @desc    Mark notification as read
 * @route   PUT /api/notifications/:notificationId/read
 * @access  Private
 */
const markAsRead = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const user_id = req.user.id;

    // Check if notification exists and belongs to user
    const notifResult = await db.query(
      'SELECT id FROM notifications WHERE id = $1 AND user_id = $2',
      [notificationId, user_id]
    );

    if (notifResult.rows.length === 0) {
      return sendError(res, 404, 'Notification not found');
    }

    // Update notification
    const result = await db.query(
      `UPDATE notifications 
       SET is_read = TRUE, updated_at = NOW()
       WHERE id = $1
       RETURNING id, is_read, updated_at`,
      [notificationId]
    );

    const notification = result.rows[0];

    return sendSuccess(res, 200, 'Notification marked as read', {
      notification: {
        id: notification.id,
        isRead: notification.is_read,
        updatedAt: notification.updated_at
      }
    });
  } catch (error) {
    console.error('Mark as read error:', error);
    return sendError(res, 500, 'Error marking notification as read', error);
  }
};

/**
 * @desc    Mark all notifications as read
 * @route   PUT /api/notifications/read-all
 * @access  Private
 */
const markAllAsRead = async (req, res) => {
  try {
    const user_id = req.user.id;

    // Update all unread notifications for user
    const result = await db.query(
      `UPDATE notifications 
       SET is_read = TRUE, updated_at = NOW()
       WHERE user_id = $1 AND is_read = FALSE AND is_deleted = FALSE
       RETURNING id`,
      [user_id]
    );

    const updatedCount = result.rows.length;

    return sendSuccess(res, 200, 'All notifications marked as read', {
      updatedCount
    });
  } catch (error) {
    console.error('Mark all as read error:', error);
    return sendError(res, 500, 'Error marking all notifications as read', error);
  }
};

/**
 * @desc    Delete a notification (soft delete)
 * @route   DELETE /api/notifications/:notificationId
 * @access  Private
 */
const deleteNotification = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const user_id = req.user.id;

    // Check if notification exists and belongs to user
    const notifResult = await db.query(
      'SELECT id FROM notifications WHERE id = $1 AND user_id = $2',
      [notificationId, user_id]
    );

    if (notifResult.rows.length === 0) {
      return sendError(res, 404, 'Notification not found');
    }

    // Soft delete notification
    await db.query(
      `UPDATE notifications 
       SET is_deleted = TRUE, updated_at = NOW()
       WHERE id = $1`,
      [notificationId]
    );

    return sendSuccess(res, 200, 'Notification deleted successfully');
  } catch (error) {
    console.error('Delete notification error:', error);
    return sendError(res, 500, 'Error deleting notification', error);
  }
};

/**
 * @desc    Delete all notifications for user (soft delete)
 * @route   DELETE /api/notifications
 * @access  Private
 */
const deleteAllNotifications = async (req, res) => {
  try {
    const user_id = req.user.id;

    // Soft delete all notifications for user
    const result = await db.query(
      `UPDATE notifications 
       SET is_deleted = TRUE, updated_at = NOW()
       WHERE user_id = $1 AND is_deleted = FALSE
       RETURNING id`,
      [user_id]
    );

    const deletedCount = result.rows.length;

    return sendSuccess(res, 200, 'All notifications deleted successfully', {
      deletedCount
    });
  } catch (error) {
    console.error('Delete all notifications error:', error);
    return sendError(res, 500, 'Error deleting all notifications', error);
  }
};

module.exports = {
  createNotification,
  getNotifications,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  deleteAllNotifications,
  createDedupedNotification
};