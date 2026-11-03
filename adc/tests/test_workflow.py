"""Exercise the demo's normal flow against real temporary SQLite stores."""

import logging
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from adc.app import create_cabinets
from adc.authorization import authorization
from adc.controller import TransitionRejected
from adc.states import State
from adc.storage import FaultStore, InventoryStore
from adc.workflow import DispenseWorkflow


class DispenseWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.faults = FaultStore(self.directory / 'faults.sqlite3')
        self.inventory = InventoryStore(self.directory / 'inventory.sqlite3')
        self.addCleanup(self.faults.close)
        self.addCleanup(self.inventory.close)
        self.logger = Mock(spec=logging.Logger)
        self.auth = authorization(self.logger)
        self.flow = DispenseWorkflow(create_cabinets(self.logger, self.faults, self.inventory, self.auth), self.auth)

    def begin_and_open(self):
        self.flow.login('TEST-NURSE-001')
        request = self.flow.begin(2)
        self.flow.open_drawer()
        return request

    def test_full_dispense_is_saved_once_and_survives_restart(self):
        flow = self.flow
        request = self.begin_and_open()
        self.assertEqual(flow.service.refresh().quantity, 40)
        self.assertEqual(flow.cabinet.drawer_status(), {'open': True, 'locked': False})
        flow.close_drawer()
        result = flow.confirm(2)
        self.assertEqual((result.quantity_before, result.quantity_after), (40, 38))
        self.assertEqual(flow.request['status'], 'COMPLETED')
        summary = flow.snapshot()['request']
        self.assertEqual((summary.status, summary.requested_quantity), ('COMPLETED', 2))
        self.assertEqual(flow.cabinet.drawer_status(), {'open': False, 'locked': True})
        self.assertEqual(flow.confirm(2), result)
        self.assertEqual(len(self.inventory.pending_transactions()), 1)
        events = {event['event_type'] for event in self.inventory.pending_events()}
        self.assertTrue({'AUTHENTICATION', 'REQUEST_AUTHORIZED', 'DRAWER_OPENED', 'DRAWER_CLOSED'} <= events)
        self.assertEqual(self.inventory.pending_transactions()[0].transaction_id, request['transaction_id'])
        reopened = InventoryStore(self.directory / 'inventory.sqlite3')
        self.addCleanup(reopened.close)
        restarted = DispenseWorkflow(create_cabinets(self.logger, self.faults, reopened, self.auth), self.auth)
        self.assertEqual(restarted.service.inventory.quantity, 38)
        self.assertEqual(len(reopened.pending_transactions()), 1)
        self.assertEqual(reopened.pending_transactions()[0].transaction_id, request['transaction_id'])

    def test_unknown_badge_and_wrong_role_are_denied_before_access(self):
        for badge in ('UNKNOWN', 'TEST-TECHNICIAN-001', 'TEST-NURSE-003'):
            with self.subTest(badge=badge), self.assertRaises(PermissionError):
                self.flow.login(badge)
            self.assertIsNone(self.flow.user_id)
            self.assertIs(self.flow.cabinet.state, State.NORMAL)
            self.assertEqual(self.flow.cabinet.drawer_status(), {'open': False, 'locked': True})
        self.assertEqual(len(self.inventory.pending_events()), 3)

    def test_sign_in_does_not_unlock_and_sign_out_prevents_new_request(self):
        self.flow.login('TEST-NURSE-001')
        self.assertTrue(self.flow.cabinet.drawer_status()['locked'])
        self.flow.logout()
        with self.assertRaises(PermissionError):
            self.flow.begin(2)
        self.assertIs(self.flow.cabinet.state, State.NORMAL)
        self.assertEqual(self.inventory.open_requests('CAB1'), ())

    def test_invalid_request_leaves_stock_and_other_cabinets_unchanged(self):
        self.flow.login('TEST-NURSE-001')
        for quantity in (0, -1, 1.5, 6, 41):
            with self.subTest(quantity=quantity), self.assertRaises(ValueError):
                self.flow.begin(quantity)
        self.assertEqual(self.flow.service.refresh().quantity, 40)
        for cabinet in self.flow.cabinets.values():
            self.assertTrue(cabinet.drawer_status()['locked'])
            self.assertIs(cabinet.state, State.NORMAL)
        self.assertEqual(self.inventory.pending_transactions(), ())

    def test_only_selected_demo_cabinet_opens(self):
        self.flow.select('CAB2')
        self.flow.login('TEST-NURSE-001')
        self.flow.begin(2)
        self.flow.open_drawer()
        self.assertTrue(self.flow.cabinet.drawer_status()['open'])
        for cabinet_id in ('CAB1', 'CAB3'):
            self.assertTrue(self.flow.cabinets[cabinet_id].drawer_status()['locked'])
        with self.assertRaises(TransitionRejected):
            self.flow.select('CAB1')
        with self.assertRaises(TransitionRejected):
            self.flow.logout()

    def test_no_completion_without_opening_and_closing(self):
        self.flow.login('TEST-NURSE-001')
        self.flow.begin(2)
        with self.assertRaises(TransitionRejected):
            self.flow.confirm(2)
        self.flow.open_drawer()
        with self.assertRaises(TransitionRejected):
            self.flow.confirm(2)
        self.assertEqual(self.inventory.pending_transactions(), ())
        self.assertEqual(self.flow.service.refresh().quantity, 40)

    def test_quantity_mismatch_requires_reconciliation_without_success(self):
        self.begin_and_open()
        self.flow.close_drawer()
        with self.assertRaises(TransitionRejected):
            self.flow.confirm(1)
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.assertEqual(self.flow.request['status'], 'UNRESOLVED')
        self.assertTrue(self.flow.service.inventory_uncertain)
        self.assertEqual(self.flow.service.inventory.quantity, 40)
        self.assertEqual(self.inventory.pending_transactions(), ())

    def test_storage_failure_during_sign_in_does_not_authorize(self):
        with patch.object(self.inventory, 'record_event', side_effect=OSError('Disk unavailable')):
            with self.assertRaises(OSError):
                self.flow.login('TEST-NURSE-001')
        self.assertIsNone(self.flow.user_id)
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.assertTrue(self.flow.cabinet.drawer_status()['locked'])

    def test_interrupted_window_flow_is_unresolved_and_not_replayed(self):
        self.begin_and_open()
        self.flow.close_drawer()
        transaction_id = self.flow.transaction_id
        self.flow.shutdown()
        self.assertEqual(self.inventory.request(transaction_id)['status'], 'UNRESOLVED')
        restarted = DispenseWorkflow(create_cabinets(self.logger, self.faults, self.inventory, self.auth), self.auth)
        self.assertIs(restarted.cabinet.state, State.FAULT)
        self.assertTrue(restarted.cabinet.drawer_status()['locked'])
        self.assertEqual(restarted.service.inventory.quantity, 40)
        self.assertEqual(self.inventory.pending_transactions(), ())

    def test_text_entry_and_receipt_clear_on_sign_out(self):
        self.flow.login('TEST-NURSE-001')
        self.flow.begin('2')
        self.flow.open_drawer()
        self.flow.close_drawer()
        result = self.flow.confirm('2')
        self.assertEqual(self.flow.snapshot()['result'], result)
        self.flow.logout()
        self.assertIsNone(self.flow.snapshot()['result'])
        self.assertIsNone(self.flow.user_id)

    def test_signed_in_operator_must_sign_out_before_switching_cabinets(self):
        self.flow.login('TEST-NURSE-001')
        with self.assertRaises(TransitionRejected):
            self.flow.select('CAB2')
        self.flow.logout()
        self.flow.select('CAB2')
        self.assertIsNone(self.flow.user_id)

    def test_permission_is_rechecked_before_drawer_opening(self):
        self.flow.login('TEST-NURSE-001')
        self.flow.begin(2)
        with patch.object(self.auth, 'check_operation', return_value=False):
            with self.assertRaises(PermissionError):
                self.flow.open_drawer()
        self.assertFalse(self.flow.cabinet.drawer_status()['open'])
        self.assertIs(self.flow.cabinet.state, State.NORMAL)

    def test_invalid_entry_text_is_audited_without_unlocking(self):
        self.flow.login('TEST-NURSE-001')
        for value in ('', 'two', '1.5'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.flow.begin(value)
        self.assertTrue(self.flow.cabinet.drawer_status()['locked'])
        rejected = [e for e in self.inventory.pending_events() if e['event_type'] == 'REQUEST_REJECTED']
        self.assertEqual(len(rejected), 3)

    def test_closure_remains_possible_after_cancellation(self):
        self.begin_and_open()
        self.flow.cancel()
        self.flow.close_drawer()
        self.assertEqual(self.flow.cabinet.drawer_status(), {'open': False, 'locked': True})
        self.assertTrue(self.flow.snapshot()['unresolved'])
        self.assertIsNone(self.flow.last_result)

    def test_unreliable_feedback_is_displayed_as_unknown(self):
        self.flow.cabinet._hardware.drawers[0].sensor_failed = True
        self.flow.poll()
        self.assertEqual(self.flow.snapshot()['drawer'], {'open': None, 'locked': None})


if __name__ == '__main__':
    unittest.main()
