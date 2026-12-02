"""Operational role boundaries using applied HMS snapshots and real ADC stores."""

from contextlib import closing, redirect_stdout
from io import StringIO
import logging
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest

from adc.app import create_cabinets
from adc.authorization import authorization
from adc.hms_config import apply_config
from adc.hms_outbox import HmsOutbox
from adc.states import State
from adc.storage import FaultStore, InventoryStore
from adc.workflow import DispenseWorkflow


class OperationalRoleTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(redirect_stdout(StringIO()))
        directory = Path(self.enterContext(TemporaryDirectory()))
        self.inventory_path = directory / 'inventory.sqlite3'
        self.fault_path = directory / 'faults.sqlite3'
        self.inventory = self.enterContext(closing(InventoryStore(self.inventory_path)))
        faults = self.enterContext(closing(FaultStore(self.fault_path)))
        self.writer = self.enterContext(closing(sqlite3.connect(self.inventory_path)))
        logger = logging.Logger('roles')
        logger.addHandler(logging.NullHandler())
        auth = authorization(logger)
        self.flow = DispenseWorkflow(create_cabinets(logger, faults, self.inventory, auth), auth)

    def configure(self, role, version=1, badge='BADGE', user='STAFF'):
        apply_config(self.writer, 'CAB1', {
            'config_type': 'AUTHORIZED_USERS', 'version': version,
            'items': [dict(user_id=user, badge_id=badge, role=role)],
        })

    def test_all_operational_roles_can_sign_in_with_only_their_permissions(self):
        expected = {
            'NURSE': {'DISPENSE'}, 'CHARGE_NURSE': {'DISPENSE'},
            'PHARMACIST': {'DISPENSE', 'RESTOCK'}, 'PHARMACY_TECHNICIAN': {'RESTOCK'},
            'MAINTENANCE_TECHNICIAN': {'MAINTENANCE'},
        }
        for version, (role, permissions) in enumerate(expected.items(), 1):
            with self.subTest(role=role):
                self.configure(role, version)
                self.assertEqual(self.flow.login('BADGE'), 'STAFF')
                self.assertEqual(self.flow.snapshot()['role'], role)
                self.assertEqual(self.flow.snapshot()['permissions'], permissions)
                for operation in {'DISPENSE', 'RESTOCK', 'MAINTENANCE'} - permissions:
                    with self.assertRaises(PermissionError):
                        self.flow.sign_in.require_user(operation)
                self.flow.logout()
        for version, role in enumerate(('IT_ADMIN', 'HOSPITAL_MANAGER'), 6):
            self.configure(role, version)
            with self.assertRaises(PermissionError):
                self.flow.login('BADGE')

    def test_direct_workflow_calls_enforce_roles_and_keep_hardware_locked(self):
        self.flow.login('TEST-NURSE-001')
        for action in (lambda: self.flow.begin(1, 'RESTOCK'), self.flow.enter_maintenance,
                       self.flow.recover, lambda: self.flow.reconcile('missing', 40, 'counted')):
            with self.assertRaises(PermissionError):
                action()
        self.assertTrue(self.flow.cabinet.drawer_status()['locked'])
        self.assertEqual(self.flow.service.open_requests(), ())
        self.flow.logout()
        self.flow.login('TEST-TECHNICIAN-001')
        for operation in ('DISPENSE', 'RESTOCK'):
            with self.assertRaises(PermissionError):
                self.flow.begin(1, operation)

    def test_restock_uses_saved_request_operation_and_exports_existing_hms_messages(self):
        self.configure('PHARMACY_TECHNICIAN')
        self.flow.login('BADGE')
        request = self.flow.begin(12, operation='RESTOCK')
        self.assertEqual(self.flow.snapshot()['stock'], 40)
        self.assertEqual(self.flow.snapshot()['request'].operation, 'RESTOCK')
        self.flow.open_drawer()
        self.flow.close_drawer()
        result = self.flow.confirm(12)
        self.assertEqual((result.operation, result.quantity_after, result.user_id), ('RESTOCK', 52, 'STAFF'))
        self.assertEqual(self.flow.confirm(12).transaction_id, request['transaction_id'])
        self.assertEqual(self.flow.snapshot()['stock'], 52)
        with closing(HmsOutbox(self.fault_path, self.inventory_path)) as outbox:
            envelope = outbox.next_delivery('CAB1', synchronize=True)
            messages = envelope['payload']['messages']
        events = [r for m in messages if m['message_type'] == 'EVENT' for r in m['payload']['records']]
        completed = next(r for r in events if r['event_type'] == 'RESTOCK_COMPLETED')
        self.assertEqual((completed['user_id'], completed['medication_id'], completed['quantity']),
                         ('STAFF', 'DEMO-ACET', 12))
        self.assertTrue(any(m['message_type'] == 'INVENTORY' and m['payload']['drawers'][0]['quantity'] == 52
                            for m in messages))

    def test_live_role_and_badge_updates_change_gui_permissions_and_block_active_access(self):
        self.configure('NURSE')
        self.flow.login('BADGE')
        self.flow.begin(2)
        self.configure('PHARMACY_TECHNICIAN', 2)
        self.assertEqual(self.flow.snapshot()['permissions'], {'RESTOCK'})
        with self.assertRaises(PermissionError):
            self.flow.open_drawer()
        self.configure('NURSE', 3)
        self.flow.open_drawer()
        self.flow.close_drawer()
        self.configure('NURSE', 4, badge='REPLACED')
        self.assertEqual(self.flow.snapshot()['permissions'], set())
        with self.assertRaises(PermissionError):
            self.flow.confirm(2)
        self.flow.cancel()
        self.flow.logout()
        self.flow.login('REPLACED')
        self.flow.select('CAB2')
        self.assertIsNone(self.flow.user_id)
        self.assertEqual(self.flow.snapshot()['permissions'], set())

    def test_reconciliation_and_maintenance_recovery_are_separate_authorized_workflows(self):
        self.flow.login('TEST-NURSE-001')
        request = self.flow.begin(2)
        self.flow.open_drawer()
        self.flow.close_drawer()
        self.flow.cancel()
        self.flow.logout()
        self.configure('PHARMACY_TECHNICIAN')
        self.flow.login('BADGE')
        with self.assertRaises(ValueError):
            self.flow.reconcile(request['transaction_id'], 39, '')
        self.flow.reconcile(request['transaction_id'], 39, 'Physical count verified')
        self.assertEqual(self.flow.snapshot()['stock'], 39)
        self.assertIs(self.flow.cabinet.state, State.FAULT)
        self.flow.logout()
        self.configure('MAINTENANCE_TECHNICIAN', 2)
        self.flow.login('BADGE')
        self.flow.enter_maintenance()
        self.assertIs(self.flow.cabinet.state, State.MAINTENANCE)
        self.flow.recover()
        self.assertIs(self.flow.cabinet.state, State.NORMAL)

