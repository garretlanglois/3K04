/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Provides the shared SQLite connection for the HMS. Opens the
 * database, applies connection settings, creates all tables if they don't
 * already exist, and runs queued transactions.
 */

import { Database, open } from "sqlite";
import sqlite3 from "sqlite3";
import { config } from "../conf/config";

// Applied on every connection, before any transaction starts.
// foreign_keys is off by default in SQLite and must be set per connection.
const PRAGMAS: [name: string, value: string][] = [
  ["foreign_keys", "ON"],
  ["journal_mode", "WAL"],
  ["synchronous", "FULL"],
  ["cache_size", "-64000"],
  ["temp_store", "MEMORY"],
  ["wal_autocheckpoint", "1000"],
  // Makes INSERT OR REPLACE fire delete triggers, so it can't be used to
  // overwrite a protected record (see section 20 below).
  ["recursive_triggers", "ON"],
];

// Tables of stored events and action logs. They can only be added to,
// never changed or deleted (HMS-NFR-017); triggers enforce it.
export const PROTECTED_TABLES = [
  "received_messages",
  "event_records",
  "sync_batches",
  "user_action_logs",
] as const;

async function createTables(db: Database): Promise<void> {
  // 1. Hospital wards
  await db.exec(`
    CREATE TABLE IF NOT EXISTS wards (
        ward_id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL UNIQUE
    ) STRICT;
  `);

  // 2. Staff roles
  await db.exec(`
    CREATE TABLE IF NOT EXISTS roles (
        role_id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
    ) STRICT;
  `);

  // 3. Actions permitted for each role
  await db.exec(`
    CREATE TABLE IF NOT EXISTS role_permissions (
        role_id INTEGER NOT NULL REFERENCES roles(role_id),
        permission_code TEXT NOT NULL,
        PRIMARY KEY (role_id, permission_code)
    ) STRICT;
  `);

  // 4. Staff accounts
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY NOT NULL,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        badge_id TEXT UNIQUE,
        role_id INTEGER NOT NULL REFERENCES roles(role_id),
        is_active INTEGER NOT NULL DEFAULT 1
            CHECK (is_active IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    ) STRICT;
  `);

  // 5. Registered ADCs
  await db.exec(`
    CREATE TABLE IF NOT EXISTS cabinets (
        cabinet_id TEXT PRIMARY KEY NOT NULL,
        ward_id TEXT NOT NULL REFERENCES wards(ward_id),
        is_active INTEGER NOT NULL DEFAULT 1
            CHECK (is_active IN (0, 1)),
        registered_at INTEGER NOT NULL,
        retired_at INTEGER,
        credential_ref TEXT NOT NULL,
        CHECK (retired_at IS NULL OR is_active = 0),
        CHECK (retired_at IS NULL OR retired_at >= registered_at)
    ) STRICT;
  `);

  // 6. Latest cabinet status
  await db.exec(`
    CREATE TABLE IF NOT EXISTS cabinet_status (
        cabinet_id TEXT PRIMARY KEY NOT NULL
            REFERENCES cabinets(cabinet_id),
        connection_state TEXT NOT NULL DEFAULT 'OFFLINE'
            CHECK (connection_state IN (
                'ONLINE', 'OFFLINE', 'DATA_ERROR'
            )),
        mode TEXT,
        last_valid_message_at INTEGER,
        last_status_at INTEGER,
        offline_since INTEGER,
        sync_state TEXT NOT NULL DEFAULT 'UNKNOWN'
            CHECK (sync_state IN (
                'UNKNOWN', 'PENDING', 'SYNCING', 'CURRENT', 'FAILED'
            ))
    ) STRICT;
  `);

  // 7. Medication definitions
  await db.exec(`
    CREATE TABLE IF NOT EXISTS medications (
        medication_id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        par_min INTEGER NOT NULL DEFAULT 5
            CHECK (par_min >= 0),
        max_dispense INTEGER NOT NULL
            CHECK (max_dispense > 0)
    ) STRICT;
  `);

  // 8. Accepted incoming messages and duplicate detection
  await db.exec(`
    CREATE TABLE IF NOT EXISTS received_messages (
        message_id TEXT PRIMARY KEY NOT NULL,
        cabinet_id TEXT NOT NULL REFERENCES cabinets(cabinet_id),
        message_type TEXT NOT NULL,
        protocol_version INTEGER NOT NULL
            CHECK (protocol_version > 0),
        occurred_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
            CHECK (json_valid(payload_json)),
        UNIQUE (message_id, cabinet_id)
    ) STRICT;
  `);

  // 9. Current inventory per cabinet drawer and medication
  await db.exec(`
    CREATE TABLE IF NOT EXISTS inventory (
        cabinet_id TEXT NOT NULL REFERENCES cabinets(cabinet_id),
        drawer_id TEXT NOT NULL,
        medication_id TEXT NOT NULL
            REFERENCES medications(medication_id),
        quantity INTEGER NOT NULL CHECK (quantity >= 0),
        observed_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        source_message_id TEXT NOT NULL,

        PRIMARY KEY (cabinet_id, drawer_id, medication_id),

        FOREIGN KEY (source_message_id, cabinet_id)
            REFERENCES received_messages(message_id, cabinet_id)
    ) STRICT;
  `);

  // 10. Scheduled dose orders; no patient identifiers
  await db.exec(`
    CREATE TABLE IF NOT EXISTS dose_orders (
        order_id TEXT PRIMARY KEY NOT NULL,
        medication_id TEXT NOT NULL
            REFERENCES medications(medication_id),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        scheduled_at INTEGER NOT NULL,
        ward_id TEXT NOT NULL REFERENCES wards(ward_id),
        cabinet_id TEXT NOT NULL REFERENCES cabinets(cabinet_id),
        status TEXT NOT NULL DEFAULT 'SCHEDULED'
            CHECK (status IN (
                'SCHEDULED',
                'AWAITING_SYNC',
                'DISPENSED',
                'MISSED',
                'CANCELLED'
            )),
        created_by TEXT NOT NULL REFERENCES users(user_id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cancelled_at INTEGER,

        CHECK (
            (status = 'CANCELLED' AND cancelled_at IS NOT NULL)
            OR
            (status <> 'CANCELLED' AND cancelled_at IS NULL)
        )
    ) STRICT;
  `);

  // 11. Historical ADC events
  // record_index distinguishes multiple records within one message.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS event_records (
        event_id INTEGER PRIMARY KEY,
        message_id TEXT NOT NULL,
        record_index INTEGER NOT NULL DEFAULT 0
            CHECK (record_index >= 0),
        cabinet_id TEXT NOT NULL REFERENCES cabinets(cabinet_id),
        ward_id_at_event TEXT NOT NULL REFERENCES wards(ward_id),
        user_id TEXT REFERENCES users(user_id),
        medication_id TEXT REFERENCES medications(medication_id),
        order_id TEXT REFERENCES dose_orders(order_id),
        event_type TEXT NOT NULL,
        quantity INTEGER CHECK (quantity >= 0),
        occurred_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}'
            CHECK (json_valid(details_json)),

        UNIQUE (message_id, record_index),

        FOREIGN KEY (message_id, cabinet_id)
            REFERENCES received_messages(message_id, cabinet_id)
    ) STRICT;
  `);

  // 12. Alarm lifecycle
  // Acknowledgement and clearance are independent.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS alarms (
        alarm_id TEXT PRIMARY KEY NOT NULL,
        cabinet_id TEXT REFERENCES cabinets(cabinet_id),
        ward_id TEXT NOT NULL REFERENCES wards(ward_id),
        medication_id TEXT REFERENCES medications(medication_id),
        order_id TEXT REFERENCES dose_orders(order_id),
        type TEXT NOT NULL,
        severity TEXT NOT NULL
            CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
        raised_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        acknowledged_by TEXT REFERENCES users(user_id),
        acknowledged_at INTEGER,
        cleared_at INTEGER,
        escalated_at INTEGER,
        superseded_by_alarm_id TEXT REFERENCES alarms(alarm_id),

        CHECK (
            (acknowledged_by IS NULL AND acknowledged_at IS NULL)
            OR
            (acknowledged_by IS NOT NULL AND acknowledged_at IS NOT NULL)
        ),

        CHECK (
            superseded_by_alarm_id IS NULL
            OR superseded_by_alarm_id <> alarm_id
        ),

        CHECK (
            type <> 'NETWORK_OUTAGE'
            OR cabinet_id IS NULL
        )
    ) STRICT;
  `);

  // 13. HMS action audit trail
  // user_id can be NULL for an unknown username or a system action.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS user_action_logs (
        log_id INTEGER PRIMARY KEY,
        user_id TEXT REFERENCES users(user_id),
        attempted_username TEXT,
        cabinet_id TEXT REFERENCES cabinets(cabinet_id),
        medication_id TEXT REFERENCES medications(medication_id),
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        occurred_at INTEGER NOT NULL,
        outcome TEXT NOT NULL
            CHECK (outcome IN ('SUCCESS', 'DENIED', 'FAILED')),
        details_json TEXT NOT NULL DEFAULT '{}'
            CHECK (json_valid(details_json))
    ) STRICT;
  `);

  // 14. Successfully committed synchronization batches
  await db.exec(`
    CREATE TABLE IF NOT EXISTS sync_batches (
        cabinet_id TEXT NOT NULL REFERENCES cabinets(cabinet_id),
        batch_id TEXT NOT NULL,
        batch_message_id TEXT NOT NULL UNIQUE,
        message_count INTEGER NOT NULL CHECK (message_count >= 0),
        committed_at INTEGER NOT NULL,

        PRIMARY KEY (cabinet_id, batch_id),

        FOREIGN KEY (batch_message_id, cabinet_id)
            REFERENCES received_messages(message_id, cabinet_id)
    ) STRICT;
  `);

  // 15. Versioned configuration snapshots
  await db.exec(`
    CREATE TABLE IF NOT EXISTS configuration_versions (
        config_id INTEGER PRIMARY KEY,
        config_type TEXT NOT NULL
            CHECK (config_type IN (
                'AUTHORIZED_USERS', 'MEDICATIONS'
            )),
        version INTEGER NOT NULL CHECK (version > 0),
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        created_by TEXT NOT NULL REFERENCES users(user_id),
        created_at INTEGER NOT NULL,

        UNIQUE (config_type, version),
        UNIQUE (config_id, config_type)
    ) STRICT;
  `);

  // 16. Desired and acknowledged configurations for each ADC
  await db.exec(`
    CREATE TABLE IF NOT EXISTS cabinet_config_state (
        cabinet_id TEXT NOT NULL REFERENCES cabinets(cabinet_id),
        config_type TEXT NOT NULL
            CHECK (config_type IN (
                'AUTHORIZED_USERS', 'MEDICATIONS'
            )),
        desired_config_id INTEGER NOT NULL,
        acknowledged_config_id INTEGER,
        acknowledged_at INTEGER,

        PRIMARY KEY (cabinet_id, config_type),

        FOREIGN KEY (desired_config_id, config_type)
            REFERENCES configuration_versions(config_id, config_type),

        FOREIGN KEY (acknowledged_config_id, config_type)
            REFERENCES configuration_versions(config_id, config_type),

        CHECK (
            (acknowledged_config_id IS NULL AND acknowledged_at IS NULL)
            OR
            (acknowledged_config_id IS NOT NULL AND acknowledged_at IS NOT NULL)
        )
    ) STRICT;
  `);

  // 17. Outgoing messages and retry tracking
  await db.exec(`
    CREATE TABLE IF NOT EXISTS outbound_messages (
        message_id TEXT PRIMARY KEY NOT NULL,
        cabinet_id TEXT NOT NULL REFERENCES cabinets(cabinet_id),
        message_type TEXT NOT NULL,
        config_id INTEGER REFERENCES configuration_versions(config_id),
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        status TEXT NOT NULL DEFAULT 'PENDING'
            CHECK (status IN (
                'PENDING', 'SENT', 'ACKNOWLEDGED', 'FAILED'
            )),
        attempt_count INTEGER NOT NULL DEFAULT 0
            CHECK (attempt_count >= 0),
        created_at INTEGER NOT NULL,
        last_sent_at INTEGER,
        next_retry_at INTEGER,
        acknowledged_at INTEGER,
        last_error TEXT,

        CHECK (
            (status = 'ACKNOWLEDGED' AND acknowledged_at IS NOT NULL)
            OR
            (status <> 'ACKNOWLEDGED' AND acknowledged_at IS NULL)
        )
    ) STRICT;
  `);

  // 18. Login sessions. The browser keeps a random token; only its SHA-256
  // hash is stored, so a copy of the database can't be used to sign in.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(user_id),
        created_at INTEGER NOT NULL,
        -- Last user input; the session locks T_HMS_SESSION after it.
        last_active_at INTEGER NOT NULL,
        ended_at INTEGER,
        CHECK (last_active_at >= created_at)
    ) STRICT;
  `);

  // 19. Indexes for history searches (HMS-FR-005). Every search has a date
  // range, so each index ends with the time column.
  await db.exec(`
    CREATE INDEX IF NOT EXISTS event_records_by_time
        ON event_records (occurred_at);
    CREATE INDEX IF NOT EXISTS event_records_by_cabinet
        ON event_records (cabinet_id, occurred_at);
    CREATE INDEX IF NOT EXISTS event_records_by_medication
        ON event_records (medication_id, occurred_at);
    CREATE INDEX IF NOT EXISTS event_records_by_user
        ON event_records (user_id, occurred_at);
    CREATE INDEX IF NOT EXISTS event_records_by_type
        ON event_records (event_type, occurred_at);

    CREATE INDEX IF NOT EXISTS user_action_logs_by_time
        ON user_action_logs (occurred_at);
    CREATE INDEX IF NOT EXISTS user_action_logs_by_cabinet
        ON user_action_logs (cabinet_id, occurred_at);
    CREATE INDEX IF NOT EXISTS user_action_logs_by_medication
        ON user_action_logs (medication_id, occurred_at);
    CREATE INDEX IF NOT EXISTS user_action_logs_by_user
        ON user_action_logs (user_id, occurred_at);
    CREATE INDEX IF NOT EXISTS user_action_logs_by_action
        ON user_action_logs (action, occurred_at);
  `);

  // 20. Stored events and action logs can't be edited or deleted
  // (HMS-NFR-017). Every UPDATE or DELETE on them fails, whatever code or
  // role tries it, so they are kept permanently (beyond the 2-year minimum).
  for (const table of PROTECTED_TABLES) {
    for (const operation of ["UPDATE", "DELETE"]) {
      await db.exec(`
        CREATE TRIGGER IF NOT EXISTS ${table}_no_${operation.toLowerCase()}
        BEFORE ${operation} ON ${table}
        BEGIN
          SELECT RAISE(ABORT,
            '${table} records cannot be edited or deleted (HMS-NFR-017)');
        END;
      `);
    }
  }
}

// Next.js loads this module separately for startup code and for routes, and
// reloads it on every edit in dev. Keeping the connection on globalThis
// makes all of them share one.
const globalForDb = globalThis as typeof globalThis & {
  hmsDb?: Promise<Database>;
  // Most recent transaction; the next one waits for it (see withTransaction).
  hmsLastTransaction?: Promise<unknown>;
};

// Runs work inside one transaction: everything commits, or nothing does.
// All code shares one connection, and SQLite allows one transaction per
// connection, so transactions are queued to run one at a time.
export function withTransaction<T>(
  work: (db: Database) => Promise<T>,
): Promise<T> {
  const previous = globalForDb.hmsLastTransaction ?? Promise.resolve();

  const result = previous.then(async () => {
    const db = await getDb();
    await db.exec("BEGIN IMMEDIATE;");
    try {
      const value = await work(db);
      await db.exec("COMMIT;");
      return value;
    } catch (err) {
      // SQLite may have already rolled back; keep the original error.
      await db.exec("ROLLBACK;").catch(() => {});
      throw err;
    }
  });

  // A failed transaction must not block the ones queued after it.
  globalForDb.hmsLastTransaction = result.catch(() => {});
  return result;
}

// Returns the shared connection, opening it on first use.
// The promise is stored so callers that arrive together share one open.
export function getDb(): Promise<Database> {
  if (!globalForDb.hmsDb) {
    globalForDb.hmsDb = initDb().catch((err) => {
      // Let the next call try again instead of reusing the failure.
      globalForDb.hmsDb = undefined;
      throw err;
    });
  }
  return globalForDb.hmsDb;
}

// Closes the shared connection after queued transactions finish.
// Used by tests and shutdown; the next getDb() opens a new one.
export async function closeDb(): Promise<void> {
  const pending = globalForDb.hmsDb;
  if (!pending) return;
  await globalForDb.hmsLastTransaction;
  globalForDb.hmsDb = undefined;
  globalForDb.hmsLastTransaction = undefined;
  await (await pending).close();
}

async function initDb(): Promise<Database> {
  const db = await open({
    filename: config.dbFile,
    driver: sqlite3.Database,
  });

  try {
    for (const [name, value] of PRAGMAS) {
      await db.exec(`PRAGMA ${name} = ${value};`);
    }

    // Create every table or none of them.
    await db.exec("BEGIN IMMEDIATE;");
    try {
      await createTables(db);
      await db.exec("COMMIT;");
    } catch (err) {
      // SQLite may have already rolled back; keep the original error.
      await db.exec("ROLLBACK;").catch(() => {});
      throw err;
    }
  } catch (err) {
    await db.close();
    throw err;
  }

  return db;
}
