require('dotenv').config();
const db = require('../config/db');

async function createReviewSummariesTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS product_review_summaries (
        product_id UUID PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
        review_count INT NOT NULL,
        summary JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE product_review_summaries ENABLE ROW LEVEL SECURITY;
    `);
    console.log('product_review_summaries ready');
  } finally {
    await db.closePool();
  }
}

createReviewSummariesTable().catch(error => {
  console.error('Failed to create product_review_summaries:', error.message);
  process.exitCode = 1;
});
