const assert = require('assert');
const db = require('../config/db');
const { processWithdrawal } = require('../services/payout.service');

async function runWithdrawalTest({ withdrawal, fetchImpl }) {
  const queries = [];
  const clientQueries = [];
  const originalQuery = db.query;
  const originalPool = db.pool;
  const originalFetch = global.fetch;

  db.query = async (text, params) => {
    queries.push({ text, params });
    return { rows: [] };
  };
  db.pool = {
    connect: async () => ({
      query: async (text) => {
        clientQueries.push(text);
        if (text.startsWith('SELECT * FROM withdrawals')) return { rows: [withdrawal] };
        return { rows: [] };
      },
      release: () => {}
    })
  };
  global.fetch = fetchImpl;

  try {
    try {
      return { result: await processWithdrawal(withdrawal.id), error: null, queries, clientQueries };
    } catch (error) {
      return { result: null, error, queries, clientQueries };
    }
  } finally {
    db.query = originalQuery;
    db.pool = originalPool;
    global.fetch = originalFetch;
  }
}

async function main() {
  const baseWithdrawal = {
    id: 'withdrawal-1',
    seller_id: 'seller-1',
    amount: 1250,
    reference: 'withdrawal-reference',
    scheduled_for: new Date(0)
  };

  const recipientFailure = await runWithdrawalTest({
    withdrawal: baseWithdrawal,
    fetchImpl: async (url) => {
      assert.match(url, /transferrecipient$/);
      return { json: async () => ({ status: false, message: 'Recipient setup failed' }) };
    }
  });
  assert.deepStrictEqual(recipientFailure.result, { success: false, reason: 'Recipient setup failed' });
  assert(recipientFailure.queries.some(({ text }) => text.includes("SET status='failed'")));
  assert(recipientFailure.queries.some(({ text }) => text.includes('available_balance=available_balance+$1')));

  const transferFailure = await runWithdrawalTest({
    withdrawal: { ...baseWithdrawal, recipient_code: 'RCP_test' },
    fetchImpl: async () => {
      throw new Error('Transfer request failed');
    }
  });
  assert.match(transferFailure.error.message, /Transfer request failed/);
  assert.strictEqual(transferFailure.queries.length, 0);

  const transferDeclined = await runWithdrawalTest({
    withdrawal: { ...baseWithdrawal, recipient_code: 'RCP_test' },
    fetchImpl: async (url) => {
      assert.match(url, /\/transfer$/);
      return { json: async () => ({ status: false, message: 'Transfer not accepted' }) };
    }
  });
  assert.deepStrictEqual(transferDeclined.result, { success: false, reason: 'Transfer not accepted' });
  assert.strictEqual(transferDeclined.queries.length, 0);
}

main().then(() => {
  console.log('payout service tests passed');
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
