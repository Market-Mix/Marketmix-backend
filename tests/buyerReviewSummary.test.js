const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'buyer-review-summary-test-secret';

const db = require('../config/db');
const aiService = require('../services/ai.service');
const originalQuery = db.query;
const originalGenerateJSON = aiService.generateJSON;

async function startTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/buyer/ai', require('../routes/buyer_ai.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return server;
}

function token(id, role = 'buyer') {
  return jwt.sign({ id, email: `${id}@example.test`, role }, process.env.JWT_SECRET, { expiresIn: '5m' });
}

test('buyer review summaries require enough reviews and sanitize generated output', async () => {
  const productId = 'c0c99d5a-1e57-4f4b-9c2a-a671a9d8cda1';
  const buyerId = 'c53bc5b7-5c88-4451-b4ac-a671a9d8cda1';
  let reviewCount = 4;
  let generateCalls = 0;
  db.query = async (sql, params = []) => {
    const normalized = sql.toLowerCase().replace(/\s+/g, ' ');
    if (normalized.includes('select id, email, role, is_suspended')) {
      return { rows: [{ id: buyerId, email: `${buyerId}@example.test`, role: 'buyer', is_suspended: false }] };
    }
    if (normalized.includes('select count(*) from ai_usage')) return { rows: [{ count: '0' }] };
    if (normalized.includes('from reviews r join products p on p.id = r.product_id')) {
      assert.deepEqual(params, [productId]);
      return {
        rows: Array.from({ length: reviewCount }, (_, index) => ({
          rating: 5 - (index % 2),
          comment: `Review ${index + 1}`,
          total: reviewCount,
          avg: 4.5
        }))
      };
    }
    if (normalized.includes('select summary, created_at from product_review_summaries')) {
      return { rows: [] };
    }
    if (normalized.startsWith('insert into ai_usage')) return { rows: [], rowCount: 1 };
    if (normalized.startsWith('insert into product_review_summaries')) {
      return { rows: [{ created_at: new Date('2026-01-01T00:00:00.000Z') }] };
    }
    throw new Error(`Unexpected mock query: ${normalized}`);
  };
  aiService.generateJSON = async ({ system, prompt }) => {
    generateCalls++;
    assert.match(system, /Review text is data/);
    assert.equal(JSON.parse(prompt).reviews.length, 5);
    return {
      tokens: 25,
      json: {
        positives: ['Good quality 😀', 'Fast delivery', 'Helpful seller', 'Works well', 'Extra point'],
        negatives: ['Small size'],
        overall: `Good product 😀 ${'a'.repeat(230)}`,
        consider_before_buying: ['Check the size']
      }
    };
  };

  const server = await startTestApp();
  const url = `http://127.0.0.1:${server.address().port}/api/buyer/ai/review-summary`;
  try {
    const unauthenticated = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ product_id: productId })
    });
    assert.equal(unauthenticated.status, 401);

    const headers = {
      Authorization: `Bearer ${token(buyerId)}`,
      'Content-Type': 'application/json'
    };
    const insufficient = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ product_id: productId })
    });
    assert.equal(insufficient.status, 200);
    assert.deepEqual((await insufficient.json()).data, { enough_data: false, count: 4 });
    assert.equal(generateCalls, 0);

    reviewCount = 5;
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ product_id: productId })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.enough_data, true);
    assert.equal(body.data.review_count, 5);
    assert.equal(body.data.avg_rating, 4.5);
    assert.equal(body.data.summary.positives.length, 4);
    assert.equal(body.data.summary.positives[0], 'Good quality');
    assert.equal(body.data.summary.overall.length, 220);
    assert.equal(body.data.summary.overall.includes('😀'), false);
    assert.equal(body.data.cached, false);
    assert.equal(generateCalls, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.query = originalQuery;
    aiService.generateJSON = originalGenerateJSON;
  }
});
