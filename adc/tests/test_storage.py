"""Regression tests for inventory (#71), request audit (#72), and workflow audit (#74)."""

import json
import sqlite3
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from adc.models import InventoryRecord
from adc.storage import InventoryStore


class InventoryCompletionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'inventory.sqlite3'
        self.store = InventoryStore(self.path)
        self.addCleanup(self.store.close)
        self.store.register(InventoryRecord('MED1', 'Demo medication', 'CAB1', 10, 5))

    def begin(self, operation='DISPENSE', quantity=2):
        self.store.begin_access('CAB1', 'MED1', quantity, operation, 'STAFF1', 'TX1')

    def complete(self, quantity=2, operation='DISPENSE'):
        return self.store.change_quantity('CAB1', 'MED1', quantity, operation=operation,
                                          user_id='STAFF1', transaction_id='TX1')

    def test_begin_saves_authorization_evidence_without_a_completed_movement(self):
        self.begin()
        request = self.store.request('TX1')
        events = self.store.pending_events()
        self.assertEqual(len(events), 1)
        event = events[0]
        for key in ('transaction_id', 'cabinet_id', 'medication_id', 'user_id', 'operation',
                    'requested_quantity', 'prior_quantity', 'created_at'):
            self.assertEqual(event[key], request[key])
        self.assertEqual(event['event_type'], 'REQUEST_AUTHORIZED')
        self.assertEqual(event['decision'], 'AUTHORIZED')
        self.assertTrue(event['event_id'])
        self.assertIsNotNone(datetime.fromisoformat(event['timestamp']).tzinfo)
        self.assertEqual(request['status'], 'ACTIVE')
        self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 10)
        self.assertEqual(self.store.pending_transactions(), ())

    def test_authorized_event_survives_restart_with_original_identity_and_payload(self):
        self.begin()
        original = self.store.pending_events()
        self.assertEqual(len(original), 1)
        self.store.close()
        reopened = InventoryStore(self.path)
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.pending_events(), original)
        self.assertEqual(reopened.request('TX1')['status'], 'ACTIVE')

    def test_request_retries_and_completion_preserve_the_original_audit_event(self):
        self.begin()
        original = self.store.pending_events()
        self.assertEqual(len(original), 1)
        request, created = self.store.begin_access('CAB1', 'MED1', 2, 'DISPENSE', 'STAFF1', 'TX1')
        self.assertFalse(created)
        self.assertEqual(request['status'], 'ACTIVE')
        self.assertEqual(self.store.pending_events(), original)
        completed = self.complete()
        request, created = self.store.begin_access('CAB1', 'MED1', 2, 'DISPENSE', 'STAFF1', 'TX1')
        self.assertFalse(created)
        self.assertEqual(request['status'], 'COMPLETED')
        self.assertEqual(self.store.pending_events(), original)
        self.assertEqual(completed.transaction_id, original[0]['transaction_id'])
        self.assertEqual(self.store.pending_transactions(), (completed,))

    def test_audit_write_failure_rolls_back_both_intent_and_event(self):
        original_event = self.store._event

        def fail_after_insert(*args, **kwargs):
            original_event(*args, **kwargs)
            raise sqlite3.OperationalError('Simulated audit write failure')

        with patch.object(self.store, '_event', side_effect=fail_after_insert):
            with self.assertRaises(sqlite3.OperationalError):
                self.begin()
        self.assertIsNone(self.store.request('TX1'))
        self.assertEqual(self.store.pending_events(), ())
        self.assertEqual(self.store.pending_transactions(), ())
        self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 10)
        self.begin()
        self.assertEqual(len(self.store.pending_events()), 1)

    def test_mismatched_dispense_cannot_partially_commit_or_mark_completed(self):
        self.begin()
        for quantity in (1, 3):
            with self.subTest(quantity=quantity), self.assertRaises(ValueError):
                self.complete(quantity)
            self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 10)
            self.assertEqual(self.store.request('TX1')['status'], 'ACTIVE')
            self.assertEqual(self.store.pending_transactions(), ())
        self.assertEqual(self.complete().quantity_after, 8)

    def test_mismatched_restock_cannot_change_stock(self):
        self.begin(operation='RESTOCK', quantity=12)
        for quantity in (11, 13):
            with self.subTest(quantity=quantity), self.assertRaises(ValueError):
                self.complete(quantity, operation='RESTOCK')
            self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 10)
            self.assertEqual(self.store.request('TX1')['status'], 'ACTIVE')
            self.assertEqual(self.store.pending_transactions(), ())

    def test_matching_completion_and_pending_event_survive_reopening_together(self):
        self.begin()
        result = self.complete()
        reopened = InventoryStore(self.path)
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.get('CAB1', 'MED1').quantity, 8)
        self.assertEqual(reopened.request('TX1')['status'], 'COMPLETED')
        self.assertEqual(reopened.pending_transactions(), (result,))

    def test_completed_retry_returns_original_result_once(self):
        self.begin()
        result = self.complete()
        self.assertEqual(self.complete(), result)
        self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 8)
        self.assertEqual(self.store.pending_transactions(), (result,))

    def test_completed_id_with_changed_quantity_cannot_apply_another_movement(self):
        self.begin()
        result = self.complete()
        with self.assertRaises(ValueError):
            self.complete(1)
        self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 8)
        self.assertEqual(self.store.request('TX1')['status'], 'COMPLETED')
        self.assertEqual(self.store.pending_transactions(), (result,))


class WorkflowAuditTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'workflow.sqlite3'
        self.store = InventoryStore(self.path)
        self.addCleanup(self.store.close)

    def record(self, **overrides):
        fields = dict(event_type='AUTHENTICATION', cabinet_id='CAB1',
                      outcome='SUCCESS', user_id='STAFF1')
        fields.update(overrides)
        return self.store.record_event(**fields)

    def test_returns_a_committed_event_with_identity_outcome_and_details(self):
        event = self.record(transaction_id='TX1', reason='Cached badge accepted')
        self.assertEqual(event['event_type'], 'AUTHENTICATION')
        self.assertEqual(event['cabinet_id'], 'CAB1')
        self.assertEqual(event['user_id'], 'STAFF1')
        self.assertEqual(event['outcome'], 'SUCCESS')
        self.assertEqual(event['transaction_id'], 'TX1')
        self.assertEqual(event['reason'], 'Cached badge accepted')
        self.assertTrue(event['event_id'])
        self.assertIsNotNone(datetime.fromisoformat(event['timestamp']).tzinfo)
        observer = InventoryStore(self.path)
        self.addCleanup(observer.close)
        self.assertEqual(observer.pending_events(), (event,))
        self.assertEqual(observer.pending_transactions(), ())

    def test_each_occurrence_receives_a_different_event_id(self):
        first, second = self.record(), self.record()
        self.assertNotEqual(first['event_id'], second['event_id'])
        self.assertEqual(self.store.pending_events(), (first, second))

    def test_reopening_preserves_original_identifiers_timestamps_and_details(self):
        event = self.record(drawer_id='DRAWER1', transaction_id='TX1')
        self.store.close()
        reopened = InventoryStore(self.path)
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.pending_events(), (event,))

    def test_acknowledgement_preserves_history_and_other_pending_events(self):
        first = self.record()
        second = self.record(event_type='SIGN_OUT')
        self.store.acknowledge_event(first['event_id'])
        self.assertEqual(self.store.pending_events(), (second,))
        row = self.store._db.execute('SELECT payload FROM operation_events WHERE event_id = ?',
                                     (first['event_id'],)).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(json.loads(row['payload']), first)

    def test_unknown_actor_can_be_recorded_without_inventing_a_staff_id(self):
        event = self.record(user_id=None, outcome='DENIED', attempted_id='UNKNOWN')
        self.assertIsNone(event['user_id'])
        self.assertEqual(event['attempted_id'], 'UNKNOWN')
        self.assertEqual(event['outcome'], 'DENIED')
        self.assertEqual(self.store.pending_events(), (event,))

    def test_invalid_required_fields_are_rejected_without_writes(self):
        for field in ('event_type', 'cabinet_id', 'outcome'):
            for value in (None, '', '   ', 1, False):
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    self.record(**{field: value})
        for value in ('', '   ', 1, False):
            with self.subTest(user_id=value), self.assertRaises(ValueError):
                self.record(user_id=value)
        self.assertEqual(self.store.pending_events(), ())

    def test_generated_identity_and_timestamp_cannot_be_supplied(self):
        for field in ('event_id', 'timestamp'):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.record(**{field: 'caller-supplied'})
        self.assertEqual(self.store.pending_events(), ())

    def test_write_failure_propagates_without_a_partial_event(self):
        original_event = self.store._event

        def fail_after_insert(*args, **kwargs):
            original_event(*args, **kwargs)
            raise sqlite3.OperationalError('Simulated audit save failure')

        with patch.object(self.store, '_event', side_effect=fail_after_insert):
            with self.assertRaises(sqlite3.OperationalError):
                self.record()
        self.assertEqual(self.store.pending_events(), ())
        saved = self.record()
        self.assertEqual(self.store.pending_events(), (saved,))

    def test_unserializable_details_do_not_save_an_event(self):
        with self.assertRaises(TypeError):
            self.record(reason=object())
        self.assertEqual(self.store.pending_events(), ())

    def test_public_recording_does_not_commit_an_existing_transaction(self):
        self.store._db.execute('BEGIN')
        try:
            self.store._event('INTERNAL_TEST', {'cabinet_id': 'CAB1'}, outcome='SUCCESS')
            with self.assertRaises(RuntimeError):
                self.record()
            self.assertTrue(self.store._db.in_transaction)
            observer = sqlite3.connect(self.path)
            self.addCleanup(observer.close)
            self.assertEqual(observer.execute('SELECT COUNT(*) FROM operation_events').fetchone()[0], 0)
        finally:
            self.store._db.rollback()
        self.assertEqual(self.store.pending_events(), ())


if __name__ == '__main__':
    unittest.main()
