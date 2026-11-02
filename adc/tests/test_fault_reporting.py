import io
import logging
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from adc.communication import deliver_pending
from adc.controller import CabinetStateMachine
from adc.hardware import Drawer, SimulatedDrawers
from adc.states import Event, FaultType, State
from adc.storage import FaultStore, InventoryStore


class FaultReportingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'faults.sqlite3'
        self.store = FaultStore(self.path)
        self.addCleanup(lambda: self.store.close())
        self.output = io.StringIO()
        capture = redirect_stdout(self.output)
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)
        self.logger = Mock(spec=logging.Logger)
        self.hardware = SimulatedDrawers(self.logger)
        self.drawer = Drawer()
        self.hardware.add_drawer(self.drawer)
        self.cabinet = CabinetStateMachine(self.hardware, self.logger, store=self.store)
        self.cabinet.handle(Event.SELF_TEST_PASSED)

    def timeout(self):
        self.drawer.unlock()
        with patch('adc.hardware.time.monotonic', return_value=100):
            self.drawer.open()
        with patch('adc.hardware.time.monotonic', return_value=160):
            self.cabinet.check_drawer_open_state()

    def test_timeout_reports_once_and_keeps_monitoring_with_unsecured_drawer(self):
        self.timeout()
        self.assertIs(self.cabinet.state, State.FAULT)
        self.assertFalse(self.cabinet.dispensing_allowed)
        self.assertFalse(self.drawer.locked)
        fault = next(f for f in self.cabinet.active_faults
                     if f.fault_type is FaultType.DRAWER_OPEN_TIMEOUT)
        count = len(self.cabinet.audit)
        with patch('adc.hardware.time.monotonic', return_value=180):
            self.cabinet.check_drawer_open_state()
        self.assertEqual(len(self.cabinet.audit), count)
        self.assertEqual(self.store.active('CAB1')[0], fault)
        self.assertIn(fault.detected_at.isoformat(), self.output.getvalue())
        self.assertIn('DRAWER_OPEN_TIMEOUT', self.output.getvalue())
        self.assertIn('UNSECURED', self.output.getvalue())
        self.assertEqual(self.output.getvalue().count('DRAWER_OPEN_TIMEOUT'), 1)
        self.assertTrue(any(e.fault == fault for e in self.cabinet.audit))

    def test_restart_restores_original_faults_and_pending_event_ids(self):
        self.timeout()
        original = self.store.pending()
        self.store.close()
        self.store = FaultStore(self.path)
        hardware = SimulatedDrawers(self.logger)
        hardware.add_drawer(Drawer())
        restarted = CabinetStateMachine(hardware, self.logger, store=self.store)
        self.assertIs(restarted.state, State.FAULT)
        self.assertEqual(restarted.active_faults, original)
        self.assertEqual(self.store.pending(), original)

    def test_delivery_requires_exact_ack_and_retains_events_on_connection_failure(self):
        self.timeout()
        original = self.store.pending()
        sender = Mock()
        sender.send_fault.return_value = None
        self.assertEqual(deliver_pending(self.store, sender), 0)
        sender.send_fault.return_value = 'wrong-event-id'
        self.assertEqual(deliver_pending(self.store, sender), 0)
        sender.send_fault.side_effect = OSError('offline')
        self.assertEqual(deliver_pending(self.store, sender), 0)
        self.assertEqual(self.store.pending(), original)
        sender.send_fault.side_effect = lambda fault: fault.event_id
        self.assertEqual(deliver_pending(self.store, sender), len(original))
        self.assertEqual(self.store.pending(), ())
        self.assertEqual(self.store.active('CAB1'), original)

    def test_resolution_does_not_discard_pending_delivery(self):
        self.timeout()
        original = self.store.pending()
        self.drawer.close()
        self.cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
        self.cabinet.handle(Event.MAINTENANCE_COMPLETED, maintenance_authorized=True)
        self.assertEqual(self.cabinet.active_faults, ())
        self.assertEqual(self.store.active('CAB1'), ())
        self.assertEqual(self.store.pending(), original)

    def test_save_failure_is_visible_and_blocks_normal_operation(self):
        with patch.object(self.store, 'save', side_effect=OSError('disk unavailable')):
            self.timeout()
        self.assertIs(self.cabinet.state, State.FAULT)
        self.assertIn(FaultType.STORAGE_FAULT, [f.fault_type for f in self.cabinet.active_faults])
        self.assertIn('NOT saved or queued', self.output.getvalue())
        self.assertEqual(self.store.pending(), ())

    def test_acknowledgement_survives_restart_without_resolving_fault(self):
        self.timeout()
        sender = Mock()
        sender.send_fault.side_effect = lambda fault: fault.event_id
        deliver_pending(self.store, sender)
        original = self.store.active('CAB1')
        self.store.close()
        self.store = FaultStore(self.path)
        self.assertEqual(self.store.pending(), ())
        self.assertEqual(self.store.active('CAB1'), original)

    def test_package_entry_point_runs_monitoring_and_stops_cleanly(self):
        import runpy
        from adc import app
        inventory = InventoryStore(Path(self.temp.name) / 'inventory.sqlite3')
        with patch.dict('os.environ', {}, clear=True), patch('sys.argv', ['adc']), patch.object(
            app, 'InventoryStore', return_value=inventory
        ), patch.object(app, 'FaultStore', return_value=self.store), patch.object(
            app, 'configure_logging', return_value=self.logger
        ), patch.object(app.time, 'sleep', side_effect=KeyboardInterrupt) as sleep:
            runpy.run_module('adc', run_name='__main__')
        sleep.assert_called_once_with(0.1)
        self.assertIn('ADC state: NORMAL', self.output.getvalue())
        self.assertIn('ADC stopped.', self.output.getvalue())

    def test_gui_entry_point_delegates_and_closes_stores(self):
        from adc import app
        inventory = InventoryStore(Path(self.temp.name) / 'inventory.sqlite3')
        with patch.dict('os.environ', {}, clear=True), patch.object(
            app, 'InventoryStore', return_value=inventory
        ), patch.object(app, 'FaultStore', return_value=self.store), patch.object(
            app, 'configure_logging', return_value=self.logger
        ), patch('adc.ui.run_ui') as run_ui, patch.object(app.time, 'sleep') as sleep:
            app.main(['--gui'])
        run_ui.assert_called_once()
        self.assertEqual(len(run_ui.call_args.args[0]), 3)
        sleep.assert_not_called()
        import sqlite3
        with self.assertRaises(sqlite3.ProgrammingError):
            inventory.pending_events()


if __name__ == '__main__':
    unittest.main()
