const bcrypt = require('bcrypt');
const db = require('../config/db');
const { generateToken } = require('../utils/jwt');
const { sendSuccess, sendError, suspendedPayload } = require('../utils/response');
const { notifySeller } = require('../utils/sellerEmailService');
const crypto = require('crypto');
const sendEmail = require('../utils/sendEmail');
const { logAudit } = require('../utils/audit');
const { OAuth2Client } = require('google-auth-library');

const googleClient = new OAuth2Client();

const createSellerWelcomeNotification = async (userId) => {
  try {
    await db.query(
      `INSERT INTO notifications (user_id, title, message, type, data, is_read, is_deleted, created_at, updated_at)
       VALUES ($1, $2, $3, $4, jsonb_build_object('link', $5), FALSE, FALSE, NOW(), NOW())`,
      [
        userId,
        'Seller account created',
        'Welcome to MarketMix! Your seller account has been successfully created. Visit your notifications page to get started.',
        'account',
        '/sellers/sellers notification page.html'
      ]
    );
    console.log(`✅ Seller welcome notification created for user_id: ${userId}`);
  } catch (error) {
    console.error('❌ Failed to create seller welcome notification:', error);
  }
};

/**
 * @desc    Register new user
 * @route   POST /api/auth/register
 * @access  Public
 */
const register = async (req, res) => {
  try {
    const { email, password, firstName, lastName, fullName, phone, role } = req.body;

    // Handle both fullName and firstName/lastName formats
    let first_name, last_name;
    
    if (fullName) {
      // Split fullName into first and last name
      const nameParts = fullName.trim().split(' ');
      first_name = nameParts[0];
      last_name = nameParts.slice(1).join(' ') || nameParts[0]; // Use first name as last name if only one word
    } else {
      first_name = firstName;
      last_name = lastName;
    }

    // Validate required fields
    if (!email || !password || !first_name) {
      return sendError(res, 400, 'Please provide email, password, and name');
    }

    // Validate role
    const validRoles = ['buyer', 'seller'];
    if (role && !validRoles.includes(role)) {
      return sendError(res, 400, 'Invalid role. Must be either buyer or seller');
    }

    // Check if user already exists (including soft-deleted)
    const existingUser = await db.query(
      'SELECT id, is_deleted, role FROM users WHERE email = $1', 
      [email]
    );

    if (existingUser.rows.length > 0) {
      const existing = existingUser.rows[0];
      if (existing.is_deleted) {
        return sendError(res, 400, 'This account has been deleted. Please contact support.');
      }
      // If this is a seller who never finished store setup, tell frontend to log in and resume
      if (existing.role === 'seller') {
        const storeCheck = await db.query(
          `SELECT 1 FROM stores WHERE user_id = $1 AND is_deleted = false LIMIT 1`,
          [existing.id]
        );
        if (!storeCheck.rows.length) {
          return sendError(res, 409, 'An account with this email already exists but setup was not completed. Please log in to continue.', { resumeSetup: true });
        }
      }
      return sendError(res, 400, 'User with this email already exists');
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // Insert new user
    const result = await db.query(
      `INSERT INTO users (email, password_hash, first_name, last_name, phone, role) 
       VALUES ($1, $2, $3, $4, $5, $6) 
       RETURNING id, email, first_name, last_name, phone, role, created_at`,
      [email, passwordHash, first_name, last_name, phone || null, role || 'buyer']
    );

    const user = result.rows[0];
    await logAudit(user.id, 'USER_REGISTERED', 'user', user.id, { role: user.role });

    if (user.role === 'seller') {
      await createSellerWelcomeNotification(user.id);
    }

    // Generate token
    const token = generateToken({
      id: user.id,
      email: user.email,
      role: user.role
    }, user.role === 'admin' ? { expiresIn: '8h' } : undefined);

    return sendSuccess(res, 201, 'User registered successfully', {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        phone: user.phone,
        role: user.role
      },
      token
    });
  } catch (error) {
    console.error('Register error:', error);
    return sendError(res, 500, 'Error registering user', error);
  }
};

const googleAuth = async (req, res) => {
  try {
    const { credential, role, intent } = req.body;
    const audience = process.env.GOOGLE_CLIENT_ID;
    if (!audience) return sendError(res, 500, 'Google sign-in not configured');
    if (!credential || !['buyer', 'seller'].includes(role)) return sendError(res, 400, 'Invalid request');

    let g;
    try { g = (await googleClient.verifyIdToken({ idToken: credential, audience })).getPayload(); }
    catch { return sendError(res, 401, 'Google verification failed'); }
    if (!g.email_verified) return sendError(res, 401, 'Google email not verified');

    let { rows: [user] } = await db.query(
      `SELECT * FROM users WHERE google_id = $1 OR LOWER(email) = LOWER($2)
       ORDER BY (google_id = $1) DESC NULLS LAST LIMIT 1`, [g.sub, g.email]);
    const isNew = !user;

    if (user) {
      if (user.is_deleted) return sendError(res, 403, 'This account has been deleted');
      if (user.is_suspended && (!user.suspended_until || new Date(user.suspended_until) > new Date()))
        return sendError(res, 403, 'Your account has been suspended.', suspendedPayload(user));
      if (user.role !== role) return sendError(res, 403, `This email is registered as a ${user.role}`);
      if (user.google_id && user.google_id !== g.sub) return sendError(res, 409, 'Email linked to another Google account');
      if (!user.google_id) await db.query('UPDATE users SET google_id = $1 WHERE id = $2', [g.sub, user.id]);
    } else {
      if (intent !== 'signup') return sendError(res, 404, 'Account not found. Please sign up first.');
      const first = g.given_name || g.name || g.email.split('@')[0];
      ({ rows: [user] } = await db.query(
        `INSERT INTO users (email, first_name, last_name, role, google_id, avatar_url, is_verified)
         VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING *`,
        [g.email.toLowerCase(), first, g.family_name || first, role, g.sub, g.picture || null]));
      await logAudit(user.id, 'USER_REGISTERED', 'user', user.id, { role, via: 'google' });
      if (role === 'seller') await createSellerWelcomeNotification(user.id);
    }

    // KYC and withdrawals need this row
    if (role === 'seller') await db.query(
      `INSERT INTO seller_profiles (user_id, business_name, business_email)
       VALUES ($1,$2,$3) ON CONFLICT (user_id) DO NOTHING`,
      [user.id, `${user.first_name}'s Store`, user.email]);

    await logAudit(user.id, 'USER_LOGIN', 'user', user.id, { via: 'google' });
    const token = generateToken({ id: user.id, email: user.email, role: user.role });
    return sendSuccess(res, isNew ? 201 : 200, 'Success', {
      token,
      user: { id: user.id, email: user.email, firstName: user.first_name,
              lastName: user.last_name, role: user.role, avatar_url: user.avatar_url }
    });
  } catch (error) {
    console.error('Google auth error:', error);
    return sendError(res, 500, 'Google sign-in failed');
  }
};

/**
 * @desc    Login user
 * @route   POST /api/auth/login
 * @access  Public
 */
const login = async (req, res) => {
  try {
    const { email, password, role: expected_role } = req.body;

    // Validate input
    if (!email || !password) {
      return sendError(res, 400, 'Please provide email and password');
    }

    // Check if user exists and is not deleted
    const result = await db.query(
      'SELECT * FROM users WHERE email = $1 AND is_deleted = FALSE', 
      [email]
    );

    if (result.rows.length === 0) {
      return sendError(res, 401, 'Invalid email or password');
    }

    const user = result.rows[0];

    if (user.role !== 'admin' && user.is_suspended &&
        (!user.suspended_until || new Date(user.suspended_until) > new Date())) {
      return sendError(res, 403, 'Your account has been suspended.', suspendedPayload(user));
    }

    // Check if user signed up with Google (no password)
    if (!user.password_hash && user.google_id) {
      return sendError(res, 400, 'This account uses Google Sign-In. Please use "Sign in with Google" button.');
    }

    // Check if password exists
    if (!user.password_hash) {
      return sendError(res, 401, 'Invalid email or password');
    }

    // Verify password
    const isMatch = await bcrypt.compare(password, user.password_hash);

    if (!isMatch) {
      await logAudit(user.id, 'USER_LOGIN_FAILED', 'user', user.id, { description: 'Failed login attempt', email });
      return sendError(res, 401, 'Invalid email or password');
    }

    // Only allow login from expected role context if provided
    if (expected_role && user.role !== expected_role && user.role !== 'admin') {
      return sendError(res, 403, `This account is not registered as a ${expected_role}`);
    }

    // Generate token with actual user role
    const token = generateToken({
      id: user.id,
      email: user.email,
      role: user.role
    }, user.role === 'admin' ? { expiresIn: '8h' } : undefined);
    await logAudit(user.id, 'USER_LOGIN', 'user', user.id, { description: `${user.role} logged in`, email: user.email });

     if (user.role === 'seller') {
     notifySeller(user.id, 'newLogin', {
      ip: req.ip,
     device: req.headers['user-agent']?.substring(0, 80),
       time: new Date().toLocaleString()
      }).catch(err => console.error('EMAIL FAIL:', err));
}

    return sendSuccess(res, 200, 'Login successful', {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        phone: user.phone,
        role: user.role
      },
      token
    });
  } catch (error) {
    console.error('Login error:', error);
    return sendError(res, 500, 'Error logging in', error);
  }
};


/**
 * @desc    Get current user (UPDATED VERSION)
 * @route   GET /api/auth/me
 * @access  Private
 */
const getMe = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT 
        id, email, first_name, last_name, phone, role, avatar_url, google_id,
        address_line1, address_line2, city, state, postal_code, country,
        email_notifications, sms_notifications, push_notifications,
        created_at
       FROM users 
       WHERE id = $1 AND is_deleted = FALSE`,
      [req.user.id]
    );

    if (result.rows.length === 0) {
      return sendError(res, 404, 'User not found');
    }

    const user = result.rows[0];

    return sendSuccess(res, 200, 'User fetched successfully', {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        phone: user.phone,
        role: user.role,
        avatar_url: user.avatar_url,
        google_id: user.google_id,
        
        // Address fields
        address: user.address_line1,
        address2: user.address_line2 || '',
        city: user.city,
        state: user.state,
        postalCode: user.postal_code,
        country: user.country,
        
        // Notification preferences
        notificationPreferences: {
          email: user.email_notifications,
          sms: user.sms_notifications,
          inApp: user.push_notifications
        },
        
        createdAt: user.created_at
      }
    });
  } catch (error) {
    console.error('Get me error:', error);
    return sendError(res, 500, 'Error fetching user data', error);
  }
};

/**
 * @desc    Update password
 * @route   PUT /api/auth/password
 * @access  Private
 */
const updatePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return sendError(res, 400, 'Please provide current and new password');
    }

    // Get user with password
    const result = await db.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = result.rows[0];

    // Check if user has a password (Google users might not)
    if (!user.password_hash) {
      return sendError(res, 400, 'Cannot update password for Google Sign-In accounts');
    }

    // Verify current password
    const isMatch = await bcrypt.compare(currentPassword, user.password_hash);
    if (!isMatch) {
      return sendError(res, 401, 'Current password is incorrect');
    }

    // Hash new password
    const salt = await bcrypt.genSalt(10);
    const newPasswordHash = await bcrypt.hash(newPassword, salt);

    // Update password
    await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [
      newPasswordHash,
      req.user.id
    ]);
    await logAudit(req.user.id, 'PASSWORD_CHANGED', 'user', req.user.id);

    return sendSuccess(res, 200, 'Password updated successfully');
  } catch (error) {
    console.error('Update password error:', error);
    return sendError(res, 500, 'Error updating password', error);
  }
};

/**
 * @desc    Logout user
 * @route   POST /api/auth/logout
 * @access  Private
 *
 * Optionally accepts: { cartItems } to persist guest cart on logout
 */
const logout = async (req, res) => {
  try {
    const user_id = req.user.id;
    const { cartItems } = req.body;

    // If cart items are provided, they will be handled by frontend localStorage
    // Backend just clears the token and confirms logout
    
    await logAudit(user_id, 'USER_LOGOUT', 'user', user_id);

    // Cookie clearing disabled.
    // res.clearCookie('token');
    
    return sendSuccess(res, 200, 'Logged out successfully', {
      message: 'Your cart has been saved locally. It will sync when you log back in.',
      cartItemsSaved: cartItems?.length || 0
    });
  } catch (error) {
    console.error('Logout error:', error);
    // Always clear token even if there's an error
    res.clearCookie('token');
    return sendSuccess(res, 200, 'Logged out successfully');
  }
};

/**
 * @desc    Update user phone number
 * @route   PUT /api/auth/update-phone
 * @access  Private
 */
const updatePhone = async (req, res) => {
  try {
    const { phone } = req.body;

    // Validate phone number
    if (!phone) {
      return sendError(res, 400, 'Please provide a phone number');
    }

    // Basic phone validation (10-15 digits)
    const phoneDigits = phone.replace(/[^0-9]/g, '');
    if (phoneDigits.length < 10 || phoneDigits.length > 15) {
      return sendError(res, 400, 'Please provide a valid phone number');
    }

    // Update phone number in database
    const result = await db.query(
      'UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2 RETURNING id, email, first_name, last_name, phone, role, created_at',
      [phone, req.user.id]
    );

    if (result.rows.length === 0) {
      return sendError(res, 404, 'User not found');
    }

    const user = result.rows[0];

    console.log(`✅ Phone number updated for user: ${user.email}`);

    return sendSuccess(res, 200, 'Phone number updated successfully', {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        phone: user.phone,
        role: user.role,
        createdAt: user.created_at
      }
    });
  } catch (error) {
    console.error('Update phone error:', error);
    return sendError(res, 500, 'Error updating phone number', error);
  }
};


/**
/**
// Add these functions to your auth.controller.js

/**
 * @desc    Update profile
 * @route   PUT /api/auth/update-profile
 * @access  Private
 */
const updateProfile = async (req, res) => {
  try {
    const { firstName, lastName, fullName, phone, avatar_url } = req.body;

    // Determine names
    let first_name = firstName;
    let last_name = lastName;
    if (fullName) {
      const parts = fullName.trim().split(' ');
      first_name = parts[0];
      last_name = parts.slice(1).join(' ') || parts[0];
    }

    // Build update fields dynamically
    const fields = [];
    const values = [];
    let idx = 1;
    if (first_name) { fields.push(`first_name = $${idx++}`); values.push(first_name); }
    if (last_name) { fields.push(`last_name = $${idx++}`); values.push(last_name); }
    if (phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(phone); }
    if (avatar_url !== undefined) { fields.push(`avatar_url = $${idx++}`); values.push(avatar_url); }

    if (fields.length === 0) {
      return sendError(res, 400, 'No profile fields provided to update');
    }

    const query = `UPDATE users SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${idx} RETURNING id, email, first_name, last_name, phone, role, avatar_url, created_at`;
    values.push(req.user.id);

    const result = await db.query(query, values);
    if (result.rows.length === 0) return sendError(res, 404, 'User not found');

    const user = result.rows[0];
    return sendSuccess(res, 200, 'Profile updated successfully', {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        phone: user.phone,
        role: user.role,
        avatar_url: user.avatar_url,
        createdAt: user.created_at
      }
    });
  } catch (error) {
    console.error('Update profile error:', error);
    return sendError(res, 500, 'Error updating profile', error);
  }
};

/**
 * @desc    Change password (wrapper for updatePassword)
 * @route   PUT /api/auth/change-password
 * @access  Private
 */
const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return sendError(res, 400, 'Please provide current and new password');
    }

    if (newPassword.length < 8) {
      return sendError(res, 400, 'New password must be at least 8 characters long');
    }

    const result = await db.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = result.rows[0];
    if (!user) return sendError(res, 404, 'User not found');

    if (!user.password_hash) {
      return sendError(res, 400, 'Cannot update password for Google Sign-In accounts');
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password_hash);
    if (!isMatch) return sendError(res, 401, 'Current password is incorrect');

    const salt = await bcrypt.genSalt(10);
    const newPasswordHash = await bcrypt.hash(newPassword, salt);

    await db.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [
      newPasswordHash, 
      req.user.id
    ]);
    await logAudit(req.user.id, 'PASSWORD_CHANGED', 'user', req.user.id);

    console.log(`✅ Password changed for user: ${user.email}`);

    return sendSuccess(res, 200, 'Password changed successfully');
  } catch (error) {
    console.error('Change password error:', error);
    return sendError(res, 500, 'Error changing password', error);
  }
};

/**
 * @desc    Update address
 * @route   PUT /api/auth/update-address
 * @access  Private
 */
const updateAddress = async (req, res) => {
  try {
    const {
      address,      // Match frontend field name
      address2,
      city,
      state,
      postalCode,   // Match frontend field name
      country
    } = req.body;

    // At least one address field must be provided
    if (!address && !address2 && !city && !state && !postalCode && !country) {
      return sendError(res, 400, 'No address fields provided to update');
    }

    const fields = [];
    const values = [];
    let idx = 1;
    
    if (address !== undefined) { fields.push(`address_line1 = $${idx++}`); values.push(address); }
    if (address2 !== undefined) { fields.push(`address_line2 = $${idx++}`); values.push(address2); }
    if (city !== undefined) { fields.push(`city = $${idx++}`); values.push(city); }
    if (state !== undefined) { fields.push(`state = $${idx++}`); values.push(state); }
    if (postalCode !== undefined) { fields.push(`postal_code = $${idx++}`); values.push(postalCode); }
    if (country !== undefined) { fields.push(`country = $${idx++}`); values.push(country); }

    const query = `UPDATE users SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${idx} RETURNING id, email, first_name, last_name, phone, address_line1, address_line2, city, state, postal_code, country`;
    values.push(req.user.id);

    const result = await db.query(query, values);
    if (result.rows.length === 0) return sendError(res, 404, 'User not found');

    const user = result.rows[0];
    console.log(`✅ Address updated for user: ${user.email}`);

    // Also sync into addresses table so it shows up in checkout
    if (user.address_line1) {
      const existingAddr = await db.query(
        `SELECT id FROM addresses WHERE user_id = $1 AND is_deleted = false ORDER BY is_default DESC, created_at ASC LIMIT 1`,
        [req.user.id]
      );

      if (existingAddr.rows.length) {
        await db.query(
          `UPDATE addresses SET
             full_name = COALESCE(full_name, $1),
             address_line1 = $2,
             address_line2 = $3,
             city = $4,
             state = $5,
             postal_code = $6,
             country = $7,
             updated_at = NOW()
           WHERE id = $8`,
          [
            `${user.first_name || ''} ${user.last_name || ''}`.trim(),
            user.address_line1,
            user.address_line2 || null,
            user.city,
            user.state,
            user.postal_code,
            user.country,
            existingAddr.rows[0].id
          ]
        );
      } else {
        await db.query(
          `INSERT INTO addresses (user_id, full_name, phone, address_line1, address_line2, city, state, country, postal_code, is_default)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)`,
          [
            req.user.id,
            `${user.first_name || ''} ${user.last_name || ''}`.trim(),
            user.phone || null,
            user.address_line1,
            user.address_line2 || null,
            user.city,
            user.state,
            user.country || 'Nigeria',
            user.postal_code
          ]
        );
      }
    }

    return sendSuccess(res, 200, 'Address updated successfully', {
      address: {
        address: user.address_line1,
        address2: user.address_line2 || '',
        city: user.city,
        state: user.state,
        postalCode: user.postal_code,
        country: user.country
      }
    });
  } catch (error) {
    console.error('Update address error:', error);
    return sendError(res, 500, 'Error updating address', error);
  }
};

/**
 * @desc    Update notification preferences
 * @route   PUT /api/auth/notification-preferences
 * @access  Private
 */
const updateNotificationPreferences = async (req, res) => {
  try {
    const { email, sms, inApp } = req.body;

    // At least one preference should be provided
    if (email === undefined && sms === undefined && inApp === undefined) {
      return sendError(res, 400, 'No notification preferences provided');
    }

    const fields = [];
    const values = [];
    let idx = 1;
    
    if (email !== undefined) { fields.push(`email_notifications = $${idx++}`); values.push(email); }
    if (sms !== undefined) { fields.push(`sms_notifications = $${idx++}`); values.push(sms); }
    if (inApp !== undefined) { fields.push(`push_notifications = $${idx++}`); values.push(inApp); }

    const query = `UPDATE users SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${idx} RETURNING id, email_notifications, sms_notifications, push_notifications`;
    values.push(req.user.id);

    const result = await db.query(query, values);
    if (result.rows.length === 0) return sendError(res, 404, 'User not found');

    const user = result.rows[0];
    console.log(`✅ Notification preferences updated for user ID: ${req.user.id}`);

    return sendSuccess(res, 200, 'Notification preferences updated', { 
      preferences: {
        email: user.email_notifications,
        sms: user.sms_notifications,
        inApp: user.push_notifications
      }
    });
  } catch (error) {
    console.error('Update notification preferences error:', error);
    return sendError(res, 500, 'Error updating notification preferences', error);
  }
};

/**
 * @desc    Delete (soft) account
 * @route   DELETE /api/auth/delete-account
 * @access  Private
 */
const deleteAccount = async (req, res) => {
  try {
    const { password } = req.body;

    if (!password) {
      return sendError(res, 400, 'Please provide your password to confirm deletion');
    }

    // Get user with password
    const userResult = await db.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = userResult.rows[0];

    if (!user) return sendError(res, 404, 'User not found');

    // Verify password (skip for Google users)
    if (user.password_hash) {
      const isMatch = await bcrypt.compare(password, user.password_hash);
      if (!isMatch) {
        return sendError(res, 401, 'Incorrect password');
      }
    }

    // Soft delete: mark is_deleted and append timestamp to email to avoid unique constraint
    const result = await db.query(
      `UPDATE users SET 
        is_deleted = TRUE, 
        email = CONCAT(email, '--deleted-', EXTRACT(EPOCH FROM NOW())::text), 
        updated_at = NOW() 
       WHERE id = $1 
       RETURNING id, email`,
      [req.user.id]
    );

    if (result.rows.length === 0) return sendError(res, 404, 'User not found');

    await logAudit(req.user.id, 'USER_DELETED', 'user', req.user.id, { reason: req.body.reason || 'self' });

    console.log(`✅ Account deleted for user: ${user.email}`);

    return sendSuccess(res, 200, 'Account deleted successfully');
  } catch (error) {
    console.error('Delete account error:', error);
    return sendError(res, 500, 'Error deleting account', error);
  }
};

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://marketmix.vercel.app';
/**
 * @desc Request password reset (works for both buyer/seller — role-agnostic)
 * @route POST /api/auth/forgot-password
 */
const forgotPassword = async (req, res) => {
  try {
    const { email, role } = req.body; // role: 'buyer' | 'seller' (for redirect link only)
    if (!email) return sendError(res, 400, 'Email is required');

    const result = await db.query(
      'SELECT id, first_name, role FROM users WHERE email = $1 AND is_deleted = false',
      [email]
    );

    // Always return success (don't leak whether email exists)
    if (result.rows.length === 0) {
      return sendSuccess(res, 200, 'If that email exists, reset instructions have been sent');
    }

    const user = result.rows[0];
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await db.query(
      'UPDATE users SET reset_token = $1, reset_token_expires = $2 WHERE id = $3',
      [token, expires, user.id]
    );

    const portal = role === 'seller' ? 'sellers' : 'buyers';
    const resetLink = `${FRONTEND_URL}/${portal}/reset-password.html?token=${token}`;

    await sendEmail({
      to: email,
      subject: 'Reset your MarketMix password',
      html: `<p>Hi ${user.first_name || ''},</p>
             <p>Click below to reset your password. This link expires in 1 hour.</p>
             <p><a href="${resetLink}" style="background:#1d4ed8;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none">Reset Password</a></p>
             <p>If you didn't request this, ignore this email.</p>`
    });

    return sendSuccess(res, 200, 'If that email exists, reset instructions have been sent');
  } catch (error) {
    console.error('Forgot password error:', error);
    return sendError(res, 500, 'Error processing request', error);
  }
};

/**
 * @desc Reset password using token
 * @route POST /api/auth/reset-password
 */
const resetPassword = async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) return sendError(res, 400, 'Token and new password are required');
    if (newPassword.length < 8) return sendError(res, 400, 'Password must be at least 8 characters');

    const result = await db.query(
      `SELECT id, reset_token_expires FROM users 
       WHERE reset_token = $1 AND is_deleted = false`,
      [token]
    );

    if (result.rows.length === 0) {
      return sendError(res, 400, 'Invalid or expired reset token');
    }

    const user = result.rows[0];
    if (new Date() > new Date(user.reset_token_expires)) {
      return sendError(res, 400, 'Reset token has expired. Please request a new one.');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(newPassword, salt);

    await db.query(
      `UPDATE users SET password_hash = $1, reset_token = NULL, reset_token_expires = NULL, updated_at = NOW()
       WHERE id = $2`,
      [passwordHash, user.id]
    );

    return sendSuccess(res, 200, 'Password reset successfully. You can now log in.');
  } catch (error) {
    console.error('Reset password error:', error);
    return sendError(res, 500, 'Error resetting password', error);
  }
};

// UPDATE YOUR MODULE.EXPORTS to include all functions:
module.exports = {
  register,
  googleAuth,
  login,
  forgotPassword,
  resetPassword,
  getMe,
  updatePassword,
  updatePhone,
  logout,
  updateProfile,
  changePassword,
  updateAddress,
  updateNotificationPreferences,
  deleteAccount
};

