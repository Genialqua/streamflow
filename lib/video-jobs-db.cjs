const { Pool } = require('pg')
const { drizzle } = require('drizzle-orm/node-postgres')
const { index, integer, jsonb, pgTable, text, timestamp, uuid } = require('drizzle-orm/pg-core')

const videoJobs = pgTable('video_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  originalFilename: text('original_filename').notNull(),
  sourceBlobPath: text('source_blob_path').notNull(),
  status: text('status').notNull(),
  progress: integer('progress').notNull(),
  settings: jsonb('settings').notNull(),
  sourceMetadata: jsonb('source_metadata').notNull(),
  outputAssets: jsonb('output_assets').notNull(),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (table) => [index('video_jobs_status_created_at_idx').on(table.status, table.createdAt)])

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  connectionTimeoutMillis: 8000,
  idleTimeoutMillis: 30000,
})

const db = drizzle(pool, { schema: { videoJobs } })

module.exports = { db, pool, videoJobs }
