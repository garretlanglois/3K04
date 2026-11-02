"""Regression tests for confirmed inventory (#71) and request audit records (#72)."""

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


if __name__ == '__main__':
    unittest.main()
