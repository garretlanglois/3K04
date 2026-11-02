"""Issue #71: inventory completion must match the saved request exactly."""

import tempfile
import unittest
from pathlib import Path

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
