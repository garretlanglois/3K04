"""Core ADC behavior with the real workflow and temporary SQLite stores."""

from contextlib import closing, redirect_stdout
from io import StringIO
import logging
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from adc.app import create_cabinets
from adc.authorization import authorization
from adc.communication import deliver_pending
from adc.controller import TransitionRejected
from adc.hardware import Drawer
from adc.states import FaultType, State
from adc.storage import FaultStore, InventoryStore
from adc.workflow import DispenseWorkflow


NURSE = 'TEST-NURSE-001'
PHARMACIST = 'TEST-PHARMACIST-001'
TECHNICIAN = 'TEST-TECHNICIAN-001'


class ADCTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(redirect_stdout(StringIO()))
        directory = Path(self.enterContext(TemporaryDirectory()))
        self.inventory_path = directory / 'inventory.sqlite3'
        self.fault_path = directory / 'faults.sqlite3'
        self.inventory = self.enterContext(closing(InventoryStore(self.inventory_path)))
        self.faults = self.enterContext(closing(FaultStore(self.fault_path)))
        self.logger = Mock(spec=logging.Logger)
        self.auth = authorization(self.logger)
        self.drawers = [Drawer() for _ in range(3)]
        with patch('adc.app.Drawer', side_effect=self.drawers):
            self.flow = self.new_workflow(self.faults, self.inventory)

    def new_workflow(self, faults, inventory):
        cabinets = create_cabinets(self.logger, faults, inventory, self.auth)
        return DispenseWorkflow(cabinets, self.auth)

    def restart(self):
        self.inventory.close()
        self.faults.close()
        inventory = self.enterContext(closing(InventoryStore(self.inventory_path)))
        faults = self.enterContext(closing(FaultStore(self.fault_path)))
        return self.new_workflow(faults, inventory)

    def start_dispense(self):
        self.flow.login(NURSE)
        return self.flow.begin('2')['transaction_id']

    def assert_no_stock_change(self):
        self.assertEqual(self.flow.snapshot()['stock'], 40)
        self.assertEqual(self.inventory.pending_transactions(), ())

    def test_dispense_updates_only_selected_cabinet_once_and_survives_restart(self):
        flow = self.flow
        self.start_dispense()
        flow.open_drawer()
        self.assert_no_stock_change()
        self.assertTrue(flow.cabinet.drawer_status()['open'])
        for cabinet_id in ('CAB2', 'CAB3'):
            self.assertTrue(flow.cabinets[cabinet_id].drawer_status()['locked'])
        flow.close_drawer()
        result = flow.confirm('2')
        self.assertEqual((result.quantity_before, result.quantity_after), (40, 38))
        snapshot = flow.snapshot()
        self.assertEqual(snapshot['request'].status, 'COMPLETED')
        self.assertEqual(snapshot['result'], result)
        self.assertEqual(snapshot['drawer'], {'open': False, 'locked': True})
        self.assertEqual(flow.confirm(2), result)
        self.assertEqual(self.inventory.pending_transactions(), (result,))
        flow.logout()
        self.assertIsNone(flow.snapshot()['result'])
        self.assertEqual(self.restart().snapshot()['stock'], 38)

    def test_one_sign_in_allows_repeat_dispenses_and_medication_switching(self):
        flow = self.flow
        flow.login(NURSE)
        for cabinet_id, expected_stock in (('CAB1', 38), ('CAB1', 36), ('CAB2', 28)):
            if flow.cabinet_id != cabinet_id:
                flow.select(cabinet_id)
                self.assertIsNone(flow.snapshot()['result'])
            self.assertEqual(flow.user_id, NURSE)
            flow.begin(2)
            flow.open_drawer()
            flow.close_drawer()
            with self.assertRaises(TransitionRejected):
                flow.select('CAB3')
            self.assertEqual(flow.confirm(2).quantity_after, expected_stock)

        events = self.inventory.pending_events()
        sign_ins = [event for event in events if event['event_type'] == 'AUTHENTICATION']
        self.assertEqual(len(sign_ins), 1)
        requests = [event for event in events if event['event_type'] == 'REQUEST_AUTHORIZED']
        self.assertEqual([(event['cabinet_id'], event['user_id']) for event in requests],
                         [('CAB1', NURSE), ('CAB1', NURSE), ('CAB2', NURSE)])

        flow.logout()
        flow.select('CAB1')
        with self.assertRaises(PermissionError):
            flow.begin(2)

    def test_invalid_badges_and_quantities_do_not_grant_access(self):
        for badge in ('UNKNOWN', TECHNICIAN, 'TEST-NURSE-003'):
            with self.subTest(badge=badge), self.assertRaises(PermissionError):
                self.flow.login(badge)
        self.assertIsNone(self.flow.user_id)
        self.flow.login(NURSE)
        for quantity in (0, '1.5', 6):
            with self.subTest(quantity=quantity), self.assertRaises(ValueError):
                self.flow.begin(quantity)
        self.assertEqual(self.inventory.open_requests('CAB1'), ())
        self.assertTrue(self.flow.cabinet.drawer_status()['locked'])
        self.assert_no_stock_change()

    def test_release_and_confirmation_require_the_current_access_sequence(self):
        flow = self.flow
        with self.assertRaises(TransitionRejected):
            flow.cabinet.release_drawer('missing-request')
        self.start_dispense()
        with self.assertRaises(TransitionRejected):
            flow.confirm(2)
        flow.open_drawer()
        with self.assertRaises(TransitionRejected):
            flow.confirm(2)
        self.assert_no_stock_change()

    def test_access_is_saved_before_unlock(self):
        drawer = self.drawers[0]
        unlock = drawer.unlock

        def inspect_before_unlock():
            with closing(InventoryStore(self.inventory_path)) as reader:
                request, = reader.open_requests('CAB1')
                self.assertTrue(request['access_possible'])
                self.assertEqual(request['status'], 'ACTIVE')
                self.assertIn('REQUEST_AUTHORIZED', {event['event_type'] for event in reader.pending_events()})
            unlock()

        with patch.object(drawer, 'unlock', side_effect=inspect_before_unlock) as command:
            self.start_dispense()
        command.assert_called_once()

    def test_storage_failure_rolls_back_intent_and_prevents_unlock(self):
        self.flow.login(NURSE)
        with patch.object(self.inventory, '_event', side_effect=sqlite3.OperationalError('Audit unavailable')):
            with self.assertRaises(sqlite3.OperationalError):
                self.flow.begin(2)
        self.assertEqual(self.inventory.open_requests('CAB1'), ())
        self.assertTrue(self.flow.cabinet.drawer_status()['locked'])
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.assert_no_stock_change()

    def test_wrong_count_requires_reconciliation_and_maintenance(self):
        transaction_id = self.start_dispense()
        flow = self.flow
        flow.open_drawer()
        flow.close_drawer()
        with self.assertRaises(TransitionRejected):
            flow.confirm(1)
        self.assertEqual(flow.request['status'], 'UNRESOLVED')
        self.assert_no_stock_change()
        with self.assertRaises(TransitionRejected):
            flow.cabinet.recover(TECHNICIAN)
        flow.service.reconcile(transaction_id, 39, user_id=PHARMACIST, reason='Physical count')
        self.assertIs(flow.cabinet.recover(TECHNICIAN), State.NORMAL)
        self.assertEqual(flow.snapshot()['stock'], 39)

    def test_restart_after_access_does_not_replay_or_complete_request(self):
        transaction_id = self.start_dispense()
        self.flow.open_drawer()
        restarted = self.restart()
        self.assertIs(restarted.cabinet.state, State.FAULT)
        self.assertTrue(restarted.cabinet.drawer_status()['locked'])
        self.assertEqual(restarted.service.request(transaction_id)['status'], 'UNRESOLVED')
        self.assertEqual(restarted.snapshot()['stock'], 40)

    def test_cancel_allows_closing_and_leaves_stock_unresolved(self):
        self.start_dispense()
        self.flow.open_drawer()
        self.flow.cancel()
        self.flow.close_drawer()
        self.assertEqual(self.flow.cabinet.drawer_status(), {'open': False, 'locked': True})
        self.assertEqual(self.flow.request['status'], 'UNRESOLVED')
        self.assert_no_stock_change()

    def test_sensor_failure_blocks_completion_and_hides_unreliable_feedback(self):
        self.start_dispense()
        self.flow.open_drawer()
        self.drawers[0].sensor_failed = True
        self.flow.poll()
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.assertEqual(self.flow.snapshot()['drawer'], {'open': None, 'locked': None})
        self.assertEqual(self.flow.alert_snapshot()['severity'], 'error')
        self.assertEqual(self.flow.request['status'], 'UNRESOLVED')
        self.assert_no_stock_change()

    def test_drawer_left_open_times_out_without_completing_the_request(self):
        self.start_dispense()
        with patch('adc.hardware.time.monotonic', return_value=100):
            self.flow.open_drawer()
        with patch('adc.hardware.time.monotonic', return_value=159.9):
            self.flow.poll()
        self.assertIs(self.flow.cabinet.state, State.NORMAL)
        with patch('adc.hardware.time.monotonic', return_value=160):
            self.flow.poll()
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.assertIn(FaultType.DRAWER_OPEN_TIMEOUT, {fault.fault_type for fault in self.faults.active('CAB1')})
        self.assertEqual(self.flow.request['status'], 'UNRESOLVED')
        self.assert_no_stock_change()

    def test_restock_requires_permission_and_confirmed_access(self):
        service = self.flow.service
        with self.assertRaises(PermissionError):
            service.begin(3, user_id=NURSE, operation='RESTOCK')
        request = service.begin(3, user_id=PHARMACIST, operation='RESTOCK')
        self.flow.cabinet.open_simulated_drawer()
        self.flow.cabinet.close_simulated_drawer()
        result = service.confirm(request['transaction_id'], 3, user_id=PHARMACIST)
        self.assertEqual(result.quantity_after, 43)

    def test_fault_delivery_retries_until_matching_ack(self):
        self.drawers[0].critical_hazard = True
        self.flow.poll()
        fault, = self.faults.pending()
        self.assertIs(fault.fault_type, FaultType.CRITICAL_HAZARD)
        self.assertEqual(self.flow.alert_snapshot()['severity'], 'critical')
        sender = Mock()
        sender.send_fault.side_effect = OSError('HMS offline')
        self.assertEqual(deliver_pending(self.faults, sender), 0)
        sender.send_fault.side_effect = None
        sender.send_fault.return_value = 'wrong-event-id'
        self.assertEqual(deliver_pending(self.faults, sender), 0)
        self.assertEqual(self.faults.pending(), (fault,))
        sender.send_fault.return_value = fault.event_id
        self.assertEqual(deliver_pending(self.faults, sender), 1)
        self.assertEqual(self.faults.pending(), ())
        self.assertEqual(self.faults.active('CAB1'), (fault,))
