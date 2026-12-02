"""Exercise real Tk selector callbacks with a hidden window and temporary data."""

from contextlib import ExitStack, closing, redirect_stdout
from io import StringIO
import logging
from pathlib import Path
from tempfile import TemporaryDirectory
import tkinter as tk
import unittest
from unittest.mock import Mock, patch

from adc.app import create_cabinets
from adc.authorization import authorization
from adc.hms_config import apply_config
from adc.storage import FaultStore, InventoryStore
from adc.ui import DispensingWindow
from adc.workflow import DispenseWorkflow


class SelectorUITests(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as exc:
            self.skipTest(f'Tk display unavailable: {exc}')
        self.root.withdraw()
        self.addCleanup(self.root.destroy)
        stack = self.enterContext(ExitStack())
        stack.enter_context(redirect_stdout(StringIO()))
        directory = Path(stack.enter_context(TemporaryDirectory()))
        self.inventory = stack.enter_context(closing(InventoryStore(directory / 'inventory.sqlite3')))
        faults = stack.enter_context(closing(FaultStore(directory / 'faults.sqlite3')))
        logger = Mock(spec=logging.Logger)
        auth = authorization(logger)
        self.flow = DispenseWorkflow(create_cabinets(logger, faults, self.inventory, auth), auth)
        self.hms_status = {}
        self.window = DispensingWindow(self.root, self.flow, hms_status=self.hms_status)
        self.root.update_idletasks()

    def login(self):
        self.window.badge.set('TEST-NURSE-001')
        self.window.login_button.invoke()
        self.assertEqual(self.flow.user_id, 'TEST-NURSE-001')

    def test_connection_status_refreshes_and_follows_selected_cabinet(self):
        self.hms_status['CAB1'] = 'HMS connected; last acknowledgement at 12:00:00'
        self.hms_status['CAB2'] = 'HMS connecting/retrying; awaiting acknowledgement'
        self.window._refresh()
        self.assertEqual(self.window.connection.get(), self.hms_status['CAB1'])
        self.hms_status['CAB1'] = 'HMS disconnected; retrying — records retained locally'
        self.window._refresh()
        self.assertEqual(self.window.connection.get(), self.hms_status['CAB1'])
        self.window.cabinet.set('CAB2')
        self.window._select_cabinet()
        self.assertEqual(self.window.connection.get(), self.hms_status['CAB2'])

    def test_medication_selector_keeps_session_and_dispenses_selected_stock(self):
        self.login()
        self.window.medication.set('Ibuprofen')
        self.window._select()
        self.assertEqual(self.flow.snapshot()['medication_id'], 'DEMO-IBU')
        self.assertEqual(self.flow.user_id, 'TEST-NURSE-001')
        self.window.quantity.set('2')
        self.window.begin_button.invoke()
        self.window.open_button.invoke()
        self.window.close_button.invoke()
        self.window.actual.set('2')
        self.window.confirm_button.invoke()
        result = self.flow.snapshot()['result']
        self.assertEqual((result.cabinet_id, result.medication_id, result.quantity_after),
                         ('CAB1', 'DEMO-IBU', 28))
        self.assertIn('Ibuprofen', self.window.receipt.get())
        self.assertEqual(self.inventory.get('CAB1', 'DEMO-ACET').quantity, 40)

    def test_cabinet_selector_signs_out_and_requires_new_login(self):
        self.login()
        self.window.cabinet.set('CAB2')
        self.window._select_cabinet()
        self.assertEqual(self.flow.cabinet_id, 'CAB2')
        self.assertIsNone(self.flow.user_id)
        self.assertEqual(str(self.window.begin_button['state']), 'disabled')
        self.assertEqual(str(self.window.login_button['state']), 'normal')
        self.assertEqual(tuple(self.window.selector['values']), ('Acetaminophen', 'Ibuprofen', 'Vitamin C'))
        self.login()
        self.assertEqual(str(self.window.begin_button['state']), 'normal')

    def test_active_request_disables_both_selectors_and_resets_rejected_selection(self):
        self.login()
        self.window.begin_button.invoke()
        self.assertEqual(str(self.window.selector['state']), 'disabled')
        self.assertEqual(str(self.window.cabinet_selector['state']), 'disabled')
        self.window.cabinet.set('CAB3')
        self.window._select_cabinet()
        self.assertEqual(self.window.cabinet.get(), 'CAB1')
        self.window.medication.set('Vitamin C')
        self.window._select()
        self.assertEqual(self.window.medication.get(), 'Acetaminophen')
        self.assertEqual(self.flow.snapshot()['medication_id'], 'DEMO-ACET')

    def test_controls_fit_window(self):
        self.assertLessEqual(self.window.message_label.winfo_y() + self.window.message_label.winfo_height(),
                             self.root.winfo_height())

    def apply_role(self, role, version=1):
        apply_config(self.inventory._db, 'CAB1', {
            'config_type': 'AUTHORIZED_USERS', 'version': version,
            'items': [dict(user_id='STAFF', badge_id='BADGE', role=role)],
        })

    def test_each_role_gets_its_views_and_controls_fit(self):
        expected = {
            'NURSE': ['Dispense medication'],
            'CHARGE_NURSE': ['Dispense medication'],
            'PHARMACIST': ['Dispense / Restock', 'Inventory & reconciliation'],
            'PHARMACY_TECHNICIAN': ['Restock medication', 'Inventory & reconciliation'],
            'MAINTENANCE_TECHNICIAN': ['Maintenance & diagnostics'],
        }
        for version, (role, titles) in enumerate(expected.items(), 1):
            with self.subTest(role=role):
                self.apply_role(role, version)
                self.window.badge.set('BADGE')
                self.window.login_button.invoke()
                self.assertEqual(self.flow.user_id, 'STAFF')
                self.assertEqual([self.window.tabs.tab(tab, 'text') for tab in self.window.tabs.tabs()], titles)
                self.assertEqual(str(self.window.begin_button['state']),
                                 'disabled' if role == 'MAINTENANCE_TECHNICIAN' else 'normal')
                for tab in self.window.tabs.tabs():
                    self.window.tabs.select(tab)
                    self.root.update_idletasks()
                    self.test_controls_fit_window()
                self.window.logout_button.invoke()
                self.assertEqual(self.window.tabs.tabs(), ())

    def test_pharmacy_technician_can_restock_above_dispense_limit(self):
        self.apply_role('PHARMACY_TECHNICIAN')
        self.window.badge.set('BADGE')
        self.window.login_button.invoke()
        self.window.quantity.set('12')
        self.window.begin_button.invoke()
        self.assertEqual(self.flow.request['operation'], 'RESTOCK')
        self.assertEqual(str(self.window.operation_selector['state']), 'disabled')
        self.window.open_button.invoke()
        self.window.close_button.invoke()
        self.window.actual.set('12')
        self.window.confirm_button.invoke()
        self.assertEqual(self.flow.snapshot()['stock'], 52)
        self.assertIn('added', self.window.receipt.get())

    def test_live_role_changes_replace_views_and_revoked_access_can_sign_out(self):
        self.apply_role('NURSE')
        self.window.badge.set('BADGE')
        self.window.login_button.invoke()
        self.apply_role('MAINTENANCE_TECHNICIAN', 2)
        self.window._refresh()
        self.assertEqual([self.window.tabs.tab(tab, 'text') for tab in self.window.tabs.tabs()],
                         ['Maintenance & diagnostics'])
        self.assertEqual(str(self.window.begin_button['state']), 'disabled')
        self.window.maintenance_button.invoke()
        self.assertEqual(self.flow.snapshot()['mode'], 'MAINTENANCE')
        self.window.recover_button.invoke()
        self.assertEqual(self.flow.snapshot()['mode'], 'NORMAL')
        self.apply_role('IT_ADMIN', 3)
        self.window._refresh()
        self.assertEqual(self.window.tabs.tabs(), ())
        self.assertEqual(str(self.window.maintenance_button['state']), 'disabled')
        self.window.logout_button.invoke()
        self.assertIsNone(self.flow.user_id)

    def test_gui_can_reconcile_cancelled_access_then_complete_maintenance_recovery(self):
        self.login()
        self.window.begin_button.invoke()
        self.window.open_button.invoke()
        self.window.close_button.invoke()
        with patch('adc.ui.messagebox.askyesno', return_value=True):
            self.window.cancel_button.invoke()
        self.window.logout_button.invoke()
        self.window.badge.set('TEST-PHARMACIST-001')
        self.window.login_button.invoke()
        self.window.tabs.select(self.window.inventory_page)
        self.assertTrue(self.window.reconciliation_id.get())
        self.window.reconciliation_count.set('39')
        self.window.reconciliation_reason.set('Count verified at cabinet')
        self.window.reconcile_button.invoke()
        self.assertEqual(self.flow.snapshot()['stock'], 39)
        self.assertFalse(self.flow.snapshot()['unresolved'])
        self.assertEqual(self.flow.snapshot()['mode'], 'FAULT')
        self.window.logout_button.invoke()
        self.window.badge.set('TEST-TECHNICIAN-001')
        self.window.login_button.invoke()
        self.window.recover_button.invoke()
        self.assertEqual(self.flow.snapshot()['mode'], 'NORMAL')

    def test_role_change_during_access_keeps_cancellation_available(self):
        self.apply_role('NURSE')
        self.window.badge.set('BADGE')
        self.window.login_button.invoke()
        self.window.begin_button.invoke()
        self.apply_role('PHARMACY_TECHNICIAN', 2)
        self.window._refresh()
        self.assertEqual(str(self.window.open_button['state']), 'disabled')
        self.assertEqual(str(self.window.cancel_button['state']), 'normal')
        self.window.close_button.invoke()
        with patch('adc.ui.messagebox.askyesno', return_value=True):
            self.window.cancel_button.invoke()
        self.assertEqual(self.window.operation.get(), 'RESTOCK')
        self.assertEqual(str(self.window.operation_selector['state']), 'readonly')
        self.assertEqual(str(self.window.logout_button['state']), 'normal')
