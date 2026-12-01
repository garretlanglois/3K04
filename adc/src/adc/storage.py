"""Store inventory, transactions, audit events and faults in SQLite."""

import sqlite3
import json
from uuid import uuid4
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .models import Fault, InventoryRecord, InventoryTransaction, InventoryDataError, positive_quantity
from .states import FaultType
from .audit import event_payload
from . import hms_config


_HEALTH_TABLE_SQL = '''CREATE TABLE IF NOT EXISTS storage_health (
    id INTEGER PRIMARY KEY CHECK(id = 1), checked_at TEXT NOT NULL)'''


def _check_storage_health(db, required_tables) -> str:
    """Check integrity/readability and commit a probe without changing stock.

    A rollback-only probe cannot prove that committing works. Keep one small
    persistent row, and never commit a caller's unrelated transaction.
    """
    if db.in_transaction:
        raise sqlite3.OperationalError('Storage health check requires an independent transaction')
    results = [row[0] for row in db.execute('PRAGMA quick_check').fetchall()]
    if results != ['ok']:
        raise sqlite3.DatabaseError('Storage integrity check failed: ' + '; '.join(results))
    for table in required_tables:
        db.execute(f'SELECT * FROM {table} LIMIT 1').fetchone()
    timestamp = datetime.now(timezone(timedelta(hours=-5), 'EST')).isoformat()
    with db:
        db.execute('''INSERT INTO storage_health(id, checked_at) VALUES (1, ?)
            ON CONFLICT(id) DO UPDATE SET checked_at = excluded.checked_at''', (timestamp,))
    return timestamp


class FaultStore:
    """Keep fault history, active faults and pending HMS delivery in one database.

    Resolution and acknowledgement are separate: acknowledging an alarm does not
    repair hardware, and resolving it does not remove an undelivered event.
    """

    def __init__(self, path: Path):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path)
        try:
            self._db.execute('PRAGMA synchronous = FULL')
            with self._db:
                self._db.execute('''CREATE TABLE IF NOT EXISTS faults (
                    event_id TEXT PRIMARY KEY,
                    cabinet_id TEXT NOT NULL,
                    fault_type TEXT NOT NULL,
                    detected_at TEXT NOT NULL,
                    resolved INTEGER NOT NULL DEFAULT 0,
                    acknowledged INTEGER NOT NULL DEFAULT 0
                )''')
                self._db.execute('''CREATE UNIQUE INDEX IF NOT EXISTS active_fault
                    ON faults(cabinet_id, fault_type) WHERE resolved = 0''')
                if 'transaction_id' not in [row[1] for row in self._db.execute('PRAGMA table_info(faults)')]:
                    self._db.execute('ALTER TABLE faults ADD COLUMN transaction_id TEXT')
                columns = {row[1] for row in self._db.execute('PRAGMA table_info(faults)')}
                for name, kind in (('cleared_at', 'TEXT'), ('cleared_by', 'TEXT'), ('recovery_number', 'INTEGER')):
                    if name not in columns:
                        self._db.execute(f'ALTER TABLE faults ADD COLUMN {name} {kind}')
                self._db.execute('''CREATE TABLE IF NOT EXISTS audit_events (
                    event_id TEXT PRIMARY KEY, payload TEXT NOT NULL,
                    acknowledged INTEGER NOT NULL DEFAULT 0)''')
                self._db.execute('''CREATE TABLE IF NOT EXISTS recoveries (
                    recovery_number INTEGER PRIMARY KEY AUTOINCREMENT,
                    cabinet_id TEXT NOT NULL, user_id TEXT NOT NULL,
                    started_at TEXT NOT NULL, finished_at TEXT,
                    status TEXT NOT NULL, fault_ids TEXT NOT NULL)''')
                self._db.execute(_HEALTH_TABLE_SQL)
        except Exception:
            self._db.close()
            raise

    @staticmethod
    def _fault(row) -> Fault:
        event_id, cabinet_id, fault_type, detected_at, transaction_id = row
        return Fault(FaultType[fault_type], cabinet_id,
                     datetime.fromisoformat(detected_at), event_id, transaction_id)

    def save(self, fault: Fault) -> Fault:
        """Commit before returning; reuse the original active occurrence."""
        with self._db:
            self._db.execute('''INSERT OR IGNORE INTO faults
                (event_id, cabinet_id, fault_type, detected_at, transaction_id) VALUES (?, ?, ?, ?, ?)''',
                (fault.event_id, fault.cabinet_id, fault.fault_type.name,
                 fault.detected_at.isoformat(), fault.transaction_id))
            row = self._db.execute('''SELECT event_id, cabinet_id, fault_type, detected_at, transaction_id
                FROM faults WHERE cabinet_id = ? AND fault_type = ? AND resolved = 0''',
                (fault.cabinet_id, fault.fault_type.name)).fetchone()
        if row is None:
            raise ValueError('Fault event ID conflicts with saved history')
        return self._fault(row)

    def active(self, cabinet_id: str) -> tuple[Fault, ...]:
        rows = self._db.execute('''SELECT event_id, cabinet_id, fault_type, detected_at, transaction_id
            FROM faults WHERE cabinet_id = ? AND resolved = 0
            ORDER BY detected_at, (fault_type = 'LOCK_REQUEST_FAILED'), rowid''',
            (cabinet_id,)).fetchall()
        return tuple(self._fault(row) for row in rows)

    def pending(self) -> tuple[Fault, ...]:
        rows = self._db.execute('''SELECT event_id, cabinet_id, fault_type, detected_at, transaction_id
            FROM faults WHERE acknowledged = 0
            ORDER BY detected_at, (fault_type = 'LOCK_REQUEST_FAILED'), rowid''').fetchall()
        return tuple(self._fault(row) for row in rows)

    def fault_history(self, cabinet_id):
        """Include clearance metadata; legacy rows keep unknown values as NULL."""
        cursor = self._db.execute('SELECT * FROM faults WHERE cabinet_id = ? ORDER BY rowid', (cabinet_id,))
        columns = [column[0] for column in cursor.description]
        return tuple(dict(zip(columns, row)) for row in cursor)

    def check_health(self) -> str:
        return _check_storage_health(self._db, ('faults', 'audit_events', 'recoveries'))

    def acknowledge(self, event_id: str) -> None:
        with self._db:
            self._db.execute('UPDATE faults SET acknowledged = 1 WHERE event_id = ?',
                             (event_id,))

    def _event(self, event_type, **fields):
        payload = event_payload(event_type, **fields)
        self._db.execute('INSERT INTO audit_events(event_id, payload) VALUES (?, ?)',
                         (payload['event_id'], json.dumps(payload)))
        return payload

    def record_event(self, event_type, **fields):
        with self._db:
            return self._event(event_type, **fields)

    def events(self, cabinet_id=None, *, recovery_number=None, pending_only=False):
        """Read retained history, including events already delivered to HMS."""
        rows = self._db.execute('SELECT payload FROM audit_events ' +
                                ('WHERE acknowledged = 0 ' if pending_only else '') + 'ORDER BY rowid')
        return tuple(payload for row in rows if
                     ((payload := json.loads(row[0]))['cabinet_id'] == cabinet_id or cabinet_id is None)
                     and (recovery_number is None or payload.get('recovery_number') == recovery_number))

    def acknowledge_event(self, event_id):
        with self._db:
            self._db.execute('UPDATE audit_events SET acknowledged = 1 WHERE event_id = ?', (event_id,))

    def start_recovery(self, cabinet_id, user_id, fault_ids):
        with self._db:
            timestamp = datetime.now(timezone(timedelta(hours=-5), 'EST')).isoformat()
            cursor = self._db.execute('''INSERT INTO recoveries
                (cabinet_id, user_id, started_at, status, fault_ids) VALUES (?, ?, ?, 'STARTED', ?)''',
                (cabinet_id, user_id, timestamp, json.dumps(fault_ids)))
            return self._event('RECOVERY_STARTED', cabinet_id=cabinet_id, user_id=user_id,
                               outcome='SUCCESS', recovery_number=cursor.lastrowid, fault_ids=fault_ids)

    def finish_recovery(self, recovery_number, status, reason=''):
        if status not in ('COMPLETED', 'DENIED', 'REJECTED', 'FAILED', 'INTERRUPTED'):
            raise ValueError('Invalid recovery outcome')
        with self._db:
            row = self._db.execute('''SELECT cabinet_id, user_id, fault_ids, status
                FROM recoveries WHERE recovery_number = ?''', (recovery_number,)).fetchone()
            if row is None or row[3] != 'STARTED':
                raise ValueError('Recovery is not active')
            payload = self._event('RECOVERY_' + status, cabinet_id=row[0], user_id=row[1],
                                  outcome='SUCCESS' if status == 'COMPLETED' else status,
                                  recovery_number=recovery_number, fault_ids=json.loads(row[2]), reason=reason)
            self._db.execute('UPDATE recoveries SET status = ?, finished_at = ? WHERE recovery_number = ?',
                             (status, payload['timestamp'], recovery_number))
            return payload

    def interrupt_recoveries(self, cabinet_id):
        """Called by controller startup, never by a delivery-worker connection."""
        numbers = self._db.execute("SELECT recovery_number FROM recoveries WHERE cabinet_id = ? AND status = 'STARTED'",
                                   (cabinet_id,)).fetchall()
        return tuple(self.finish_recovery(row[0], 'INTERRUPTED', 'Application restarted before recovery finished')
                     for row in numbers)

    def resolve(self, cabinet_id: str, *, user_id: str, recovery_number: int) -> tuple[dict, ...]:
        """Atomically save fault clearance evidence and update active faults only."""
        with self._db:
            recovery = self._db.execute('SELECT cabinet_id, user_id, status FROM recoveries WHERE recovery_number = ?',
                                        (recovery_number,)).fetchone()
            if recovery != (cabinet_id, user_id, 'STARTED'):
                raise ValueError('Fault clearance requires this actor\'s active recovery')
            rows = self._db.execute('''SELECT event_id, fault_type, transaction_id FROM faults
                WHERE cabinet_id = ? AND resolved = 0 ORDER BY rowid''', (cabinet_id,)).fetchall()
            events = []
            for fault_id, fault_type, transaction_id in rows:
                payload = self._event('FAULT_CLEARED', cabinet_id=cabinet_id, user_id=user_id,
                                      outcome='SUCCESS', recovery_number=recovery_number, fault_id=fault_id,
                                      fault_type=fault_type, transaction_id=transaction_id)
                self._db.execute('''UPDATE faults SET resolved = 1, cleared_at = ?, cleared_by = ?,
                    recovery_number = ? WHERE event_id = ?''',
                    (payload['timestamp'], user_id, recovery_number, fault_id))
                events.append(payload)
            return tuple(events)

    def close(self) -> None:
        self._db.close()


class InventoryStore:
    """Store stock and its transaction history atomically in SQLite."""

    def __init__(self, path: Path):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path)
        self._db.row_factory = sqlite3.Row
        try:
            self._db.execute('PRAGMA synchronous = FULL')
            self._db.executescript('''
                CREATE TABLE IF NOT EXISTS inventory (
                    cabinet_id TEXT NOT NULL,
                    medication_id TEXT NOT NULL,
                    medication_name TEXT NOT NULL,
                    quantity INTEGER NOT NULL CHECK(quantity >= 0),
                    max_dispense INTEGER NOT NULL CHECK(max_dispense > 0),
                    PRIMARY KEY(cabinet_id, medication_id)
                );
                CREATE TABLE IF NOT EXISTS inventory_transactions (
                    transaction_id TEXT PRIMARY KEY,
                    cabinet_id TEXT NOT NULL,
                    medication_id TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    operation TEXT NOT NULL CHECK(operation IN ('DISPENSE', 'RESTOCK')),
                    quantity INTEGER NOT NULL CHECK(quantity > 0),
                    quantity_before INTEGER NOT NULL CHECK(quantity_before >= 0),
                    quantity_after INTEGER NOT NULL CHECK(quantity_after >= 0),
                    timestamp TEXT NOT NULL,
                    acknowledged INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS access_requests (
                    transaction_id TEXT PRIMARY KEY,
                    cabinet_id TEXT NOT NULL, medication_id TEXT NOT NULL,
                    user_id TEXT NOT NULL, operation TEXT NOT NULL,
                    requested_quantity INTEGER NOT NULL, prior_quantity INTEGER NOT NULL,
                    status TEXT NOT NULL, access_possible INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS one_open_request ON access_requests(cabinet_id)
                    WHERE status IN ('ACTIVE', 'UNRESOLVED');
                CREATE TABLE IF NOT EXISTS operation_events (
                    event_id TEXT PRIMARY KEY, payload TEXT NOT NULL,
                    acknowledged INTEGER NOT NULL DEFAULT 0
                );
            ''')
            with self._db:
                self._db.execute(_HEALTH_TABLE_SQL)
                hms_config.create_config_table(self._db)
                if 'par_min' not in {row[1] for row in self._db.execute('PRAGMA table_info(inventory)')}:
                    self._db.execute('ALTER TABLE inventory ADD COLUMN par_min INTEGER CHECK(par_min >= 0)')
        except Exception:
            self._db.close()
            raise

    def check_health(self) -> str:
        return _check_storage_health(self._db, ('inventory', 'inventory_transactions',
                                                'access_requests', 'operation_events', 'hms_config'))

    def config_items(self, cabinet, kind):
        return hms_config.config_items(self._db, cabinet, kind)

    def allowed_stock(self, cabinet, medication, user, operation, quantity):
        hms_config.check_configured_access(self._db, cabinet, medication, user, operation)
        stock = self.get(cabinet, medication)
        if operation == 'DISPENSE' and quantity > stock.max_dispense:
            raise ValueError('Quantity exceeds the configured dispense limit')
        return stock

    def register(self, template: InventoryRecord) -> InventoryRecord:
        """Seed a new medication only. Never reset saved stock at startup."""
        if not isinstance(template, InventoryRecord):
            raise TypeError('Expected an InventoryRecord or medication subclass')
        template.validate()
        with self._db:
            missing = self._db.execute('SELECT 1 FROM inventory WHERE cabinet_id = ? AND medication_id = ?',
                                       (template.cabinet_id, template.medication_id)).fetchone() is None
            history = self._db.execute('''SELECT 1 FROM access_requests WHERE cabinet_id = ? AND medication_id = ?
                UNION ALL SELECT 1 FROM inventory_transactions WHERE cabinet_id = ? AND medication_id = ? LIMIT 1''',
                (template.cabinet_id, template.medication_id, template.cabinet_id, template.medication_id)).fetchone()
            if missing and history:
                raise InventoryDataError('Inventory is missing for a medication with saved transaction history')
            self._db.execute('''INSERT INTO inventory
                (cabinet_id, medication_id, medication_name, quantity, max_dispense, par_min)
                VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(cabinet_id, medication_id) DO NOTHING''',
                (template.cabinet_id, template.medication_id, template.medication_name,
                 template.quantity, template.max_dispense, template.par_min))
        return self.get(template.cabinet_id, template.medication_id)

    def get(self, cabinet_id: str, medication_id: str) -> InventoryRecord:
        row = self._db.execute('''SELECT * FROM inventory
            WHERE cabinet_id = ? AND medication_id = ?''', (cabinet_id, medication_id)).fetchone()
        if row is None:
            raise InventoryDataError('Medication is not configured for this ADC')
        try:
            return InventoryRecord(row['medication_id'], row['medication_name'],
                                   row['cabinet_id'], row['quantity'], row['max_dispense'], row['par_min'])
        except (ValueError, TypeError) as exc:
            raise InventoryDataError('Stored inventory/configuration is invalid') from exc

    @staticmethod
    def _transaction(row) -> InventoryTransaction:
        return InventoryTransaction(
            row['transaction_id'], row['cabinet_id'], row['medication_id'], row['user_id'],
            row['operation'], row['quantity'], row['quantity_before'], row['quantity_after'],
            datetime.fromisoformat(row['timestamp']))

    def change_quantity(self, cabinet_id: str, medication_id: str, quantity: int,
                        *, operation: str, user_id: str, transaction_id: str) -> InventoryTransaction:
        """Commit a confirmed movement once, with its pending event/history row.

        An existing access request must match the actor, operation and quantity.
        Hardware confirmation is the controller's responsibility.
        BEGIN IMMEDIATE serializes stock checks/updates across connections.
        Any failure rolls back both the stock update and transaction insertion.
        """
        positive_quantity(quantity)
        if operation not in ('DISPENSE', 'RESTOCK'):
            raise ValueError('Operation must be DISPENSE or RESTOCK')
        if not isinstance(user_id, str) or not user_id.strip():
            raise ValueError('A staff ID is required')
        if not isinstance(transaction_id, str) or not transaction_id.strip():
            raise ValueError('A transaction ID is required')
        with self._db:
            self._db.execute('BEGIN IMMEDIATE')
            existing = self._db.execute('''SELECT * FROM inventory_transactions
                WHERE transaction_id = ?''', (transaction_id,)).fetchone()
            if existing is not None:
                saved = self._transaction(existing)
                if (saved.cabinet_id, saved.medication_id, saved.operation, saved.quantity, saved.user_id) != (
                    cabinet_id, medication_id, operation, quantity, user_id
                ):
                    raise ValueError('Transaction ID was already used for a different request')
                return saved
            inventory = self.allowed_stock(cabinet_id, medication_id, user_id, operation, quantity)
            access = self.request(transaction_id)
            if access is not None:
                if (access['status'] != 'ACTIVE' or quantity != access['requested_quantity']
                        or (access['cabinet_id'], access['medication_id'], access['user_id'], access['operation']) !=
                        (cabinet_id, medication_id, user_id, operation)):
                    raise ValueError('Transaction is not active or confirmation does not match its request')
                if inventory.quantity != access['prior_quantity']:
                    raise InventoryDataError('Stock changed during an active transaction; reconciliation required')
            if operation == 'DISPENSE':
                if quantity > inventory.quantity:
                    raise ValueError('Insufficient stock')
                remaining = inventory.quantity - quantity
            else:
                remaining = inventory.quantity + quantity
            if remaining > 9223372036854775807:
                raise ValueError('Stock exceeds the supported SQLite integer range')
            timestamp = datetime.now(timezone(timedelta(hours=-5), 'EST'))
            self._db.execute('''UPDATE inventory SET quantity = ?
                WHERE cabinet_id = ? AND medication_id = ?''',
                (remaining, cabinet_id, medication_id))
            self._db.execute('''INSERT INTO inventory_transactions
                (transaction_id, cabinet_id, medication_id, user_id, operation, quantity,
                 quantity_before, quantity_after, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                (transaction_id, cabinet_id, medication_id, user_id, operation, quantity,
                 inventory.quantity, remaining, timestamp.isoformat()))
            self._db.execute("UPDATE access_requests SET status = 'COMPLETED' WHERE transaction_id = ?",
                             (transaction_id,))
        return InventoryTransaction(transaction_id, cabinet_id, medication_id, user_id,
                                    operation, quantity, inventory.quantity, remaining, timestamp)

    def pending_transactions(self) -> tuple[InventoryTransaction, ...]:
        rows = self._db.execute('''SELECT * FROM inventory_transactions
            WHERE acknowledged = 0 ORDER BY rowid''').fetchall()
        return tuple(self._transaction(row) for row in rows)

    def acknowledge_transaction(self, transaction_id: str) -> None:
        """Call only after a matching, validated HMS acknowledgement."""
        with self._db:
            self._db.execute('''UPDATE inventory_transactions SET acknowledged = 1
                WHERE transaction_id = ?''', (transaction_id,))

    def close(self) -> None:
        self._db.close()

    _REQUEST_COLUMNS = (
        'transaction_id, cabinet_id, medication_id, user_id, operation, '
        'requested_quantity, prior_quantity, status, access_possible, created_at'
    )

    def request(self, transaction_id):
        """Return the public request fields for a transaction ID."""
        row = self._db.execute(f'SELECT {self._REQUEST_COLUMNS} FROM access_requests WHERE transaction_id = ?',
                               (transaction_id,)).fetchone()
        return dict(row) if row else None

    def open_requests(self, cabinet_id):
        return tuple(dict(row) for row in self._db.execute(
            f"SELECT {self._REQUEST_COLUMNS} FROM access_requests "
            "WHERE cabinet_id = ? AND status IN ('ACTIVE', 'UNRESOLVED')",
            (cabinet_id,)))

    def begin_access(self, cabinet_id, medication_id, quantity, operation, user_id, transaction_id):
        """Commit authorized intent and its pending audit event together.

        The controller must authorize the actor and check hardware before calling.
        A failed event save rolls back the request, so access cannot proceed.
        """
        positive_quantity(quantity)
        if operation not in ('DISPENSE', 'RESTOCK'):
            raise ValueError('Unknown operation')
        with self._db:
            self._db.execute('BEGIN IMMEDIATE')
            old = self.request(transaction_id)
            if old:
                if (old['cabinet_id'], old['medication_id'], old['user_id'], old['operation'], old['requested_quantity']) != (
                    cabinet_id, medication_id, user_id, operation, quantity):
                    raise ValueError('Transaction ID belongs to a different request')
                return old, False
            if self.open_requests(cabinet_id):
                raise ValueError('An active/unresolved transaction already exists for this ADC')
            inventory = self.allowed_stock(cabinet_id, medication_id, user_id, operation, quantity)
            if operation == 'DISPENSE' and quantity > inventory.quantity:
                raise ValueError('Insufficient stock')
            if operation == 'RESTOCK' and inventory.quantity + quantity > 9223372036854775807:
                raise ValueError('Stock exceeds supported range')
            self._db.execute('''INSERT INTO access_requests
                (transaction_id, cabinet_id, medication_id, user_id, operation, requested_quantity,
                 prior_quantity, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)''',
                (transaction_id, cabinet_id, medication_id, user_id, operation, quantity,
                 inventory.quantity, datetime.now(timezone(timedelta(hours=-5), 'EST')).isoformat()))
            self._event('REQUEST_AUTHORIZED', self.request(transaction_id),
                        decision='AUTHORIZED')
        return self.request(transaction_id), True

    def mark_access_possible(self, transaction_id):
        # Commit BEFORE issuing the command. A crash after this point is uncertain.
        with self._db:
            self._db.execute('UPDATE access_requests SET access_possible = 1 WHERE transaction_id = ?',
                             (transaction_id,))

    def set_outcome(self, transaction_id, status, reason):
        if status not in ('UNRESOLVED', 'FAILED', 'CANCELLED'):
            raise ValueError('Invalid outcome')
        with self._db:
            request = self.request(transaction_id)
            if not request or request['status'] not in ('ACTIVE', 'UNRESOLVED'):
                return
            if request['status'] == status:
                return
            self._db.execute('UPDATE access_requests SET status = ? WHERE transaction_id = ?',
                             (status, transaction_id))
            request['status'] = status
            self._event('TRANSACTION_' + status, request, reason=reason)

    def record_event(self, event_type: str, *, cabinet_id: str, outcome: str,
                     user_id: str | None = None, **details) -> dict:
        """Commit an independent workflow event and return its saved payload.

        Required strings and a supplied user ID must be nonempty. Details must
        be JSON-serializable operational data, excluding credential secrets or
        clinical information. Storage generates the event ID and timestamp.

        ValueError reports invalid fields, TypeError reports unserializable
        details, and persistence errors propagate without reporting success.
        RuntimeError rejects an existing transaction: internal atomic operations
        must keep using _event() so their caller controls the commit boundary.
        """
        for name, value in (('event_type', event_type), ('cabinet_id', cabinet_id),
                            ('outcome', outcome)):
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f'{name} must be a nonempty string')
        if user_id is not None and (not isinstance(user_id, str) or not user_id.strip()):
            raise ValueError('user_id must be a nonempty string or None')
        if 'event_id' in details or 'timestamp' in details:
            raise ValueError('Event ID and timestamp are generated by storage')
        if self._db.in_transaction:
            raise RuntimeError('record_event requires an independent transaction')
        with self._db:
            payload = self._event(event_type, {'cabinet_id': cabinet_id,
                                              'user_id': user_id, 'outcome': outcome}, **details)
        return payload

    def _event(self, event_type, request, **details):
        event_id = str(uuid4())
        payload = dict(request, **details)
        payload.update(event_id=event_id, event_type=event_type,
                       timestamp=datetime.now(timezone(timedelta(hours=-5), 'EST')).isoformat())
        self._db.execute('INSERT INTO operation_events(event_id, payload) VALUES (?, ?)',
                         (event_id, json.dumps(payload)))
        return payload

    def reconcile(self, transaction_id, count, user_id, reason):
        if type(count) is not int or count < 0 or count > 9223372036854775807:
            raise ValueError('Count must be a nonnegative supported whole number')
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError('A reconciliation reason is required')
        with self._db:
            self._db.execute('BEGIN IMMEDIATE')
            request = self.request(transaction_id)
            if not request or request['status'] != 'UNRESOLVED':
                raise ValueError('Only unresolved transactions can be reconciled')
            inventory = self.get(request['cabinet_id'], request['medication_id'])
            self._db.execute('UPDATE inventory SET quantity = ? WHERE cabinet_id = ? AND medication_id = ?',
                             (count, request['cabinet_id'], request['medication_id']))
            self._db.execute("UPDATE access_requests SET status = 'RECONCILED' WHERE transaction_id = ?",
                             (transaction_id,))
            request['status'] = 'RECONCILED'
            self._event('STOCK_RECONCILED', request, actor_id=user_id, reason=reason,
                        previous_quantity=inventory.quantity, confirmed_count=count)

    def pending_events(self):
        return tuple(json.loads(row['payload']) for row in self._db.execute(
            'SELECT payload FROM operation_events WHERE acknowledged = 0 ORDER BY rowid'))

    def acknowledge_event(self, event_id):
        with self._db:
            self._db.execute('UPDATE operation_events SET acknowledged = 1 WHERE event_id = ?', (event_id,))
