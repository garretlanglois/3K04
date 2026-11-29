"""Exercise real Tk selector callbacks with a hidden window and temporary data."""

from contextlib import ExitStack, closing, redirect_stdout
from io import StringIO
import logging
from pathlib import Path
from tempfile import TemporaryDirectory
import tkinter as tk
import unittest
from unittest.mock import Mock

from adc.app import create_cabinets
from adc.authorization import authorization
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
        self.window = DispensingWindow(self.root, self.flow)
        self.root.update_idletasks()

    def login(self):
        self.window.badge.set('TEST-NURSE-001')
        self.window.login_button.invoke()
        self.assertEqual(self.flow.user_id, 'TEST-NURSE-001')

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
