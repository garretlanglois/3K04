"""Audit evidence survives restart and cannot disagree with fault clearance."""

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
from adc.communication import DeliveryWorker
from adc.controller import HardwareSafetyError, TransitionRejected
from adc.states import Event, FaultType, State
from adc.storage import FaultStore, InventoryStore
from adc.workflow import DispenseWorkflow


NURSE = 'TEST-NURSE-001'
PHARMACIST = 'TEST-PHARMACIST-001'
TECHNICIAN = 'TEST-TECHNICIAN-001'


class AuditTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(redirect_stdout(StringIO()))
        self.directory = Path(self.enterContext(TemporaryDirectory()))
        self.fault_path = self.directory / 'faults.sqlite3'
        self.inventory_path = self.directory / 'inventory.sqlite3'
        self.faults = self.enterContext(closing(FaultStore(self.fault_path)))
        self.inventory = self.enterContext(closing(InventoryStore(self.inventory_path)))
        self.logs = StringIO()
        self.logger = logging.Logger('audit-test', logging.INFO)
        self.logger.addHandler(logging.StreamHandler(self.logs))
        self.auth = authorization(self.logger)
        self.flow = self.new_workflow(self.faults, self.inventory)

    def new_workflow(self, faults, inventory):
        return DispenseWorkflow(create_cabinets(self.logger, faults, inventory, self.auth), self.auth)

    def events(self, event_type, **filters):
        return [event for event in self.faults.events(**filters) if event['event_type'] == event_type]

    def start(self):
        self.flow.login(NURSE)
        return self.flow.begin(2)['transaction_id']

    def add_faults(self, cabinet=None):
        cabinet = cabinet or self.flow.cabinet
        cabinet.report_fault(FaultType.INVENTORY_FAULT, 'Verify stored stock')
        cabinet.report_fault(FaultType.SELF_TEST_FAILED, 'Diagnostic needs maintenance')
        return {fault.event_id for fault in cabinet.active_faults}

    def test_workflow_rejections_have_actor_cabinet_transaction_reason_and_no_duplicates(self):
        transaction_id = self.start()
        cases = (
            ('CONFIRMATION_REJECTED', lambda: self.flow.confirm(2)),
            ('CONFIRMATION_REJECTED', lambda: self.flow.confirm('1.5')),
            ('REQUEST_REJECTED', lambda: self.flow.begin(1)),
            ('SELECT_CABINET_REJECTED', lambda: self.flow.select('CAB2')),
            ('SELECT_MEDICATION_REJECTED', lambda: self.flow.select_medication('DEMO-IBU')),
            ('LOGOUT_REJECTED', self.flow.logout),
        )
        for event_type, action in cases:
            with self.subTest(event_type=event_type):
                before = len(self.events(event_type))
                with self.assertRaises(ValueError):
                    action()
                saved = self.events(event_type)
                self.assertEqual(len(saved), before + 1)
                event = saved[-1]
                self.assertEqual((event['cabinet_id'], event['user_id'], event['transaction_id']),
                                 ('CAB1', NURSE, transaction_id))
                self.assertTrue(event['reason'])
                self.assertTrue(event['timestamp'])
                self.assertIn(event['event_id'], self.logs.getvalue())
        self.assertEqual(self.inventory.get('CAB1', 'DEMO-ACET').quantity, 40)
        self.assertIs(self.flow.cabinet.state, State.NORMAL)

    def test_direct_service_denials_and_invalid_confirmation_are_audited(self):
        service = self.flow.service
        cases = (
            ('REQUEST_DENIED', lambda: service.begin(2, user_id=NURSE, operation='RESTOCK')),
            ('CONFIRMATION_REJECTED', lambda: service.confirm('missing', 2, user_id=NURSE)),
            ('CANCELLATION_DENIED', lambda: service.cancel('missing', user_id=NURSE)),
            ('STOCK_RECONCILIATION_DENIED', lambda: service.reconcile('missing', 40, user_id=NURSE, reason='Count')),
        )
        for event_type, action in cases:
            with self.subTest(event_type=event_type), self.assertRaises((ValueError, PermissionError)):
                action()
            event, = self.events(event_type)
            self.assertEqual((event['cabinet_id'], event['user_id']), ('CAB1', NURSE))
            self.assertTrue(event['reason'])
        transaction_id = self.start()
        with self.assertRaises(PermissionError):
            service.confirm(transaction_id, 2, user_id=PHARMACIST)
        event, = self.events('CONFIRMATION_DENIED')
        self.assertEqual((event['transaction_id'], event['user_id']), (transaction_id, PHARMACIST))

    def test_successes_and_named_mode_changes_are_retained_after_restart(self):
        transaction_id = self.start()
        self.flow.open_drawer()
        self.flow.close_drawer()
        self.flow.confirm(2)
        self.flow.logout()
        with closing(FaultStore(self.fault_path)) as reader:
            events = reader.events('CAB1')
            for event_type in ('REQUEST', 'DRAWER_OPEN', 'DRAWER_CLOSE', 'CONFIRMATION', 'LOGOUT'):
                saved, = [event for event in events if event['event_type'] == event_type]
                self.assertEqual(saved['outcome'], 'SUCCESS')
                self.assertEqual(saved['user_id'], NURSE)
                self.assertIn(saved['event_id'], self.logs.getvalue())
                if event_type != 'LOGOUT':
                    self.assertEqual(saved['transaction_id'], transaction_id)
            transitions = [event for event in events if event['event_type'] == 'MODE_CHANGED']
            self.assertEqual([(event['action'], event['previous_mode'], event['mode']) for event in transitions],
                             [('SELF_TEST_PASSED', 'SELF_TEST', 'NORMAL')])

    def test_successful_recovery_links_every_fault_clearance_and_mode_change(self):
        fault_ids = self.add_faults()
        self.assertIs(self.flow.cabinet.recover(TECHNICIAN), State.NORMAL)
        events = self.faults.events(recovery_number=1)
        self.assertEqual(events[0]['event_type'], 'RECOVERY_STARTED')
        self.assertEqual(events[-1]['event_type'], 'RECOVERY_COMPLETED')
        self.assertTrue(all(event['cabinet_id'] == 'CAB1' and event['user_id'] == TECHNICIAN for event in events))
        self.assertEqual(set(events[0]['fault_ids']), fault_ids)
        clearances = [event for event in events if event['event_type'] == 'FAULT_CLEARED']
        self.assertEqual({event['fault_id'] for event in clearances}, fault_ids)
        rows = self.faults.fault_history('CAB1')
        self.assertTrue(all(row['resolved'] == 1 and row['cleared_by'] == TECHNICIAN and
                            row['recovery_number'] == 1 and row['cleared_at'] for row in rows))
        self.assertEqual({row['cleared_at'] for row in rows}, {event['timestamp'] for event in clearances})
        self.assertEqual(events[-2]['mode'], 'NORMAL')
        self.assertIn('CAB1 | RECOVERY_COMPLETED | SUCCESS | actor=' + TECHNICIAN + ' | Recovery #1',
                      self.logs.getvalue())

    def test_denied_recovery_keeps_faults_and_numbering_continues_across_cabinets_and_restart(self):
        self.add_faults()
        with self.assertRaises(PermissionError):
            self.flow.cabinet.recover(NURSE)
        self.assertFalse(self.events('FAULT_CLEARED'))
        denied, = self.events('RECOVERY_DENIED')
        self.assertEqual((denied['recovery_number'], denied['user_id']), (1, NURSE))
        self.assertTrue(denied['reason'])
        with closing(FaultStore(self.fault_path)) as faults, closing(InventoryStore(self.inventory_path)) as inventory:
            restarted = self.new_workflow(faults, inventory)
            restarted.cabinet.recover(TECHNICIAN)
            self.add_faults(restarted.cabinets['CAB2'])
            restarted.cabinets['CAB2'].recover(TECHNICIAN)
            starts = [event for event in faults.events() if event['event_type'] == 'RECOVERY_STARTED']
            self.assertEqual([(event['recovery_number'], event['cabinet_id']) for event in starts],
                             [(1, 'CAB1'), (2, 'CAB1'), (3, 'CAB2')])

    def test_rejected_recovery_does_not_clear_unresolved_stock(self):
        self.start()
        self.flow.open_drawer()
        self.flow.close_drawer()
        with self.assertRaises(TransitionRejected):
            self.flow.confirm(1)
        with self.assertRaises(TransitionRejected):
            self.flow.cabinet.recover(TECHNICIAN)
        rejected, = self.events('RECOVERY_REJECTED')
        self.assertIn('Reconcile', rejected['reason'])
        self.assertFalse(self.events('FAULT_CLEARED'))
        self.assertFalse(self.events('RECOVERY_COMPLETED'))
        self.assertTrue(self.faults.active('CAB1'))

    def test_later_recovery_preserves_the_original_clearance_evidence(self):
        self.add_faults()
        self.flow.cabinet.recover(TECHNICIAN)
        original = self.faults.fault_history('CAB1')
        self.flow.cabinet.report_fault(FaultType.INVENTORY_FAULT, 'New occurrence')
        self.flow.cabinet.recover(TECHNICIAN)
        history = self.faults.fault_history('CAB1')
        self.assertEqual(history[:len(original)], original)
        self.assertEqual(history[-1]['recovery_number'], 2)
        self.assertNotIn(history[-1]['event_id'], {row['event_id'] for row in original})

    def test_missing_recovery_completion_record_blocks_normal_access(self):
        self.add_faults()
        with self.faults._db:
            self.faults._db.execute('''CREATE TRIGGER reject_completion BEFORE INSERT ON audit_events
                WHEN NEW.payload LIKE '%RECOVERY_COMPLETED%'
                BEGIN SELECT RAISE(ABORT, 'Completion record unavailable'); END''')
        with self.assertRaises(sqlite3.IntegrityError):
            self.flow.cabinet.recover(TECHNICIAN)
        self.assertFalse(self.events('RECOVERY_COMPLETED'))
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.assertIn('AUDIT_NOT_SAVED | RECOVERY_COMPLETED | Recovery #1', self.logs.getvalue())
        self.assertTrue(any(fault.fault_type is FaultType.STORAGE_FAULT for fault in self.faults.active('CAB1')))

    def test_clearance_write_failure_rolls_back_all_faults_and_their_events(self):
        fault_ids = self.add_faults()
        with self.faults._db:
            self.faults._db.execute('''CREATE TRIGGER reject_second_clearance BEFORE INSERT ON audit_events
                WHEN NEW.payload LIKE '%FAULT_CLEARED%' AND
                     (SELECT COUNT(*) FROM faults WHERE cabinet_id = 'CAB1' AND resolved = 1) > 0
                BEGIN SELECT RAISE(ABORT, 'Injected audit write failure'); END''')
        with self.assertRaises(sqlite3.IntegrityError):
            self.flow.cabinet.recover(TECHNICIAN)
        self.assertEqual({fault.event_id for fault in self.faults.active('CAB1')}, fault_ids)
        self.assertFalse(self.events('FAULT_CLEARED'))
        self.assertFalse(self.events('RECOVERY_COMPLETED'))
        self.assertTrue(all(row['cleared_at'] is None for row in self.faults.fault_history('CAB1')))
        failed, = self.events('RECOVERY_FAILED')
        self.assertIn('Injected audit write failure', failed['reason'])
        self.assertIs(self.flow.cabinet.state, State.FAULT)

    def test_recovery_self_test_failure_is_not_reported_as_success(self):
        self.add_faults()

        def fail_self_test():
            self.flow.cabinet.report_fault(FaultType.SELF_TEST_FAILED, 'New diagnostic failure')
            return State.FAULT

        with patch.object(self.flow.cabinet, 'run_self_test', side_effect=fail_self_test):
            with self.assertRaises(HardwareSafetyError):
                self.flow.cabinet.recover(TECHNICIAN)
        self.assertFalse(self.events('RECOVERY_COMPLETED'))
        self.assertEqual(len(self.events('RECOVERY_FAILED')), 1)
        self.assertIs(self.flow.cabinet.state, State.FAULT)

    def test_restart_records_interrupted_recovery_without_fabricating_completion(self):
        self.add_faults()
        self.faults.start_recovery('CAB1', TECHNICIAN, [fault.event_id for fault in self.flow.cabinet.active_faults])
        with closing(FaultStore(self.fault_path)) as worker_connection:
            self.assertFalse([event for event in worker_connection.events() if event['event_type'] == 'RECOVERY_INTERRUPTED'])
        self.new_workflow(self.faults, self.inventory)
        interrupted, = self.events('RECOVERY_INTERRUPTED')
        self.assertEqual(interrupted['recovery_number'], 1)
        self.assertFalse(self.events('RECOVERY_COMPLETED'))
        self.assertFalse(self.events('FAULT_CLEARED'))

    def test_action_audit_failure_secures_and_aborts_access_without_recursive_logging(self):
        self.flow.login(NURSE)
        with patch.object(self.faults, 'record_event', side_effect=sqlite3.OperationalError('Audit offline')):
            with self.assertRaises(sqlite3.OperationalError):
                self.flow.begin(2)
            self.flow.poll()
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.assertTrue(self.flow.cabinet.drawer_status()['locked'])
        request, = self.inventory.open_requests('CAB1')
        self.assertEqual(request['status'], 'UNRESOLVED')
        self.assertEqual(self.inventory.get('CAB1', 'DEMO-ACET').quantity, 40)
        self.assertIn('AUDIT_NOT_SAVED', self.logs.getvalue())

    def test_invalid_mode_transition_is_durable(self):
        with self.assertRaises(TransitionRejected):
            self.flow.cabinet.handle(Event.MAINTENANCE_COMPLETED)
        event = self.events('CONTROLLER_EVENT', cabinet_id='CAB1')[-1]
        self.assertEqual((event['action'], event['outcome']), ('MAINTENANCE_COMPLETED', 'REJECTED'))
        self.assertIn('NORMAL', event['reason'])

    def test_delivery_retries_audit_events_until_matching_ack_and_keeps_history(self):
        original = self.faults.events()
        first, last = original[0]['event_id'], original[-1]['event_id']
        sender = Mock()
        worker = DeliveryWorker(self.fault_path, self.inventory_path, sender, self.logger)

        def wrong_ack(payload):
            worker._stop.set()
            return 'wrong-id'

        sender.send_event.side_effect = wrong_ack
        worker._run()
        self.assertEqual(self.faults.events(pending_only=True), original)
        self.assertEqual(sender.send_event.call_args.args[0]['event_id'], first)
        worker = DeliveryWorker(self.fault_path, self.inventory_path, sender, self.logger)

        def matching_ack(payload):
            if payload['event_id'] == last:
                worker._stop.set()
            return payload['event_id']

        sender.send_event.side_effect = matching_ack
        worker._run()
        self.assertEqual(self.faults.events(pending_only=True), ())
        self.assertEqual(self.faults.events(), original)

    def test_legacy_fault_rows_gain_columns_without_inventing_clearance_details(self):
        path = self.directory / 'legacy.sqlite3'
        with closing(sqlite3.connect(path)) as db, db:
            db.execute('''CREATE TABLE faults(event_id TEXT PRIMARY KEY, cabinet_id TEXT NOT NULL,
                fault_type TEXT NOT NULL, detected_at TEXT NOT NULL,
                resolved INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0)''')
            db.execute("INSERT INTO faults VALUES ('old-fault', 'CAB1', 'INVENTORY_FAULT', '2026-11-01T12:00:00-05:00', 1, 0)")
        with closing(FaultStore(path)) as store:
            row, = store.fault_history('CAB1')
            self.assertEqual((row['event_id'], row['resolved']), ('old-fault', 1))
            self.assertTrue(all(row[key] is None for key in ('cleared_at', 'cleared_by', 'recovery_number')))
            self.assertEqual(store.events(), ())


if __name__ == '__main__':
    unittest.main()
