"""Apply snapshots through real cabinet operations using separate network and owner connections."""

import logging
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from io import StringIO
from pathlib import Path

from adc.app import create_cabinets
from adc.authorization import authorization
from adc.hms_config import apply_config, config_items, config_version
from adc.storage import FaultStore, InventoryStore
from adc.workflow import DispenseWorkflow


def nurse(badge='RELIEF-BADGE', role='NURSE'):
    return dict(user_id='STAFF-7', badge_id=badge, role=role)


def medication(med_id='DEMO-ACET', name='Renamed', limit=1, minimum=4):
    return dict(medication_id=med_id, name=name, max_dispense=limit, par_min=minimum)


class ConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(redirect_stdout(StringIO()))
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.directory / 'inventory.sqlite3'
        self.writer = self.enterContext(closing(sqlite3.connect(self.path)))
        self.logger = logging.Logger('test-config')
        self.logger.addHandler(logging.NullHandler())
        self.flow = self.start()

    def start(self):
        store = self.enterContext(closing(InventoryStore(self.path)))
        faults = self.enterContext(closing(FaultStore(self.directory / 'faults.sqlite3')))
        auth = authorization(self.logger)
        return DispenseWorkflow(create_cabinets(self.logger, faults, store, auth), auth)

    def apply(self, kind, version, items):
        apply_config(self.writer, 'CAB1', dict(config_type=kind, version=version, items=items))

    def test_badge_identity_and_session_revocation_are_scoped_and_survive_restart(self):
        web = dict(user_id='WEB', role='IT_ADMIN', badge_id=None)
        self.apply('AUTHORIZED_USERS', 2, [web, nurse()])
        for badge in ('STAFF-7', 'TEST-NURSE-001', 'WEB'):
            with self.assertRaises(PermissionError):
                self.flow.login(badge)
        self.assertEqual(self.flow.login('RELIEF-BADGE'), 'STAFF-7')
        self.apply('AUTHORIZED_USERS', 3, [nurse('NEW-BADGE')])
        with self.assertRaises(PermissionError):
            self.flow.begin(1)
        self.flow.select('CAB2')
        self.assertEqual(self.flow.login('TEST-NURSE-001'), 'TEST-NURSE-001')
        flow = self.start()
        self.assertEqual(flow.login('NEW-BADGE'), 'STAFF-7')
        self.apply('AUTHORIZED_USERS', 4, [])
        with self.assertRaises(PermissionError):
            flow.begin(1)

    def test_full_formulary_preserves_physical_counts_and_allows_empty_cache(self):
        self.apply('MEDICATIONS', 1, [medication(), medication('B', 'B', 3, 2)])
        self.assertEqual(self.flow.medication_options(), (('B', 'B'), ('DEMO-ACET', 'Renamed')))
        self.assertEqual(self.flow.snapshot()['stock'], 40)
        self.assertEqual(self.flow.snapshot()['par_min'], 4)
        self.flow.login('TEST-NURSE-001')
        with self.assertRaises(ValueError):
            self.flow.begin(2)
        self.flow.select_medication('B')
        self.assertEqual(self.flow.snapshot()['stock'], 0)
        self.apply('MEDICATIONS', 2, [])
        self.assertIsNone(self.flow.snapshot()['medication_id'])
        with self.assertRaises(ValueError):
            self.flow.begin(1)
        self.assertEqual(self.start().medication_options(), ())
        self.apply('MEDICATIONS', 3, [medication()])
        flow = self.start()
        self.assertEqual((flow.snapshot()['medication'], flow.snapshot()['stock']), ('Renamed', 40))
        flow.select('CAB2')
        self.assertEqual(len(flow.medication_options()), 3)

    def test_updates_check_active_drawer_access_and_confirmed_movements(self):
        self.flow.login('TEST-NURSE-001')
        transaction = self.flow.begin(2)['transaction_id']
        self.apply('MEDICATIONS', 1, [medication(limit=1)])
        with self.assertRaises(ValueError):
            self.flow.open_drawer()
        self.apply('MEDICATIONS', 2, [medication(limit=2)])
        self.flow.open_drawer()
        self.flow.close_drawer()
        self.apply('MEDICATIONS', 3, [])
        with self.assertRaises(ValueError):
            self.flow.confirm(2)
        self.assertEqual(self.flow.snapshot()['stock'], 40)
        self.flow.cancel()
        restarted = self.start()
        restarted.service.reconcile(transaction, 39, user_id='TEST-PHARMACIST-001', reason='Verified count')
        self.apply('MEDICATIONS', 4, [medication()])
        self.assertEqual(restarted.snapshot()['stock'], 39)

    def test_bad_updates_roll_back_and_duplicate_versions_cannot_overwrite(self):
        self.apply('MEDICATIONS', 2, [medication()])
        for version, items in ((2, [medication(name='Conflict')]), (1, []),
                               (True, []), (3, [medication('NEW'), medication(limit=True)]),
                               (3, [medication(), medication()])):
            with self.subTest(version=version, items=items), self.assertRaises(ValueError):
                self.apply('MEDICATIONS', version, items)
        self.apply('MEDICATIONS', 2, [medication()])
        self.assertEqual(config_version(self.writer, 'CAB1', 'MEDICATIONS'), 2)
        self.assertEqual(self.flow.medication_options(), (('DEMO-ACET', 'Renamed'),))
        self.assertIsNone(self.writer.execute("SELECT 1 FROM inventory WHERE medication_id='NEW'").fetchone())
        for users in ([nurse(), dict(nurse(), user_id='OTHER')], [nurse(role='unknown')]):
            with self.assertRaises(ValueError):
                self.apply('AUTHORIZED_USERS', 1, users)
        self.assertIsNone(config_items(self.writer, 'CAB1', 'AUTHORIZED_USERS'))
        self.writer.execute("""CREATE TRIGGER reject_version BEFORE UPDATE ON hms_config
                            BEGIN SELECT RAISE(ABORT, 'disk failure'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.apply('MEDICATIONS', 3, [medication(name='Should roll back')])
        self.assertEqual(self.flow.snapshot()['medication'], 'Renamed')
