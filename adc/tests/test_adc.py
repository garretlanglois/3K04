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
from adc.states import Event, FaultType, State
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

    def complete_dispense(self, quantity=2):
        self.flow.begin(quantity)
        self.flow.open_drawer()
        self.flow.close_drawer()
        return self.flow.confirm(quantity)

    def test_each_cabinet_contains_all_medications_with_independent_stock(self):
        expected = (('DEMO-ACET', 'Acetaminophen', 40, 5),
                    ('DEMO-IBU', 'Ibuprofen', 30, 4),
                    ('DEMO-VITC', 'Vitamin C', 25, 10))
        self.assertEqual(self.flow.cabinet_options(), ('CAB1', 'CAB2', 'CAB3'))
        for cabinet_id in self.flow.cabinet_options():
            self.flow.select(cabinet_id)
            self.assertEqual(self.flow.medication_options(), tuple((key, name) for key, name, _, _ in expected))
            for key, name, stock, limit in expected:
                self.flow.select_medication(key)
                data = self.flow.snapshot()
                self.assertEqual((data['cabinet_id'], data['medication_id'], data['medication'],
                                  data['stock'], data['limit']), (cabinet_id, key, name, stock, limit))

    def test_one_sign_in_allows_repeat_dispenses_and_medication_switching_within_adc(self):
        flow = self.flow
        flow.login(NURSE)
        for medication_id, expected_stock in (('DEMO-ACET', 38), ('DEMO-ACET', 36),
                                               ('DEMO-IBU', 28), ('DEMO-VITC', 23)):
            flow.select_medication(medication_id)
            self.assertIsNone(flow.snapshot()['result'])
            self.assertEqual(flow.user_id, NURSE)
            result = self.complete_dispense()
            self.assertEqual((result.cabinet_id, result.medication_id, result.quantity_after),
                             ('CAB1', medication_id, expected_stock))
        events = self.inventory.pending_events()
        sign_ins = [event for event in events if event['event_type'] == 'AUTHENTICATION']
        self.assertEqual(len(sign_ins), 1)
        requests = [event for event in events if event['event_type'] == 'REQUEST_AUTHORIZED']
        self.assertEqual([(e['cabinet_id'], e['medication_id'], e['user_id']) for e in requests],
                         [('CAB1', key, NURSE) for key in ('DEMO-ACET', 'DEMO-ACET', 'DEMO-IBU', 'DEMO-VITC')])
        restarted = self.restart()
        for cabinet_id in restarted.cabinet_options():
            restarted.select(cabinet_id)
            for medication_id, expected_stock in (('DEMO-ACET', 36), ('DEMO-IBU', 28), ('DEMO-VITC', 23)):
                restarted.select_medication(medication_id)
                original = {'DEMO-ACET': 40, 'DEMO-IBU': 30, 'DEMO-VITC': 25}[medication_id]
                self.assertEqual(restarted.snapshot()['stock'], expected_stock if cabinet_id == 'CAB1' else original)

    def test_changing_adc_requires_fresh_sign_in_and_audits_the_original_cabinet(self):
        flow = self.flow
        flow.login(NURSE)
        self.complete_dispense()
        flow.select('CAB2')
        self.assertIsNone(flow.user_id)
        self.assertIsNone(flow.snapshot()['result'])
        self.assertIsNone(flow.transaction_id)
        with self.assertRaises(PermissionError):
            flow.begin(2)
        self.assertTrue(flow.cabinet.drawer_status()['locked'])
        flow.login(NURSE)
        result = self.complete_dispense()
        self.assertEqual((result.cabinet_id, result.medication_id, result.quantity_after), ('CAB2', 'DEMO-ACET', 38))
        flow.select('CAB1')
        with self.assertRaises(PermissionError):
            flow.begin(2)
        events = self.inventory.pending_events()
        session_events = [(e['event_type'], e['cabinet_id'], e['user_id']) for e in events
                          if e['event_type'] in ('AUTHENTICATION', 'SIGN_OUT')]
        self.assertEqual(session_events, [('AUTHENTICATION', 'CAB1', NURSE), ('SIGN_OUT', 'CAB1', NURSE),
                                         ('AUTHENTICATION', 'CAB2', NURSE), ('SIGN_OUT', 'CAB2', NURSE)])

    def test_active_request_blocks_both_selectors_and_direct_service_selection(self):
        self.start_dispense()
        for action in (lambda: self.flow.select('CAB2'),
                       lambda: self.flow.select_medication('DEMO-IBU'),
                       lambda: self.flow.service.select_medication('DEMO-VITC')):
            with self.assertRaises(TransitionRejected):
                action()
        self.assertEqual(self.flow.cabinet_id, 'CAB1')
        self.assertEqual(self.flow.snapshot()['medication_id'], 'DEMO-ACET')
        self.assertEqual(self.flow.user_id, NURSE)
        self.flow.open_drawer()
        self.flow.close_drawer()
        self.assertEqual(self.flow.confirm(2).quantity_after, 38)

    def test_invalid_selection_preserves_session_and_selected_inventory(self):
        self.flow.login(NURSE)
        with self.assertRaises(ValueError):
            self.flow.select('UNKNOWN')
        with self.assertRaises(ValueError):
            self.flow.select_medication('UNKNOWN')
        self.flow.select('CAB1')
        self.assertEqual(self.flow.user_id, NURSE)
        self.assertEqual(self.flow.snapshot()['medication_id'], 'DEMO-ACET')
        self.assertEqual(self.complete_dispense().quantity_after, 38)

    def test_cabinet_change_clears_identity_even_when_sign_out_cannot_be_saved(self):
        self.flow.login(NURSE)
        with patch.object(self.inventory, 'record_event', side_effect=sqlite3.OperationalError('Unavailable')):
            with self.assertRaises(sqlite3.OperationalError):
                self.flow.select('CAB2')
        self.assertIsNone(self.flow.user_id)
        self.assertEqual(self.flow.cabinet_id, 'CAB1')
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.flow.select('CAB2')
        with self.assertRaises(PermissionError):
            self.flow.begin(2)

    def test_existing_single_medication_inventory_is_extended_without_resetting_stock(self):
        from adc.app import Acetaminophen, Ibuprofen, VitaminC
        path = self.inventory_path.with_name('legacy.sqlite3')
        with closing(InventoryStore(path)) as store:
            for record in (Acetaminophen(17, cabinet_id='CAB1'), Ibuprofen(12, cabinet_id='CAB2'),
                           VitaminC(9, cabinet_id='CAB3')):
                store.register(record)
            flow = self.new_workflow(self.faults, store)
            for cabinet_id, old_medication, old_count in (('CAB1', 'DEMO-ACET', 17),
                                                         ('CAB2', 'DEMO-IBU', 12),
                                                         ('CAB3', 'DEMO-VITC', 9)):
                flow.select(cabinet_id)
                self.assertEqual(len(flow.medication_options()), 3)
                flow.select_medication(old_medication)
                self.assertEqual(flow.snapshot()['stock'], old_count)

    def test_unresolved_nondefault_medication_blocks_whole_cabinet_after_restart(self):
        self.flow.select_medication('DEMO-IBU')
        transaction_id = self.start_dispense()
        self.flow.open_drawer()
        restarted = self.restart()
        self.assertIs(restarted.cabinet.state, State.FAULT)
        restarted.login(NURSE)
        with self.assertRaises(TransitionRejected):
            restarted.begin(1)
        with self.assertRaises(ValueError):
            restarted.service.reconcile(transaction_id, 28, user_id=PHARMACIST, reason='Count')
        restarted.select_medication('DEMO-IBU')
        restarted.service.reconcile(transaction_id, 28, user_id=PHARMACIST, reason='Count')
        self.assertIs(restarted.cabinet.recover(TECHNICIAN), State.NORMAL)
        self.assertEqual(restarted.snapshot()['stock'], 28)
        restarted.select_medication('DEMO-ACET')
        self.assertEqual(restarted.snapshot()['stock'], 40)

    def test_selected_medication_limits_and_transaction_matching_are_enforced(self):
        self.flow.login(NURSE)
        self.flow.select_medication('DEMO-IBU')
        with self.assertRaises(ValueError):
            self.flow.begin(5)
        result = self.complete_dispense(4)
        self.flow.select_medication('DEMO-VITC')
        with self.assertRaises(ValueError):
            self.flow.service.confirm(result.transaction_id, 4, user_id=NURSE)
        self.assertEqual(self.flow.snapshot()['stock'], 25)
        self.assertEqual(self.complete_dispense(10).quantity_after, 15)

    def test_console_status_lists_every_medication_without_changing_selection(self):
        from adc.app import _monitor
        self.flow.select_medication('DEMO-IBU')
        output = StringIO()
        with redirect_stdout(output), patch('adc.app.time.sleep', side_effect=StopIteration):
            with self.assertRaises(StopIteration):
                _monitor(list(self.flow.cabinets.values()), None, self.logger)
        lines = output.getvalue().splitlines()
        status_lines = [line for line in lines if line.startswith('ADC state:')]
        self.assertEqual(len(status_lines), 9)
        for cabinet_id in self.flow.cabinet_options():
            for medication in ('Acetaminophen', 'Ibuprofen', 'Vitamin C'):
                self.assertTrue(any(f'ADC={cabinet_id} | {medication}:' in line for line in status_lines))
        self.assertEqual(self.flow.snapshot()['medication_id'], 'DEMO-IBU')

    def test_recovery_validates_unselected_medication_inventory_too(self):
        self.flow.cabinet.report_fault(FaultType.INVENTORY_FAULT, 'Check cabinet stock')
        with self.inventory._db:
            self.inventory._db.execute("DELETE FROM inventory WHERE cabinet_id = 'CAB1' AND medication_id = 'DEMO-VITC'")
        with self.assertRaises(ValueError):
            self.flow.cabinet.recover(TECHNICIAN)
        self.assertIs(self.flow.cabinet.state, State.FAULT)

    def test_invalid_badges_and_quantities_do_not_grant_access(self):
        for badge in ('UNKNOWN', 'TEST-TECHNICIAN-002', 'TEST-NURSE-003'):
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
        self.assertIs(flow.cabinet.state, State.FAULT)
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

    def test_maintenance_rejects_open_cabinet_before_changing_mode(self):
        cabinet = self.flow.cabinet
        drawer = self.drawers[0]
        drawer.unlock()
        drawer.open()
        with self.assertRaisesRegex(TransitionRejected, 'Close the cabinet'):
            cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
        self.assertIs(cabinet.state, State.NORMAL)
        self.assertFalse(any(entry.accepted and entry.event == 'REQUEST_MAINTENANCE' for entry in cabinet.audit))
        drawer.close()
        self.assertIs(cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True), State.MAINTENANCE)
        self.assertTrue(cabinet.drawers_secured())

    def test_maintenance_waits_for_lock_feedback_without_restarting_its_deadline(self):
        cabinet = self.flow.cabinet
        cabinet.report_fault(FaultType.INVENTORY_FAULT, 'Maintenance required')
        drawer = self.drawers[0]
        drawer.simulate_unexpected_unlock()
        drawer.lock_response_delay = 0.5
        for now in (100, 100.2):
            with patch('adc.hardware.time.monotonic', return_value=now):
                with self.assertRaisesRegex(TransitionRejected, 'Waiting for lock confirmation'):
                    cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
                self.assertIs(cabinet.state, State.FAULT)
                self.assertFalse(drawer.locked)
                self.assertEqual(drawer.command_started, 100)
        self.assertFalse(any(entry.accepted and entry.event == 'REQUEST_MAINTENANCE' for entry in cabinet.audit))
        with patch('adc.hardware.time.monotonic', return_value=100.5):
            self.assertIs(cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True), State.MAINTENANCE)
            self.assertTrue(cabinet.drawers_secured())

    def test_maintenance_rejects_unreliable_feedback(self):
        cabinet = self.flow.cabinet
        drawer = self.drawers[0]
        for flag in ('sensor_failed', 'feedback_conflict'):
            with self.subTest(flag=flag):
                setattr(drawer, flag, True)
                with self.assertRaisesRegex(TransitionRejected, 'Reliable closed-and-locked feedback'):
                    cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
                self.assertIs(cabinet.state, State.FAULT)
                setattr(drawer, flag, False)
        self.assertFalse(any(entry.accepted and entry.event == 'REQUEST_MAINTENANCE' for entry in cabinet.audit))

    def test_maintenance_cancels_pending_unlock_before_entry(self):
        drawer = self.drawers[0]
        drawer.unlock_response_delay = 10
        with patch('adc.hardware.time.monotonic', return_value=100):
            drawer.unlock()
            self.assertTrue(drawer.locked)
            self.assertIs(self.flow.cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True),
                          State.MAINTENANCE)
        with patch('adc.hardware.time.monotonic', return_value=111):
            self.assertTrue(drawer.locked)
            self.assertIs(drawer.command_target, True)

    def test_maintenance_rejects_active_access_without_locking_out_the_operator(self):
        self.start_dispense()
        with self.assertRaisesRegex(TransitionRejected, 'Cannot start maintenance'):
            self.flow.cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
        self.assertIs(self.flow.cabinet.state, State.NORMAL)
        self.assertFalse(self.drawers[0].locked)
        self.assertEqual(self.flow.request['status'], 'ACTIVE')

    def test_recovery_rejects_read_only_inventory_and_succeeds_after_storage_is_repaired(self):
        cabinet = self.flow.cabinet
        cabinet.report_fault(FaultType.INVENTORY_FAULT, 'Check storage before recovery')
        original = {fault.event_id for fault in cabinet.active_faults}
        self.inventory._db.execute('PRAGMA query_only = ON')
        with self.assertRaises(sqlite3.OperationalError):
            cabinet.recover(TECHNICIAN)
        self.assertIs(cabinet.state, State.FAULT)
        self.assertTrue(original <= {fault.event_id for fault in cabinet.active_faults})
        self.assertTrue(all(not row['resolved'] for row in self.faults.fault_history('CAB1')))
        self.assertFalse(any(event['event_type'] in ('FAULT_CLEARED', 'RECOVERY_COMPLETED')
                             for event in self.faults.events('CAB1')))
        self.assert_no_stock_change()
        self.inventory._db.execute('PRAGMA query_only = OFF')
        self.assertIs(cabinet.recover(TECHNICIAN), State.NORMAL)
        history = self.faults.events('CAB1', recovery_number=2)
        types = [event['event_type'] for event in history]
        self.assertLess(types.index('STORAGE_HEALTH_VERIFIED'), types.index('FAULT_CLEARED'))
        self.assertEqual(types[-1], 'RECOVERY_COMPLETED')

    def test_recovery_rejects_failed_fault_store_write_probe_before_clearing_faults(self):
        cabinet = self.flow.cabinet
        cabinet.report_fault(FaultType.INVENTORY_FAULT, 'Check both stores')
        with self.faults._db:
            self.faults._db.execute('''CREATE TRIGGER fail_health_probe BEFORE UPDATE ON storage_health
                BEGIN SELECT RAISE(ABORT, 'Health probe write failed'); END''')
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'Health probe write failed'):
            cabinet.recover(TECHNICIAN)
        self.assertIs(cabinet.state, State.FAULT)
        self.assertFalse(any(event['event_type'] in ('STORAGE_HEALTH_VERIFIED', 'FAULT_CLEARED', 'RECOVERY_COMPLETED')
                             for event in self.faults.events('CAB1')))
        self.assertTrue(all(not row['resolved'] for row in self.faults.fault_history('CAB1')))

    def test_maintenance_completion_checks_storage_even_without_existing_faults(self):
        cabinet = self.flow.cabinet
        cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
        self.assertFalse(cabinet.active_faults)
        self.inventory._db.execute('PRAGMA query_only = ON')
        with self.assertRaises(sqlite3.OperationalError):
            cabinet.handle(Event.MAINTENANCE_COMPLETED, maintenance_authorized=True)
        self.assertIs(cabinet.state, State.FAULT)
        self.assertIn(FaultType.STORAGE_FAULT, {fault.fault_type for fault in cabinet.active_faults})

    def test_storage_health_probes_commit_to_both_databases_without_changing_stock(self):
        for store, path in ((self.inventory, self.inventory_path), (self.faults, self.fault_path)):
            with self.subTest(store=type(store).__name__):
                timestamp = store.check_health()
                with closing(sqlite3.connect(path)) as reader:
                    self.assertEqual(reader.execute('SELECT checked_at FROM storage_health WHERE id = 1').fetchone(),
                                     (timestamp,))
                    self.assertEqual(reader.execute('SELECT COUNT(*) FROM storage_health').fetchone(), (1,))
        self.assert_no_stock_change()

    def test_storage_health_detects_failed_integrity_constraints(self):
        self.inventory._db.execute('PRAGMA ignore_check_constraints = ON')
        with self.inventory._db:
            self.inventory._db.execute("UPDATE inventory SET max_dispense = -1 WHERE cabinet_id = 'CAB1'")
        self.inventory._db.execute('PRAGMA ignore_check_constraints = OFF')
        with self.assertRaisesRegex(sqlite3.DatabaseError, 'Storage integrity check failed'):
            self.inventory.check_health()

    def test_storage_health_does_not_commit_an_existing_transaction(self):
        self.inventory._db.execute("UPDATE inventory SET quantity = 41 WHERE cabinet_id = 'CAB1'")
        with self.assertRaisesRegex(sqlite3.OperationalError, 'independent transaction'):
            self.inventory.check_health()
        self.assertTrue(self.inventory._db.in_transaction)
        self.inventory._db.rollback()
        self.assert_no_stock_change()
