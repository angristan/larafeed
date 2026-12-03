/**
 * Durable background jobs and the outbox that hands them to Queues. Feed
 * refresh, OPML import, and favicon refresh share these tables, told apart
 * by `kind` and `topic`.
 */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const jobs = sqliteTable('jobs', {
    id: integer().primaryKey(),
    operationId: text().notNull(),
    kind: text().notNull(),
    state: text({
        enum: [
            'pending',
            'queued',
            'running',
            'succeeded',
            'failed',
            'dead_lettered',
            'canceled',
        ],
    }).notNull(),
    payloadJson: text().notNull(),
    attemptCount: integer().notNull().default(0),
    maxAttempts: integer().notNull(),
    availableAt: integer().notNull(),
    leaseOwner: text(),
    leaseExpiresAt: integer(),
    startedAt: integer(),
    completedAt: integer(),
    lastErrorClass: text(),
    lastErrorMessage: text(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
});

export const outboxMessages = sqliteTable('outbox_messages', {
    id: integer().primaryKey(),
    jobId: integer().notNull(),
    topic: text().notNull(),
    payloadJson: text().notNull(),
    state: text({
        enum: ['pending', 'leased', 'sent', 'dead_lettered'],
    }).notNull(),
    attemptCount: integer().notNull().default(0),
    availableAt: integer().notNull(),
    leaseOwner: text(),
    leaseExpiresAt: integer(),
    sentAt: integer(),
    lastErrorClass: text(),
    lastErrorMessage: text(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
});
