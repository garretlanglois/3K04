/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Every SQL statement the HMS runs. Opens the shared SQLite
 * connection, applies connection settings, creates all tables if they
 * don't already exist and runs queued transactions. Below that, one
 * function per query, grouped by area: the read-only connection, the
 * action log, users and sessions, cabinets, ADC messages, alarms, and
 * history and reports. The rest of lib calls these and holds no SQL.
 */

import { Database, open } from "sqlite";
import sqlite3 from "sqlite3";
import { config } from "../conf/config";
import type { HistoryFilters } from "./history/historyFilters";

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

// 21. Once an alarm is both acknowledged and cleared it leaves the active
// list; log that as ALARM_CLOSED, whichever happened second (HMS-FR-012).
async function createAlarmClosedTrigger(db: Database): Promise<void> {
  await db.exec(`
    CREATE TRIGGER IF NOT EXISTS alarms_closed
    AFTER UPDATE OF acknowledged_at, cleared_at ON alarms
    WHEN NEW.acknowledged_at IS NOT NULL AND NEW.cleared_at IS NOT NULL
      AND (OLD.acknowledged_at IS NULL OR OLD.cleared_at IS NULL)
    BEGIN
      INSERT INTO user_action_logs
        (user_id, cabinet_id, action, target_type, target_id, occurred_at,
         outcome, details_json)
      VALUES (NEW.acknowledged_by, NEW.cabinet_id, 'ALARM_CLOSED', 'ALARM',
              NEW.alarm_id, MAX(NEW.acknowledged_at, NEW.cleared_at),
              'SUCCESS', json_object('type', NEW.type));
    END;
  `);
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
      await createAlarmClosedTrigger(db);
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

// =====================================================================
// Read-only connection, used by history searches and inventory reports.
// It can never edit or delete records (HMS-NFR-017), and a slow read can
// be stopped without touching messages being stored on the main
// connection.
// =====================================================================

// The database timed out or failed during a read on the read-only
// connection. The read can be tried again.
export class HistoryUnavailableError extends Error {}

const globalForReads = globalThis as typeof globalThis & {
  hmsHistoryDb?: Promise<Database>;
};

// Returns the read-only connection, opening it on first use.
export function getHistoryDb(): Promise<Database> {
  if (!globalForReads.hmsHistoryDb) {
    globalForReads.hmsHistoryDb = openHistoryDb().catch((err) => {
      globalForReads.hmsHistoryDb = undefined;
      throw err;
    });
  }
  return globalForReads.hmsHistoryDb;
}

// Closes the read-only connection. Used by tests and after a failure.
export async function closeHistoryDb(): Promise<void> {
  const pending = globalForReads.hmsHistoryDb;
  globalForReads.hmsHistoryDb = undefined;
  if (pending) await (await pending).close().catch(() => {});
}

async function openHistoryDb(): Promise<Database> {
  // The main connection creates the tables, so it must open first.
  await getDb();
  const db = await open({
    filename: config.dbFile,
    driver: sqlite3.Database,
    mode: sqlite3.OPEN_READONLY,
  });
  await db.exec("PRAGMA query_only = ON;");
  return db;
}

// Runs a read on the read-only connection, stopping it if it takes longer
// than timeoutMs. Any failure becomes a HistoryUnavailableError so the
// page can offer a retry.
async function runWithTimeout<T>(
  read: (db: Database) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let db: Database;
  try {
    db = await getHistoryDb();
  } catch (err) {
    console.error("[history] could not open the database:", err);
    throw new HistoryUnavailableError("The history database is unavailable.");
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // Stops the running query; it then fails with SQLITE_INTERRUPT.
    db.getDatabaseInstance().interrupt();
  }, timeoutMs);

  try {
    return await read(db);
  } catch (err) {
    if (timedOut) {
      throw new HistoryUnavailableError(
        "The history search took too long and was stopped.",
      );
    }
    console.error("[history] search failed:", err);
    // Reopen on the next search in case the connection broke.
    await closeHistoryDb();
    throw new HistoryUnavailableError("The history database is unavailable.");
  } finally {
    clearTimeout(timer);
  }
}

// Runs a trivial query to check the database answers.
export async function pingDb(): Promise<void> {
  await (await getDb()).get("SELECT 1");
}

// =====================================================================
// User action log (HMS-FR-019)
// =====================================================================

export async function logAction(
  db: Database,
  entry: {
    userId?: string | null;
    attemptedUsername?: string;
    // The cabinet the action was about, if any.
    cabinetId?: string;
    action: string;
    targetType: string;
    targetId?: string;
    outcome: "SUCCESS" | "DENIED" | "FAILED";
    details?: object;
    now: number;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO user_action_logs
       (user_id, attempted_username, cabinet_id, action, target_type,
        target_id, occurred_at, outcome, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entry.userId ?? null,
    entry.attemptedUsername ?? null,
    entry.cabinetId ?? null,
    entry.action,
    entry.targetType,
    entry.targetId ?? null,
    entry.now,
    entry.outcome,
    JSON.stringify(entry.details ?? {}),
  );
}

// Logs a rejected ADC message as DATA_ERROR (HMS-FR-016). The cabinet is
// only linked if it exists; the message body is never stored.
export async function logDataError(
  cabinetId: string,
  messageId: string | null,
  receivedAt: number,
  details: object,
): Promise<void> {
  await (
    await getDb()
  ).run(
    `INSERT INTO user_action_logs
       (user_id, cabinet_id, action, target_type, target_id, occurred_at,
        outcome, details_json)
     VALUES (
       NULL,
       (SELECT cabinet_id FROM cabinets WHERE cabinet_id = ?),
       'DATA_ERROR', 'ADC_MESSAGE', ?, ?, 'FAILED', ?
     )`,
    cabinetId,
    messageId,
    receivedAt,
    JSON.stringify(details),
  );
}

// ADC messages rejected since the given time (HMS-FR-016): how many, and
// the latest few.
export async function selectRecentRejections(since: number): Promise<{
  count: number;
  latest: { occurred_at: number; details_json: string }[];
}> {
  const db = await getDb();
  const where = "WHERE action = 'DATA_ERROR' AND occurred_at >= ?";
  const { count } = (await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM user_action_logs ${where}`,
    since,
  ))!;
  const latest = await db.all<{ occurred_at: number; details_json: string }[]>(
    `SELECT occurred_at, details_json FROM user_action_logs ${where}
     ORDER BY log_id DESC LIMIT 3`,
    since,
  );
  return { count, latest };
}

// =====================================================================
// Users and sessions
// =====================================================================

export type UserRow = {
  user_id: string;
  username: string;
  password_hash: string;
  is_active: 0 | 1;
  role: string;
};

export async function findUserByUsername(
  username: string,
): Promise<UserRow | undefined> {
  return (await getDb()).get<UserRow>(
    `SELECT u.user_id, u.username, u.password_hash, u.is_active,
            r.name AS role
     FROM users u JOIN roles r ON r.role_id = u.role_id
     WHERE u.username = ? COLLATE NOCASE`,
    username,
  );
}

export async function listUsers(): Promise<
  Pick<UserRow, "user_id" | "username" | "role" | "is_active">[]
> {
  return (await getDb()).all(
    `SELECT u.user_id, u.username, r.name AS role, u.is_active
     FROM users u JOIN roles r ON r.role_id = u.role_id
     ORDER BY u.username`,
  );
}

// Adds a user; the role is created if it doesn't exist yet.
export async function insertUser(
  db: Database,
  user: {
    userId: string;
    username: string;
    passwordHash: string;
    badgeId: string | null;
    role: string;
    active?: boolean;
    now: number;
  },
): Promise<void> {
  await db.run("INSERT OR IGNORE INTO roles (name) VALUES (?)", user.role);
  await db.run(
    `INSERT INTO users
       (user_id, username, password_hash, badge_id, role_id, is_active,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, (SELECT role_id FROM roles WHERE name = ?), ?, ?, ?)`,
    user.userId,
    user.username,
    user.passwordHash,
    user.badgeId,
    user.role,
    user.active === false ? 0 : 1,
    user.now,
    user.now,
  );
}

// Import simulator references by their wire IDs. Keep HMS edits on subsequent runs.
export async function importSimulatorReferences(
  medications: {
    medication_id: string;
    medication_name: string;
    max_dispense: number;
  }[],
  staff: {
    userId: string;
    role: string;
    active: boolean;
    passwordHash: string;
  }[],
  now: number,
): Promise<void> {
  await withTransaction(async (db) => {
    for (const med of medications) {
      await db.run(
        `INSERT INTO medications (medication_id, name, max_dispense) VALUES (?, ?, ?)
         ON CONFLICT(medication_id) DO NOTHING`,
        med.medication_id,
        med.medication_name,
        med.max_dispense,
      );
    }
    for (const person of staff) {
      const { userId } = person;
      if (await db.get("SELECT 1 FROM users WHERE user_id = ?", userId))
        continue;
      const username = `adc.${userId.toLowerCase()}`;
      const conflict = await db.get(
        "SELECT user_id FROM users WHERE badge_id = ? OR username = ? COLLATE NOCASE",
        userId,
        username,
      );
      if (conflict) {
        throw new Error(
          `Cannot import simulator staff ${userId}: badge or username belongs to HMS user ${conflict.user_id}.`,
        );
      }
      await insertUser(db, { ...person, badgeId: userId, username, now });
      await logAction(db, {
        action: "USER_CREATED",
        targetType: "USER",
        targetId: userId,
        outcome: "SUCCESS",
        details: { source: "ADC_SIMULATOR", role: person.role },
        now,
      });
    }
  });
}

// Changes a user's role and active flag, and the password hash if one is
// given. The role is created if it doesn't exist yet.
export async function updateUser(
  db: Database,
  userId: string,
  changes: {
    role: string;
    active: boolean;
    passwordHash: string | null;
    now: number;
  },
): Promise<void> {
  await db.run("INSERT OR IGNORE INTO roles (name) VALUES (?)", changes.role);
  await db.run(
    `UPDATE users SET
       role_id = (SELECT role_id FROM roles WHERE name = ?),
       is_active = ?,
       password_hash = COALESCE(?, password_hash),
       updated_at = ?
     WHERE user_id = ?`,
    changes.role,
    changes.active ? 1 : 0,
    changes.passwordHash,
    changes.now,
    userId,
  );
}

export async function setPasswordHash(
  userId: string,
  passwordHash: string,
  now: number,
): Promise<void> {
  await (
    await getDb()
  ).run(
    "UPDATE users SET password_hash = ?, updated_at = ? WHERE user_id = ?",
    passwordHash,
    now,
    userId,
  );
}

export type SessionRow = {
  token_hash: string;
  user_id: string;
  username: string;
  role: string;
  is_active: 0 | 1;
  created_at: number;
  last_active_at: number;
};

// An open (not ended) session and its user.
export async function findOpenSession(
  tokenHash: string,
): Promise<SessionRow | undefined> {
  return (await getDb()).get<SessionRow>(
    `SELECT s.token_hash, s.user_id, s.created_at, s.last_active_at,
            u.username, u.is_active, r.name AS role
     FROM sessions s
     JOIN users u ON u.user_id = s.user_id
     JOIN roles r ON r.role_id = u.role_id
     WHERE s.token_hash = ? AND s.ended_at IS NULL`,
    tokenHash,
  );
}

export async function insertSession(
  db: Database,
  tokenHash: string,
  userId: string,
  now: number,
): Promise<void> {
  await db.run(
    `INSERT INTO sessions (token_hash, user_id, created_at, last_active_at)
     VALUES (?, ?, ?, ?)`,
    tokenHash,
    userId,
    now,
    now,
  );
}

// Moves the session's last input time forward (never back).
export async function touchSession(
  db: Database,
  tokenHash: string,
  lastActiveAt: number,
): Promise<void> {
  await db.run(
    `UPDATE sessions SET last_active_at = ?
     WHERE token_hash = ? AND ended_at IS NULL AND last_active_at < ?`,
    lastActiveAt,
    tokenHash,
    lastActiveAt,
  );
}

// Ends one session. Returns false if it had already ended.
export async function endSession(
  db: Database,
  tokenHash: string,
  endedAt: number,
): Promise<boolean> {
  const { changes } = await db.run(
    "UPDATE sessions SET ended_at = ? WHERE token_hash = ? AND ended_at IS NULL",
    endedAt,
    tokenHash,
  );
  return Boolean(changes);
}

// Ends every open session of a user.
export async function endUserSessions(
  db: Database,
  userId: string,
  endedAt: number,
): Promise<void> {
  await db.run(
    "UPDATE sessions SET ended_at = ? WHERE user_id = ? AND ended_at IS NULL",
    endedAt,
    userId,
  );
}

// =====================================================================
// Cabinets: the dashboard overview and the ADC registry (HMS-FR-017)
// =====================================================================

type ConnectionStateValue = "ONLINE" | "OFFLINE" | "DATA_ERROR";

export type CabinetOverviewRow = {
  cabinet_id: string;
  ward_id: string;
  ward_name: string;
  connection_state: ConnectionStateValue | null;
  mode: string | null;
  last_valid_message_at: number | null;
  active_alarms: number;
  config_current: 0 | 1 | null;
};

// Every active (not retired) ADC with its status, active alarm count and
// whether it has acknowledged the latest configurations.
export async function selectCabinetOverview(): Promise<CabinetOverviewRow[]> {
  return (await getDb()).all<CabinetOverviewRow[]>(`
    SELECT
      c.cabinet_id,
      c.ward_id,
      w.name AS ward_name,
      s.connection_state,
      s.mode,
      s.last_valid_message_at,
      (SELECT COUNT(*) FROM alarms a
       WHERE a.cabinet_id = c.cabinet_id
         AND (a.cleared_at IS NULL OR a.acknowledged_at IS NULL)
         AND a.superseded_by_alarm_id IS NULL) AS active_alarms,
      CASE
        WHEN NOT EXISTS (SELECT 1 FROM configuration_versions) THEN NULL
        WHEN EXISTS (
          SELECT 1
          FROM (SELECT config_type, MAX(config_id) AS latest
                FROM configuration_versions GROUP BY config_type) v
          LEFT JOIN cabinet_config_state cs
            ON cs.cabinet_id = c.cabinet_id AND cs.config_type = v.config_type
          WHERE cs.acknowledged_config_id IS NOT v.latest
        ) THEN 0
        ELSE 1
      END AS config_current
    FROM cabinets c
    JOIN wards w ON w.ward_id = c.ward_id
    LEFT JOIN cabinet_status s ON s.cabinet_id = c.cabinet_id
    WHERE c.is_active = 1
    ORDER BY c.cabinet_id`);
}

export type RegistryRow = {
  cabinet_id: string;
  ward_id: string;
  ward_name: string;
  is_active: 0 | 1;
  registered_at: number;
  retired_at: number | null;
};

export type WardRow = { ward_id: string; name: string };

// Every cabinet (active first) and every ward.
export async function selectRegistry(): Promise<{
  cabinets: RegistryRow[];
  wards: WardRow[];
}> {
  const db = await getDb();
  return {
    cabinets: await db.all<RegistryRow[]>(
      `SELECT c.cabinet_id, c.ward_id, w.name AS ward_name, c.is_active,
              c.registered_at, c.retired_at
       FROM cabinets c JOIN wards w ON w.ward_id = c.ward_id
       ORDER BY c.is_active DESC, c.cabinet_id`,
    ),
    wards: await db.all<WardRow[]>(
      "SELECT ward_id, name FROM wards ORDER BY name",
    ),
  };
}

// A cabinet's ward and whether it's active. ignoreCase matches IDs that
// differ only in case, so new IDs can't clash with existing ones.
export async function findCabinet(
  cabinetId: string,
  ignoreCase = false,
): Promise<{ ward_id: string; is_active: 0 | 1 } | undefined> {
  return (await getDb()).get(
    `SELECT ward_id, is_active FROM cabinets
     WHERE cabinet_id = ? ${ignoreCase ? "COLLATE NOCASE" : ""}`,
    cabinetId,
  );
}

export async function insertCabinet(
  db: Database,
  cabinetId: string,
  wardId: string,
  credentialRef: string,
  now: number,
): Promise<void> {
  await db.run(
    `INSERT INTO cabinets
       (cabinet_id, ward_id, is_active, registered_at, credential_ref)
     VALUES (?, ?, 1, ?, ?)`,
    cabinetId,
    wardId,
    now,
    credentialRef,
  );
}

export async function setCabinetWard(
  db: Database,
  cabinetId: string,
  wardId: string,
): Promise<void> {
  await db.run(
    "UPDATE cabinets SET ward_id = ? WHERE cabinet_id = ?",
    wardId,
    cabinetId,
  );
}

export async function setCabinetRetired(
  db: Database,
  cabinetId: string,
  now: number,
): Promise<void> {
  await db.run(
    "UPDATE cabinets SET is_active = 0, retired_at = ? WHERE cabinet_id = ?",
    now,
    cabinetId,
  );
}

export async function findWard(wardId: string): Promise<WardRow | undefined> {
  return (await getDb()).get<WardRow>(
    "SELECT ward_id, name FROM wards WHERE ward_id = ?",
    wardId,
  );
}

export async function findWardByName(
  name: string,
): Promise<WardRow | undefined> {
  return (await getDb()).get<WardRow>(
    "SELECT ward_id, name FROM wards WHERE name = ? COLLATE NOCASE",
    name,
  );
}

export async function insertWard(
  db: Database,
  wardId: string,
  name: string,
): Promise<void> {
  await db.run("INSERT INTO wards (ward_id, name) VALUES (?, ?)", wardId, name);
}

// =====================================================================
// ADC messages (HMS-FR-003): every write made when a message is stored.
// Each takes the transaction's connection, so a message is stored whole
// or not at all.
// =====================================================================

export type CabinetRef = {
  cabinet_id: string;
  ward_id: string;
  // The key its messages must carry (INT-NFR-001).
  credential_ref: string;
};

export async function findActiveCabinet(
  db: Database,
  cabinetId: string,
): Promise<CabinetRef | undefined> {
  return db.get<CabinetRef>(
    `SELECT cabinet_id, ward_id, credential_ref FROM cabinets
     WHERE cabinet_id = ? AND is_active = 1`,
    cabinetId,
  );
}

// The cabinet that sent a stored message, or undefined if it's new.
export async function findMessageSender(
  db: Database,
  messageId: string,
): Promise<string | undefined> {
  const row = await db.get<{ cabinet_id: string }>(
    "SELECT cabinet_id FROM received_messages WHERE message_id = ?",
    messageId,
  );
  return row?.cabinet_id;
}

export async function syncBatchExists(
  db: Database,
  cabinetId: string,
  batchId: string,
): Promise<boolean> {
  return Boolean(
    await db.get(
      "SELECT 1 FROM sync_batches WHERE cabinet_id = ? AND batch_id = ?",
      cabinetId,
      batchId,
    ),
  );
}

export async function insertReceivedMessage(
  db: Database,
  cabinetId: string,
  message: {
    message_id: string;
    message_type: string;
    protocol_version: number;
    occurred_at: number;
  },
  receivedAt: number,
  payload: object,
): Promise<void> {
  await db.run(
    `INSERT INTO received_messages
       (message_id, cabinet_id, message_type, protocol_version,
        occurred_at, received_at, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    message.message_id,
    cabinetId,
    message.message_type,
    message.protocol_version,
    message.occurred_at,
    receivedAt,
    JSON.stringify(payload),
  );
}

// Records a committed SYNC_BATCH and marks the cabinet's sync current.
export async function insertSyncBatch(
  db: Database,
  cabinetId: string,
  batch: { batchId: string; messageId: string; messageCount: number },
  committedAt: number,
): Promise<void> {
  await db.run(
    `INSERT INTO sync_batches
       (cabinet_id, batch_id, batch_message_id, message_count, committed_at)
     VALUES (?, ?, ?, ?, ?)`,
    cabinetId,
    batch.batchId,
    batch.messageId,
    batch.messageCount,
    committedAt,
  );
  await db.run(
    "UPDATE cabinet_status SET sync_state = 'CURRENT' WHERE cabinet_id = ?",
    cabinetId,
  );
}

// Records a valid message from the cabinet, which means it is Online.
// Returns the time of its last message before this one if it was Offline
// (a reconnection), or null.
export async function markCabinetOnline(
  db: Database,
  cabinetId: string,
  receivedAt: number,
): Promise<number | null> {
  const before = await db.get<{
    connection_state: string;
    last_valid_message_at: number | null;
  }>(
    "SELECT connection_state, last_valid_message_at FROM cabinet_status WHERE cabinet_id = ?",
    cabinetId,
  );
  await db.run(
    `INSERT INTO cabinet_status
       (cabinet_id, connection_state, last_valid_message_at, offline_since)
     VALUES (?, 'ONLINE', ?, NULL)
     ON CONFLICT (cabinet_id) DO UPDATE SET
       connection_state = 'ONLINE',
       last_valid_message_at = excluded.last_valid_message_at,
       offline_since = NULL`,
    cabinetId,
    receivedAt,
  );
  return before?.connection_state === "OFFLINE"
    ? (before.last_valid_message_at ?? receivedAt)
    : null;
}

// Saves the cabinet's reported mode. A buffered status older than the
// current one doesn't replace it.
export async function setCabinetMode(
  db: Database,
  cabinetId: string,
  mode: string,
  statusAt: number,
): Promise<void> {
  await db.run(
    `INSERT INTO cabinet_status (cabinet_id, mode, last_status_at)
     VALUES (?, ?, ?)
     ON CONFLICT (cabinet_id) DO UPDATE SET
       mode = excluded.mode,
       last_status_at = excluded.last_status_at
     WHERE cabinet_status.last_status_at IS NULL
        OR excluded.last_status_at >= cabinet_status.last_status_at`,
    cabinetId,
    mode,
    statusAt,
  );
}

export async function insertEventRecord(
  db: Database,
  event: {
    messageId: string;
    recordIndex: number;
    cabinetId: string;
    wardId: string;
    userId: string | null;
    medicationId: string | null;
    orderId: string | null;
    eventType: string;
    quantity: number | null;
    occurredAt: number;
    receivedAt: number;
    details: object;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO event_records
       (message_id, record_index, cabinet_id, ward_id_at_event, user_id,
        medication_id, order_id, event_type, quantity, occurred_at,
        received_at, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    event.messageId,
    event.recordIndex,
    event.cabinetId,
    event.wardId,
    event.userId,
    event.medicationId,
    event.orderId,
    event.eventType,
    event.quantity,
    event.occurredAt,
    event.receivedAt,
    JSON.stringify(event.details),
  );
}

// Saves a drawer count. A buffered count older than the current one
// doesn't replace it.
export async function upsertInventory(
  db: Database,
  count: {
    cabinetId: string;
    drawerId: string;
    medicationId: string;
    quantity: number;
    observedAt: number;
    receivedAt: number;
    messageId: string;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO inventory
       (cabinet_id, drawer_id, medication_id, quantity, observed_at,
        received_at, source_message_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (cabinet_id, drawer_id, medication_id) DO UPDATE SET
       quantity = excluded.quantity,
       observed_at = excluded.observed_at,
       received_at = excluded.received_at,
       source_message_id = excluded.source_message_id
     WHERE excluded.observed_at >= inventory.observed_at`,
    count.cabinetId,
    count.drawerId,
    count.medicationId,
    count.quantity,
    count.observedAt,
    count.receivedAt,
    count.messageId,
  );
}

// The cabinet an alarm belongs to: undefined for a new alarm, null for a
// ward-wide one.
export async function findAlarmCabinet(
  db: Database,
  alarmId: string,
): Promise<string | null | undefined> {
  const row = await db.get<{ cabinet_id: string | null }>(
    "SELECT cabinet_id FROM alarms WHERE alarm_id = ?",
    alarmId,
  );
  return row?.cabinet_id;
}

// Adds an alarm. A repeat of a known alarm can only report it has cleared.
export async function upsertAlarm(
  db: Database,
  alarm: {
    alarmId: string;
    cabinetId: string;
    wardId: string;
    medicationId: string | null;
    orderId: string | null;
    type: string;
    severity: string;
    raisedAt: number;
    receivedAt: number;
    clearedAt: number | null;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO alarms
       (alarm_id, cabinet_id, ward_id, medication_id, order_id, type,
        severity, raised_at, received_at, cleared_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (alarm_id) DO UPDATE SET
       cleared_at = COALESCE(alarms.cleared_at, excluded.cleared_at)`,
    alarm.alarmId,
    alarm.cabinetId,
    alarm.wardId,
    alarm.medicationId,
    alarm.orderId,
    alarm.type,
    alarm.severity,
    alarm.raisedAt,
    alarm.receivedAt,
    alarm.clearedAt,
  );
}

// The IDs in the list that aren't in the table, such as unknown user or
// medication IDs in an ADC message.
export async function findUnknownIds(
  db: Database,
  table: "users" | "medications" | "dose_orders",
  column: "user_id" | "medication_id" | "order_id",
  ids: string[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(", ");
  const rows = await db.all<Record<string, string>[]>(
    `SELECT ${column} FROM ${table} WHERE ${column} IN (${placeholders})`,
    ...ids,
  );
  const known = new Set(rows.map((row) => row[column]));
  return ids.filter((id) => !known.has(id));
}

// =====================================================================
// Connection monitor (HMS-FR-006, HMS-FR-007, HMS-FR-018)
// =====================================================================

export type MonitoredCabinet = {
  cabinet_id: string;
  ward_id: string;
  connection_state: ConnectionStateValue | null;
  last_valid_message_at: number | null;
};

// Every active cabinet and its connection state.
export async function selectMonitoredCabinets(): Promise<MonitoredCabinet[]> {
  return (await getDb()).all<MonitoredCabinet[]>(
    `SELECT c.cabinet_id, c.ward_id, s.connection_state,
            s.last_valid_message_at
     FROM cabinets c LEFT JOIN cabinet_status s ON s.cabinet_id = c.cabinet_id
     WHERE c.is_active = 1`,
  );
}

export async function markCabinetOffline(
  db: Database,
  cabinetId: string,
  at: number,
): Promise<void> {
  await db.run(
    `UPDATE cabinet_status SET connection_state = 'OFFLINE', offline_since = ?
     WHERE cabinet_id = ?`,
    at,
    cabinetId,
  );
}

// Adds an alarm the HMS raises itself, such as ADC_OFFLINE.
export async function insertHmsAlarm(
  db: Database,
  alarm: {
    alarmId: string;
    cabinetId: string | null;
    wardId: string;
    type: string;
    severity: "INFO" | "WARNING" | "CRITICAL";
    medicationId?: string;
    orderId?: string;
    raisedAt: number;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO alarms
       (alarm_id, cabinet_id, ward_id, medication_id, order_id, type,
        severity, raised_at, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    alarm.alarmId,
    alarm.cabinetId,
    alarm.wardId,
    alarm.medicationId ?? null,
    alarm.orderId ?? null,
    alarm.type,
    alarm.severity,
    alarm.raisedAt,
    alarm.raisedAt,
  );
}

export async function hasActiveOutage(
  db: Database,
  wardId: string,
): Promise<boolean> {
  return Boolean(
    await db.get(
      `SELECT 1 FROM alarms WHERE type = 'NETWORK_OUTAGE' AND ward_id = ?
         AND cleared_at IS NULL`,
      wardId,
    ),
  );
}

// Hides the ward's ADC_OFFLINE alarms behind one NETWORK_OUTAGE alarm.
export async function supersedeOfflineAlarms(
  db: Database,
  wardId: string,
  outageAlarmId: string,
): Promise<void> {
  await db.run(
    `UPDATE alarms SET superseded_by_alarm_id = ?
     WHERE type = 'ADC_OFFLINE' AND ward_id = ? AND cleared_at IS NULL
       AND superseded_by_alarm_id IS NULL`,
    outageAlarmId,
    wardId,
  );
}

// Clears a reconnected cabinet's ADC_OFFLINE alarm and its ward's
// NETWORK_OUTAGE. The ADC_OFFLINE alarms of cabinets still Offline on the
// ward show again.
export async function clearConnectionAlarms(
  db: Database,
  cabinetId: string,
  wardId: string,
  at: number,
): Promise<void> {
  await db.run(
    `UPDATE alarms SET cleared_at = ?
     WHERE cleared_at IS NULL
       AND ((type = 'ADC_OFFLINE' AND cabinet_id = ?)
         OR (type = 'NETWORK_OUTAGE' AND ward_id = ?))`,
    at,
    cabinetId,
    wardId,
  );
  await db.run(
    `UPDATE alarms SET superseded_by_alarm_id = NULL
     WHERE type = 'ADC_OFFLINE' AND ward_id = ? AND cleared_at IS NULL`,
    wardId,
  );
}

// =====================================================================
// ADC configuration (HMS-FR-014, HMS-FR-015) and the outbox of messages
// that wait for an ADC's ACK (HMS-NFR-012)
// =====================================================================

export const CONFIG_TYPES = ["AUTHORIZED_USERS", "MEDICATIONS"] as const;
export type ConfigType = (typeof CONFIG_TYPES)[number];

// What each configuration holds now: active staff with their badge and
// role (never passwords), and every medication's limits.
export async function selectConfigPayloads(): Promise<
  Record<ConfigType, object[]>
> {
  const db = await getDb();
  return {
    AUTHORIZED_USERS: await db.all(
      `SELECT u.user_id, u.badge_id, r.name AS role
       FROM users u JOIN roles r ON r.role_id = u.role_id
       WHERE u.is_active = 1 ORDER BY u.user_id`,
    ),
    MEDICATIONS: await db.all(
      `SELECT medication_id, name, par_min, max_dispense
       FROM medications ORDER BY medication_id`,
    ),
  };
}

export type ConfigVersionRow = {
  config_id: number;
  config_type: ConfigType;
  version: number;
  payload_json: string;
};

// The latest version of each configuration type.
export async function selectLatestConfigs(): Promise<ConfigVersionRow[]> {
  return (await getDb()).all<ConfigVersionRow[]>(
    `SELECT config_id, config_type, version, payload_json
     FROM configuration_versions v
     WHERE version = (SELECT MAX(version) FROM configuration_versions
                      WHERE config_type = v.config_type)`,
  );
}

export async function insertConfigVersion(
  db: Database,
  version: Omit<ConfigVersionRow, "config_id">,
  createdBy: string,
  now: number,
): Promise<void> {
  await db.run(
    `INSERT INTO configuration_versions
       (config_type, version, payload_json, created_by, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    version.config_type,
    version.version,
    version.payload_json,
    createdBy,
    now,
  );
}

// Queues a CONFIG_UPDATE for each active ADC that hasn't acknowledged the
// latest version of a configuration and hasn't got one queued, replacing
// any older unacknowledged one.
export async function queueConfigUpdates(now: number): Promise<void> {
  await withTransaction(async (db) => {
    const missing = await db.all<(ConfigVersionRow & { cabinet_id: string })[]>(
      `SELECT c.cabinet_id, v.config_id, v.config_type, v.version,
              v.payload_json
       FROM cabinets c
       CROSS JOIN configuration_versions v
       LEFT JOIN cabinet_config_state cs
         ON cs.cabinet_id = c.cabinet_id AND cs.config_type = v.config_type
       WHERE c.is_active = 1
         AND v.version = (SELECT MAX(version) FROM configuration_versions
                          WHERE config_type = v.config_type)
         AND cs.acknowledged_config_id IS NOT v.config_id
         AND NOT EXISTS (SELECT 1 FROM outbound_messages o
                         WHERE o.cabinet_id = c.cabinet_id
                           AND o.config_id = v.config_id
                           AND o.status IN ('PENDING', 'SENT'))`,
    );
    for (const m of missing) {
      await db.run(
        `UPDATE outbound_messages
         SET status = 'FAILED', last_error = 'Replaced by a newer version'
         WHERE cabinet_id = ? AND status IN ('PENDING', 'SENT')
           AND config_id IN (SELECT config_id FROM configuration_versions
                             WHERE config_type = ?)`,
        m.cabinet_id,
        m.config_type,
      );
      await db.run(
        `INSERT INTO outbound_messages
           (message_id, cabinet_id, message_type, config_id, payload_json,
            created_at)
         VALUES ('CFG-' || lower(hex(randomblob(16))), ?, 'CONFIG_UPDATE', ?,
                 ?, ?)`,
        m.cabinet_id,
        m.config_id,
        JSON.stringify({
          config_type: m.config_type,
          version: m.version,
          items: JSON.parse(m.payload_json),
        }),
        now,
      );
      await db.run(
        `INSERT INTO cabinet_config_state
           (cabinet_id, config_type, desired_config_id)
         VALUES (?, ?, ?)
         ON CONFLICT (cabinet_id, config_type) DO UPDATE SET
           desired_config_id = excluded.desired_config_id`,
        m.cabinet_id,
        m.config_type,
        m.config_id,
      );
    }
  });
}

// Records the version an ADC says it holds (null if it isn't one the HMS
// knows), so a newer one is queued if needed.
export async function setCabinetConfigVersion(
  cabinetId: string,
  type: ConfigType,
  version: number,
  now: number,
): Promise<void> {
  await withTransaction((db) =>
    db.run(
      `INSERT INTO cabinet_config_state
         (cabinet_id, config_type, desired_config_id, acknowledged_config_id,
          acknowledged_at)
       SELECT $cabinet, $type, latest.config_id, held.config_id,
              CASE WHEN held.config_id IS NULL THEN NULL ELSE $now END
       FROM (SELECT config_id FROM configuration_versions
             WHERE config_type = $type ORDER BY version DESC LIMIT 1) latest
       LEFT JOIN configuration_versions held
         ON held.config_type = $type AND held.version = $version
       WHERE true
       ON CONFLICT (cabinet_id, config_type) DO UPDATE SET
         acknowledged_config_id = excluded.acknowledged_config_id,
         acknowledged_at = excluded.acknowledged_at`,
      { $cabinet: cabinetId, $type: type, $version: version, $now: now },
    ),
  );
}

export type OutboundRow = {
  message_id: string;
  cabinet_id: string;
  message_type: string;
  payload_json: string;
};

// Unacknowledged messages to send: ones never sent or last sent before
// sentBefore, or every one for the given cabinet.
export async function selectDueOutbound(
  sentBefore: number,
  cabinetId?: string,
): Promise<OutboundRow[]> {
  return (await getDb()).all<OutboundRow[]>(
    `SELECT message_id, cabinet_id, message_type, payload_json
     FROM outbound_messages
     WHERE status IN ('PENDING', 'SENT')
       AND (cabinet_id = $cabinet
         OR ($cabinet IS NULL
           AND (last_sent_at IS NULL OR last_sent_at <= $before)))
     ORDER BY created_at`,
    { $before: sentBefore, $cabinet: cabinetId ?? null },
  );
}

export async function markOutboundSent(
  messageId: string,
  now: number,
): Promise<void> {
  await (
    await getDb()
  ).run(
    `UPDATE outbound_messages
     SET status = 'SENT', last_sent_at = ?, attempt_count = attempt_count + 1
     WHERE message_id = ? AND status IN ('PENDING', 'SENT')`,
    now,
    messageId,
  );
}

// A rejected configuration stays eligible for retry or replacement by a new version.
export async function markOutboundRejected(
  cabinetId: string,
  messageId: string,
  errorCode: string,
): Promise<void> {
  await (
    await getDb()
  ).run(
    `UPDATE outbound_messages SET last_error = ?
     WHERE message_id = ? AND cabinet_id = ? AND status = 'SENT'`,
    errorCode,
    messageId,
    cabinetId,
  );
}

// Records an ADC's ACK of one of the HMS's messages. For a CONFIG_UPDATE,
// the ADC now holds that version (HMS-FR-014).
export async function acknowledgeOutbound(
  cabinetId: string,
  messageId: string,
  now: number,
): Promise<void> {
  await withTransaction(async (db) => {
    const { changes } = await db.run(
      `UPDATE outbound_messages SET status = 'ACKNOWLEDGED', acknowledged_at = ?, last_error = NULL
       WHERE message_id = ? AND cabinet_id = ? AND status = 'SENT'`,
      now,
      messageId,
      cabinetId,
    );
    if (!changes) return;
    await db.run(
      `UPDATE cabinet_config_state
       SET acknowledged_config_id = o.config_id, acknowledged_at = ?
       FROM outbound_messages o
       WHERE o.message_id = ? AND cabinet_config_state.cabinet_id = o.cabinet_id
         AND cabinet_config_state.config_type =
           (SELECT config_type FROM configuration_versions
            WHERE config_id = o.config_id)`,
      now,
      messageId,
    );
  });
}

// =====================================================================
// Low stock (HMS-FR-010)
// =====================================================================

// Raises LOW_STOCK for each medication the cabinet holds at or below its
// PAR_MIN (summed over drawers) that hasn't got one, and clears the alarm
// for each that is back above it.
export async function syncLowStockAlarms(
  db: Database,
  cabinetId: string,
  at: number,
): Promise<void> {
  const stock = `
    SELECT i.cabinet_id, c.ward_id, i.medication_id,
           SUM(i.quantity) <= m.par_min AS low
    FROM inventory i
    JOIN medications m ON m.medication_id = i.medication_id
    JOIN cabinets c ON c.cabinet_id = i.cabinet_id
    WHERE i.cabinet_id = $cabinet
    GROUP BY i.medication_id`;
  const activeAlarm = `
    SELECT 1 FROM alarms a WHERE a.type = 'LOW_STOCK' AND a.cleared_at IS NULL
      AND a.cabinet_id = s.cabinet_id AND a.medication_id = s.medication_id`;
  await db.run(
    `INSERT INTO alarms
       (alarm_id, cabinet_id, ward_id, medication_id, type, severity,
        raised_at, received_at)
     SELECT 'HMS-' || lower(hex(randomblob(16))), s.cabinet_id, s.ward_id,
            s.medication_id, 'LOW_STOCK', 'WARNING', $at, $at
     FROM (${stock}) s WHERE s.low AND NOT EXISTS (${activeAlarm})`,
    { $cabinet: cabinetId, $at: at },
  );
  await db.run(
    `UPDATE alarms SET cleared_at = $at
     WHERE type = 'LOW_STOCK' AND cleared_at IS NULL AND cabinet_id = $cabinet
       AND medication_id IN (SELECT medication_id FROM (${stock}) WHERE NOT low)`,
    { $cabinet: cabinetId, $at: at },
  );
}

export type RestockRow = {
  cabinet_id: string;
  ward_name: string;
  medication: string;
  quantity: number;
  par_min: number;
  connection_state: ConnectionStateValue | null;
  last_valid_message_at: number | null;
};

// Each medication with an uncleared LOW_STOCK alarm, with its count.
export async function selectRestockList(): Promise<RestockRow[]> {
  return (await getDb()).all<RestockRow[]>(
    `SELECT a.cabinet_id, w.name AS ward_name, m.name AS medication,
            (SELECT COALESCE(SUM(i.quantity), 0) FROM inventory i
             WHERE i.cabinet_id = a.cabinet_id
               AND i.medication_id = a.medication_id) AS quantity,
            m.par_min, s.connection_state, s.last_valid_message_at
     FROM alarms a
     JOIN wards w ON w.ward_id = a.ward_id
     JOIN medications m ON m.medication_id = a.medication_id
     JOIN cabinets c ON c.cabinet_id = a.cabinet_id AND c.is_active = 1
     LEFT JOIN cabinet_status s ON s.cabinet_id = a.cabinet_id
     WHERE a.type = 'LOW_STOCK' AND a.cleared_at IS NULL
     ORDER BY a.cabinet_id, m.name`,
  );
}

// =====================================================================
// Dose orders (HMS-FR-020) and missed doses (HMS-FR-009). Orders hold no
// patient information (HMS-NFR-009).
// =====================================================================

export type DoseOrderRow = {
  order_id: string;
  medication_id: string;
  medication: string;
  quantity: number;
  scheduled_at: number;
  ward_id: string;
  cabinet_id: string;
  status: string;
};

// The latest 200 orders, newest scheduled time first.
export async function selectDoseOrders(): Promise<DoseOrderRow[]> {
  return (await getDb()).all<DoseOrderRow[]>(
    `SELECT o.order_id, o.medication_id, m.name AS medication, o.quantity,
            o.scheduled_at, o.ward_id, o.cabinet_id, o.status
     FROM dose_orders o JOIN medications m ON m.medication_id = o.medication_id
     ORDER BY o.scheduled_at DESC LIMIT 200`,
  );
}

// The active cabinets and the medications an order can be for.
export async function selectDoseOrderOptions(): Promise<{
  cabinets: string[];
  medications: { medication_id: string; name: string }[];
}> {
  const db = await getDb();
  const cabinets = await db.all<{ cabinet_id: string }[]>(
    "SELECT cabinet_id FROM cabinets WHERE is_active = 1 ORDER BY cabinet_id",
  );
  return {
    cabinets: cabinets.map((c) => c.cabinet_id),
    medications: await db.all(
      "SELECT medication_id, name FROM medications ORDER BY name",
    ),
  };
}

// Adds an order on the cabinet's ward. Returns false if the cabinet isn't
// an active one.
export async function insertDoseOrder(
  db: Database,
  order: {
    orderId: string;
    medicationId: string;
    quantity: number;
    scheduledAt: number;
    cabinetId: string;
    createdBy: string;
    now: number;
  },
): Promise<boolean> {
  const { changes } = await db.run(
    `INSERT INTO dose_orders
       (order_id, medication_id, quantity, scheduled_at, ward_id, cabinet_id,
        created_by, created_at, updated_at)
     SELECT ?, ?, ?, ?, ward_id, cabinet_id, ?, ?, ?
     FROM cabinets WHERE cabinet_id = ? AND is_active = 1`,
    order.orderId,
    order.medicationId,
    order.quantity,
    order.scheduledAt,
    order.createdBy,
    order.now,
    order.now,
    order.cabinetId,
  );
  return Boolean(changes);
}

// Moves a scheduled order to a new time, or cancels it (scheduledAt null).
// Returns false if there's no such order still waiting to be dispensed.
export async function changeDoseOrderRow(
  db: Database,
  orderId: string,
  scheduledAt: number | null,
  now: number,
): Promise<boolean> {
  const { changes } = await db.run(
    `UPDATE dose_orders SET
       scheduled_at = COALESCE(?, scheduled_at),
       status = CASE WHEN ? IS NULL THEN 'CANCELLED' ELSE 'SCHEDULED' END,
       cancelled_at = CASE WHEN ? IS NULL THEN ? END,
       updated_at = ?
     WHERE order_id = ? AND status IN ('SCHEDULED', 'AWAITING_SYNC')`,
    scheduledAt,
    scheduledAt,
    scheduledAt,
    now,
    now,
    orderId,
  );
  return Boolean(changes);
}

export type DueDoseOrder = {
  order_id: string;
  status: string;
  cabinet_id: string;
  ward_id: string;
  medication_id: string;
  connection_state: ConnectionStateValue | null;
  last_valid_message_at: number | null;
  // 1 if the ADC reported a matching dispense.
  dispensed: 0 | 1;
};

// Orders whose time plus the window has passed and aren't settled yet. A
// dispense matches if it names the order, or is for the same medication at
// the same ADC within the window either side of the scheduled time. For an
// order already marked missed, only dispenses that arrived since count
// (such as ones an Offline ADC buffered).
export async function selectDueDoseOrders(
  now: number,
  windowSeconds: number,
): Promise<DueDoseOrder[]> {
  return (await getDb()).all<DueDoseOrder[]>(
    `SELECT o.order_id, o.status, o.cabinet_id, o.ward_id, o.medication_id,
            s.connection_state, s.last_valid_message_at,
            EXISTS (
              SELECT 1 FROM event_records e
              WHERE e.cabinet_id = o.cabinet_id
                AND e.event_type IN ('DISPENSE', 'DISPENSE_COMPLETED')
                AND (e.order_id = o.order_id
                  OR (e.order_id IS NULL AND e.medication_id = o.medication_id
                    AND e.occurred_at BETWEEN o.scheduled_at - $window
                                          AND o.scheduled_at + $window))
                AND (o.status <> 'MISSED' OR e.received_at >= o.updated_at)
            ) AS dispensed
     FROM dose_orders o
     LEFT JOIN cabinet_status s ON s.cabinet_id = o.cabinet_id
     WHERE o.status IN ('SCHEDULED', 'AWAITING_SYNC', 'MISSED')
       AND o.scheduled_at + $window <= $now`,
    { $now: now, $window: windowSeconds },
  );
}

export async function setDoseOrderStatus(
  db: Database,
  orderId: string,
  status: "AWAITING_SYNC" | "DISPENSED" | "MISSED",
  now: number,
): Promise<void> {
  await db.run(
    "UPDATE dose_orders SET status = ?, updated_at = ? WHERE order_id = ?",
    status,
    now,
    orderId,
  );
}

// Clears the MISSED_DOSE alarm of an order found dispensed after all.
export async function clearMissedDoseAlarm(
  db: Database,
  orderId: string,
  at: number,
): Promise<void> {
  await db.run(
    `UPDATE alarms SET cleared_at = ?
     WHERE type = 'MISSED_DOSE' AND order_id = ? AND cleared_at IS NULL`,
    at,
    orderId,
  );
}

// =====================================================================
// Alarms (HMS-FR-004)
// =====================================================================

export type ActiveAlarmRow = {
  alarm_id: string;
  type: string;
  severity: "CRITICAL" | "WARNING" | "INFO";
  cabinet_id: string | null;
  ward_name: string;
  medication_name: string | null;
  order_id: string | null;
  raised_at: number;
  acknowledged_by: string | null;
  acknowledged_at: number | null;
  cleared_at: number | null;
  escalated_at: number | null;
  connection_state: ConnectionStateValue | null;
  last_valid_message_at: number | null;
  mode: string | null;
};

// Alarms that aren't both cleared and acknowledged (HMS-FR-012) and
// haven't been replaced, from active cabinets (or ward-wide), most severe
// first and then newest first.
export async function selectActiveAlarms(): Promise<ActiveAlarmRow[]> {
  return (await getDb()).all<ActiveAlarmRow[]>(`
    SELECT
      a.alarm_id,
      a.type,
      a.severity,
      a.cabinet_id,
      w.name AS ward_name,
      COALESCE(m.name, a.medication_id) AS medication_name,
      a.order_id,
      a.raised_at,
      COALESCE(u.username, a.acknowledged_by) AS acknowledged_by,
      a.acknowledged_at,
      a.cleared_at,
      a.escalated_at,
      s.connection_state,
      s.last_valid_message_at,
      s.mode
    FROM alarms a
    JOIN wards w ON w.ward_id = a.ward_id
    LEFT JOIN medications m ON m.medication_id = a.medication_id
    LEFT JOIN users u ON u.user_id = a.acknowledged_by
    LEFT JOIN cabinets c ON c.cabinet_id = a.cabinet_id
    LEFT JOIN cabinet_status s ON s.cabinet_id = a.cabinet_id
    WHERE (a.cleared_at IS NULL OR a.acknowledged_at IS NULL)
      AND a.superseded_by_alarm_id IS NULL
      -- Retired cabinets leave every list (HMS-FR-017).
      AND (a.cabinet_id IS NULL OR c.is_active = 1)
    ORDER BY
      CASE a.severity
        WHEN 'CRITICAL' THEN 0
        WHEN 'WARNING' THEN 1
        ELSE 2
      END,
      a.raised_at DESC,
      a.alarm_id`);
}

// Records who acknowledged an alarm and when. Returns false if it doesn't
// exist or was already acknowledged.
export async function acknowledgeAlarmRow(
  db: Database,
  alarmId: string,
  userId: string,
  at: number,
): Promise<boolean> {
  const { changes } = await db.run(
    `UPDATE alarms SET acknowledged_by = ?, acknowledged_at = ?
     WHERE alarm_id = ? AND acknowledged_at IS NULL`,
    userId,
    at,
    alarmId,
  );
  return Boolean(changes);
}

// Marks critical alarms raised before the cutoff and still not
// acknowledged as escalated (HMS-FR-013).
export async function escalateAlarmRows(
  raisedBefore: number,
  at: number,
): Promise<void> {
  await (
    await getDb()
  ).run(
    `UPDATE alarms SET escalated_at = ?
     WHERE severity = 'CRITICAL' AND acknowledged_at IS NULL
       AND escalated_at IS NULL AND superseded_by_alarm_id IS NULL
       AND raised_at <= ?`,
    at,
    raisedBefore,
  );
}

// =====================================================================
// History searches (HMS-FR-005) and inventory reports (HMS-FR-001), on
// the read-only connection
// =====================================================================

// One stored ADC event (source ADC_EVENT, from event_records) or HMS
// action (HMS_ACTION, from user_action_logs).
export type HistoryRow = {
  source: "ADC_EVENT" | "HMS_ACTION";
  record_id: number;
  cabinet_id: string | null;
  ward_id: string | null;
  user_id: string | null;
  username: string | null;
  medication_id: string | null;
  medication_name: string | null;
  order_id: string | null;
  event_type: string;
  quantity: number | null;
  outcome: string | null;
  occurred_at: number;
  received_at: number;
  details_json: string;
};

export type HistoryOptionRows = {
  cabinets: { cabinet_id: string; ward_id: string }[];
  users: { user_id: string; username: string }[];
  medications: { medication_id: string; name: string }[];
  eventTypes: string[];
};

// Stored ADC events and HMS action records matching the filters, sorted by
// cabinet and then time (HMS actions with no cabinet last), at most limit.
export function selectHistory(
  filters: HistoryFilters,
  limit: number,
  timeoutMs: number,
): Promise<HistoryRow[]> {
  const params: Record<string, string | number> = {
    $from: filters.from,
    $to: filters.to,
    $limit: limit,
  };
  const events = ["e.occurred_at >= $from", "e.occurred_at < $to"];
  const actions = ["l.occurred_at >= $from", "l.occurred_at < $to"];

  if (filters.cabinetId) {
    params.$cabinetId = filters.cabinetId;
    events.push("e.cabinet_id = $cabinetId");
    actions.push("l.cabinet_id = $cabinetId");
  }
  if (filters.userId) {
    params.$userId = filters.userId;
    events.push("e.user_id = $userId");
    actions.push("l.user_id = $userId");
  }
  if (filters.medicationId) {
    params.$medicationId = filters.medicationId;
    events.push("e.medication_id = $medicationId");
    actions.push("l.medication_id = $medicationId");
  }
  if (filters.eventType) {
    params.$eventType = filters.eventType;
    events.push("e.event_type = $eventType");
    actions.push("l.action = $eventType");
  }

  const sql = `
    SELECT * FROM (
      SELECT
        'ADC_EVENT' AS source,
        e.event_id AS record_id,
        e.cabinet_id,
        e.ward_id_at_event AS ward_id,
        e.user_id,
        u.username,
        e.medication_id,
        m.name AS medication_name,
        e.order_id,
        e.event_type,
        e.quantity,
        NULL AS outcome,
        e.occurred_at,
        e.received_at,
        e.details_json
      FROM event_records e
      LEFT JOIN users u ON u.user_id = e.user_id
      LEFT JOIN medications m ON m.medication_id = e.medication_id
      WHERE ${events.join(" AND ")}

      UNION ALL

      SELECT
        'HMS_ACTION',
        l.log_id,
        l.cabinet_id,
        c.ward_id,
        l.user_id,
        COALESCE(u.username, l.attempted_username),
        l.medication_id,
        m.name,
        NULL,
        l.action,
        NULL,
        l.outcome,
        l.occurred_at,
        l.occurred_at,
        l.details_json
      FROM user_action_logs l
      LEFT JOIN users u ON u.user_id = l.user_id
      LEFT JOIN medications m ON m.medication_id = l.medication_id
      LEFT JOIN cabinets c ON c.cabinet_id = l.cabinet_id
      WHERE ${actions.join(" AND ")}
    )
    ORDER BY cabinet_id IS NULL, cabinet_id, occurred_at, source, record_id
    LIMIT $limit`;

  return runWithTimeout((db) => db.all<HistoryRow[]>(sql, params), timeoutMs);
}

// The values offered in the history search's filter lists.
export function selectHistoryFilterOptions(
  timeoutMs: number,
): Promise<HistoryOptionRows> {
  return runWithTimeout(async (db) => {
    const [cabinets, users, medications, types] = await Promise.all([
      db.all("SELECT cabinet_id, ward_id FROM cabinets ORDER BY cabinet_id"),
      db.all("SELECT user_id, username FROM users ORDER BY username"),
      db.all("SELECT medication_id, name FROM medications ORDER BY name"),
      db.all<{ event_type: string }[]>(
        `SELECT event_type FROM event_records
         UNION
         SELECT action FROM user_action_logs
         ORDER BY 1`,
      ),
    ]);
    return {
      cabinets,
      users,
      medications,
      eventTypes: types.map((row) => row.event_type),
    };
  }, timeoutMs);
}

export type InventoryReportRows = {
  cabinet: {
    cabinet_id: string;
    ward_name: string;
    connection_state: ConnectionStateValue | null;
    last_valid_message_at: number | null;
  };
  items: {
    drawer_id: string;
    medication: string;
    quantity: number;
    par_min: number;
    observed_at: number;
  }[];
  faults: { occurred_at: number; fault: string; drawer_id: string | null }[];
};

// For each cabinet ID that exists, in order: its status, drawer counts and
// FAULT_DETECTED events since faultsSince (newest first).
export function selectInventoryReports(
  cabinetIds: string[],
  faultsSince: number,
  timeoutMs: number,
): Promise<InventoryReportRows[]> {
  return runWithTimeout(async (db) => {
    const reports = await Promise.all(
      cabinetIds.map(async (cabinetId) => {
        const cabinet = await db.get<InventoryReportRows["cabinet"]>(
          `SELECT c.cabinet_id, w.name AS ward_name, s.connection_state,
                  s.last_valid_message_at
           FROM cabinets c JOIN wards w ON w.ward_id = c.ward_id
           LEFT JOIN cabinet_status s ON s.cabinet_id = c.cabinet_id
           WHERE c.cabinet_id = ?`,
          cabinetId,
        );
        if (!cabinet) return null;
        const items = await db.all<InventoryReportRows["items"]>(
          `SELECT i.drawer_id, m.name AS medication, i.quantity, m.par_min,
                  i.observed_at
           FROM inventory i
           JOIN medications m ON m.medication_id = i.medication_id
           WHERE i.cabinet_id = ? ORDER BY i.drawer_id`,
          cabinetId,
        );
        const faults = await db.all<InventoryReportRows["faults"]>(
          `SELECT occurred_at,
                  COALESCE(json_extract(details_json, '$.fault'), 'Fault') AS fault,
                  json_extract(details_json, '$.drawer_id') AS drawer_id
           FROM event_records
           WHERE cabinet_id = ? AND event_type = 'FAULT_DETECTED'
             AND occurred_at >= ?
           ORDER BY occurred_at DESC`,
          cabinetId,
          faultsSince,
        );
        return { cabinet, items, faults };
      }),
    );
    return reports.filter((report) => report !== null);
  }, timeoutMs);
}
