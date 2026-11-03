"""Regression tests for confirmed dispensing (#71) and audit before access (#72)."""

import logging
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from adc.controller import CabinetStateMachine, Dispensing, TransitionRejected
from adc.hardware import Drawer, SimulatedDrawers
from adc.models import InventoryRecord
from adc.states import FaultType, State
from adc.storage import FaultStore, InventoryStore


class DispensingCompletionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.inventory_path = Path(directory.name) / 'inventory.sqlite3'
        self.store = InventoryStore(self.inventory_path)
        self.faults = FaultStore(Path(directory.name) / 'faults.sqlite3')
        self.addCleanup(self.store.close)
        self.addCleanup(self.faults.close)
        logger = Mock(spec=logging.Logger)
        self.authorization = Mock()
        self.authorization.check_operation.return_value = True
        hardware = SimulatedDrawers(logger)
        self.drawer = Drawer()
        hardware.add_drawer(self.drawer)
        self.cabinet = CabinetStateMachine(hardware, logger, cabinet_id='CAB1', store=self.faults)
        self.service = Dispensing(InventoryRecord('MED1', 'Demo medication', 'CAB1', 10, 5),
                                  self.store, self.cabinet, self.authorization)
        self.cabinet.dispensing = self.service
        self.cabinet.run_self_test()

    def begin(self, quantity=2, operation='DISPENSE'):
        request = self.service.begin(quantity, user_id='STAFF1', operation=operation)
        return request['transaction_id']

    def open_and_close(self):
        self.drawer.open()
        self.drawer.close()

    def assert_no_completion(self, transaction_id, status='ACTIVE'):
        self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 10)
        self.assertEqual(self.store.request(transaction_id)['status'], status)
        self.assertEqual(self.store.pending_transactions(), ())

    def test_release_requires_a_recorded_request(self):
        for transaction_id in ('unknown-request', None):
            with self.subTest(transaction_id=transaction_id):
                with self.assertRaisesRegex(TransitionRejected, 'recorded access request'):
                    self.cabinet.release_drawer(transaction_id)
                self.assertTrue(self.drawer.locked)

    def test_authorized_request_is_committed_before_unlocking(self):
        original_unlock = self.drawer.unlock
        observed_events = []

        def inspect_before_unlock():
            observer = InventoryStore(self.inventory_path)
            try:
                events = observer.pending_events()
                self.assertEqual(len(events), 1)
                event = events[0]
                self.assertEqual(event['event_type'], 'REQUEST_AUTHORIZED')
                self.assertEqual(event['decision'], 'AUTHORIZED')
                self.assertEqual(event['requested_quantity'], 2)
                request = observer.request(event['transaction_id'])
                self.assertEqual(request['status'], 'ACTIVE')
                self.assertTrue(request['access_possible'])
                self.assertEqual(observer.get('CAB1', 'MED1').quantity, 10)
                self.assertEqual(observer.pending_transactions(), ())
                self.assertTrue(self.drawer.locked)
                observed_events.append(event)
            finally:
                observer.close()
            original_unlock()

        with patch.object(self.drawer, 'unlock', side_effect=inspect_before_unlock) as unlock:
            transaction_id = self.begin()
        unlock.assert_called_once()
        self.assertEqual(observed_events[0]['transaction_id'], transaction_id)
        self.assertFalse(self.drawer.locked)

    def test_audit_failure_prevents_unlock_and_enters_storage_fault(self):
        with patch.object(self.store, '_event', side_effect=sqlite3.OperationalError('Audit unavailable')):
            with patch.object(self.drawer, 'unlock', wraps=self.drawer.unlock) as unlock:
                with self.assertRaises(sqlite3.OperationalError):
                    self.begin()
        unlock.assert_not_called()
        self.assertTrue(self.drawer.locked)
        self.assertIs(self.cabinet.state, State.FAULT)
        self.assertTrue(any(f.fault_type is FaultType.STORAGE_FAULT for f in self.cabinet.active_faults))
        self.assertIsNone(self.store.request(self.service.last_transaction_id))
        self.assertEqual(self.store.pending_events(), ())
        self.assertEqual(self.store.pending_transactions(), ())
        self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 10)

    def test_dispense_changes_stock_only_after_explicit_matching_confirmation(self):
        transaction_id = self.begin()
        self.assert_no_completion(transaction_id)
        self.open_and_close()
        self.assert_no_completion(transaction_id)
        result = self.service.confirm(transaction_id, 2, user_id='STAFF1')
        self.assertEqual((result.quantity_before, result.quantity_after), (10, 8))
        self.assertEqual(self.store.request(transaction_id)['status'], 'COMPLETED')
        self.assertEqual(self.store.pending_transactions(), (result,))
        self.assertTrue(self.drawer.locked)
        self.assertIs(self.cabinet.state, State.NORMAL)

    def test_restock_also_requires_matching_confirmation_and_access(self):
        transaction_id = self.begin(quantity=12, operation='RESTOCK')
        self.open_and_close()
        result = self.service.confirm(transaction_id, 12, user_id='STAFF1')
        self.assertEqual((result.operation, result.quantity_before, result.quantity_after), ('RESTOCK', 10, 22))
        self.assertEqual(self.store.pending_transactions(), (result,))
        self.assertTrue(self.drawer.locked)

    def test_unlocking_and_relocking_without_opening_cannot_complete(self):
        transaction_id = self.begin()
        self.drawer.lock()
        with self.assertRaises(TransitionRejected):
            self.service.confirm(transaction_id, 2, user_id='STAFF1')
        self.assert_no_completion(transaction_id)
        self.assertIs(self.cabinet.state, State.NORMAL)

    def test_opening_before_the_current_request_is_not_completion_evidence(self):
        self.drawer.unlock()
        self.open_and_close()
        self.drawer.lock()
        transaction_id = self.begin()
        with self.assertRaises(TransitionRejected):
            self.service.confirm(transaction_id, 2, user_id='STAFF1')
        self.assert_no_completion(transaction_id)

    def test_an_open_drawer_cannot_complete(self):
        transaction_id = self.begin()
        self.drawer.open()
        with self.assertRaises(TransitionRejected):
            self.service.confirm(transaction_id, 2, user_id='STAFF1')
        self.assert_no_completion(transaction_id)

    def test_missing_lock_feedback_cannot_complete(self):
        transaction_id = self.begin()
        self.open_and_close()
        self.drawer.simulate_lock_failure()
        with self.assertRaises(TransitionRejected):
            self.service.confirm(transaction_id, 2, user_id='STAFF1')
        self.assert_no_completion(transaction_id)
        self.assertFalse(self.drawer.locked)

    def assert_quantity_mismatch(self, quantity, *, operation='DISPENSE', requested=2):
        transaction_id = self.begin(quantity=requested, operation=operation)
        self.open_and_close()
        with self.assertRaises(TransitionRejected):
            self.service.confirm(transaction_id, quantity, user_id='STAFF1')
        self.assert_no_completion(transaction_id, status='UNRESOLVED')
        self.assertIs(self.cabinet.state, State.FAULT)
        self.assertTrue(self.service.inventory_uncertain)
        self.assertTrue(self.drawer.locked)
        request = self.store.request(transaction_id)
        self.assertEqual((request['requested_quantity'], request['prior_quantity']), (requested, 10))
        self.assertTrue(any(f.fault_type is FaultType.INVENTORY_FAULT for f in self.cabinet.active_faults))
        self.assertTrue(any(event['event_type'] == 'TRANSACTION_UNRESOLVED'
                            and event['transaction_id'] == transaction_id
                            for event in self.store.pending_events()))
        with self.assertRaises(TransitionRejected):
            self.begin()

    def test_smaller_confirmed_quantity_is_unresolved(self):
        self.assert_quantity_mismatch(1)

    def test_larger_confirmed_quantity_is_unresolved(self):
        self.assert_quantity_mismatch(3)

    def test_zero_confirmed_quantity_is_unresolved(self):
        self.assert_quantity_mismatch(0)

    def test_restock_quantity_mismatch_is_unresolved(self):
        self.assert_quantity_mismatch(11, operation='RESTOCK', requested=12)

    def test_invalid_confirmation_input_does_not_change_the_request(self):
        transaction_id = self.begin()
        self.open_and_close()
        for quantity in (-1, 1.5, '2', None, True, False):
            with self.subTest(quantity=quantity), self.assertRaises(ValueError):
                self.service.confirm(transaction_id, quantity, user_id='STAFF1')
            self.assert_no_completion(transaction_id)
            self.assertIs(self.cabinet.state, State.NORMAL)

    def test_revoked_permission_cannot_submit_a_quantity_mismatch(self):
        transaction_id = self.begin()
        self.open_and_close()
        self.authorization.check_operation.return_value = False
        with self.assertRaises(PermissionError):
            self.service.confirm(transaction_id, 1, user_id='STAFF1')
        self.assert_no_completion(transaction_id)
        self.assertIs(self.cabinet.state, State.NORMAL)

    def test_retrying_completed_confirmation_does_not_repeat_access_or_stock_change(self):
        transaction_id = self.begin()
        self.open_and_close()
        result = self.service.confirm(transaction_id, 2, user_id='STAFF1')
        self.drawer.access_observed = False
        with patch.object(self.drawer, 'unlock', wraps=self.drawer.unlock) as unlock:
            repeated = self.service.confirm(transaction_id, 2, user_id='STAFF1')
        self.assertEqual(repeated, result)
        unlock.assert_not_called()
        self.assertEqual(self.store.get('CAB1', 'MED1').quantity, 8)
        self.assertEqual(self.store.pending_transactions(), (result,))


if __name__ == '__main__':
    unittest.main()
