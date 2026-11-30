"""Project both ADC journals into a durable, independently acknowledged HMS outbox."""

import heapq
import json
import sqlite3
import time
from itertools import islice
from uuid import uuid4

from .hms_messages import (
    alarm_message, audit_messages, fault_messages, inventory_snapshot, journal_time, transaction_messages,
)
from .models import InventoryRecord
from .storage import InventoryStore


# Source tables are append-only. Fault clearance is separately journaled in audit_events.
_SOURCES = ('fault_db.faults', 'inventory_transactions', 'operation_events', 'fault_db.audit_events')
_BATCH = 32


class HmsOutbox:
    def __init__(self, fault_path, inventory_path):
        self.db = sqlite3.connect(inventory_path)
        self.db.row_factory = sqlite3.Row
        self._caught_up = {}
        try:
            self.db.execute('ATTACH DATABASE ? AS fault_db', (str(fault_path),))
            self.db.executescript('''
                CREATE TABLE IF NOT EXISTS hms_outbox (
                    message_id TEXT PRIMARY KEY, cabinet_id TEXT NOT NULL, series TEXT,
                    message TEXT NOT NULL, retry_at REAL NOT NULL DEFAULT 0);
                CREATE INDEX IF NOT EXISTS hms_outbox_series ON hms_outbox(cabinet_id, series);
                CREATE INDEX IF NOT EXISTS hms_outbox_due ON hms_outbox(cabinet_id, retry_at);
                CREATE TABLE IF NOT EXISTS hms_offsets (
                    cabinet_id TEXT, source TEXT, position INTEGER NOT NULL,
                    PRIMARY KEY (cabinet_id, source));
                CREATE TABLE IF NOT EXISTS hms_initial_stock (
                    cabinet_id TEXT, medication_id TEXT, PRIMARY KEY (cabinet_id, medication_id));''')
            self.db.execute('PRAGMA busy_timeout = 50')
        except Exception:
            self.close()
            raise

    def close(self):
        self.db.close()

    def _enqueue(self, message):
        kind, payload = message['message_type'], message['payload']
        series = None
        if kind == 'INVENTORY':
            drawer, = payload['drawers']
            series = json.dumps([kind, drawer['drawer_id'], drawer['medication_id']])
        elif kind == 'ALARM':
            series = json.dumps([kind, payload['alarm_id']])
        self.db.execute('''INSERT INTO hms_outbox(message_id, cabinet_id, series, message)
            VALUES (?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING''',
            (message['message_id'], message['cabinet_id'], series, json.dumps(message)))

    def _records(self, cabinet, source, start):
        is_audit = source.endswith('events')
        cabinet_field = "json_extract(payload, '$.cabinet_id')" if is_audit else 'cabinet_id'
        rows = self.db.execute(f'''SELECT rowid, * FROM {source}
            WHERE rowid > ? AND {cabinet_field} = ? ORDER BY rowid LIMIT ?''', (start, cabinet, _BATCH))
        for row in rows:
            record = json.loads(row['payload']) if is_audit else dict(row)
            when = journal_time(record.get('timestamp') or record['detected_at'])
            yield when, source, row['rowid'], record

    def _messages(self, source, record):
        if source == 'fault_db.faults':
            event, alarm = fault_messages(record)
            # Older databases kept only the resolved flag. Preserve their history
            # without displaying a known-resolved fault as a new active alarm.
            if record['resolved'] and not record['cleared_at']:
                return (event,)
            if record['cleared_at']:
                # A fault already resolved before first export has both observations.
                # Its audit entry, when present, uses the very same clearance ID.
                return event, alarm, alarm_message(record, cleared=True)
            return event, alarm
        if source == 'inventory_transactions':
            return transaction_messages(InventoryStore._transaction(record))
        messages = audit_messages(record)
        if source == 'fault_db.audit_events' and record['event_type'] == 'FAULT_CLEARED':
            fault = self.db.execute('SELECT * FROM fault_db.faults WHERE event_id = ? AND cabinet_id = ?',
                                    (record['fault_id'], record['cabinet_id'])).fetchone()
            if fault is not None:
                clearance = dict(fault, cleared_at=fault['cleared_at'] or record['timestamp'])
                return (*messages, alarm_message(clearance, cleared=True))
        return messages

    def _refresh(self, cabinet):
        # Cabinet operations use separate connections. Skip unchanged journals between polls.
        versions = tuple(self.db.execute(f'PRAGMA {db}.data_version').fetchone()[0] for db in ('main', 'fault_db'))
        if self._caught_up.get(cabinet) == versions:
            return
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            offsets = dict(self.db.execute('SELECT source, position FROM hms_offsets WHERE cabinet_id = ?', (cabinet,)))
            streams = (self._records(cabinet, source, offsets.get(source, 0)) for source in _SOURCES)
            changes = list(islice(heapq.merge(*streams, key=lambda row: row[0]), _BATCH))
            for _, source, position, record in changes:
                for message in self._messages(source, record):
                    self._enqueue(message)
                offsets[source] = position
            if len(changes) < _BATCH:
                # Skip processed rows from other cabinets as well, especially for quiet cabinets.
                offsets = {source: self.db.execute(f'SELECT COALESCE(MAX(rowid), 0) FROM {source}').fetchone()[0]
                           for source in _SOURCES}
            self.db.executemany('INSERT OR REPLACE INTO hms_offsets VALUES (?, ?, ?)',
                                ((cabinet, source, offset) for source, offset in offsets.items()))
            if len(changes) < _BATCH:
                # This observation follows all past stock changes, including same-second corrections.
                for row in self.db.execute('''SELECT i.* FROM inventory i WHERE i.cabinet_id = ? AND NOT EXISTS
                        (SELECT 1 FROM hms_initial_stock s WHERE s.cabinet_id = i.cabinet_id
                        AND s.medication_id = i.medication_id)''', (cabinet,)).fetchall():
                    self._enqueue(inventory_snapshot(cabinet, [InventoryRecord(**row)], int(time.time()), str(uuid4())))
                    self.db.execute('INSERT INTO hms_initial_stock VALUES (?, ?)', (cabinet, row['medication_id']))
        if len(changes) < _BATCH:
            self._caught_up[cabinet] = versions

    def pending(self, cabinet_id, limit=16):
        self._refresh(cabinet_id)
        # One head per stock item or alarm. Equal-second stock changes reach the HMS in order,
        # even if an unrelated message is rejected and deferred for a later retry.
        rows = self.db.execute('''SELECT m.message FROM hms_outbox m WHERE m.cabinet_id = ? AND m.retry_at <= ?
            AND NOT EXISTS (SELECT 1 FROM hms_outbox p WHERE p.cabinet_id = m.cabinet_id
                AND p.series = m.series AND p.rowid < m.rowid)
            ORDER BY m.retry_at, m.rowid LIMIT ?''', (cabinet_id, time.time(), limit))
        return [json.loads(row[0]) for row in rows]

    def acknowledge(self, cabinet_id, message_id):
        with self.db:
            self.db.execute('DELETE FROM hms_outbox WHERE cabinet_id = ? AND message_id = ?', (cabinet_id, message_id))

    def defer(self, cabinet_id, message_id, seconds=10):
        with self.db:
            self.db.execute('UPDATE hms_outbox SET retry_at = ? WHERE cabinet_id = ? AND message_id = ?',
                            (time.time() + seconds, cabinet_id, message_id))
