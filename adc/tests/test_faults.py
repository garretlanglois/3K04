"""Placeholder tests for fault detection, operating modes, and securing drawers.

TODO: Cover missing/conflicting hardware feedback, open-drawer timeouts, critical
hazards, mode restrictions, and the conditions needed to recover to Normal.
"""

import io
import logging
import unittest
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

from adc.controller import CabinetStateMachine, TransitionRejected
from adc.hardware import Drawer, SimulatedDrawers
from adc.states import Event, FaultType, State


class SimulatedFaultTests(unittest.TestCase):
    def setUp(self):
        capture = redirect_stdout(io.StringIO())
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)
        self.logger = Mock(spec=logging.Logger)
        self.drawer = Drawer()
        self.hardware = SimulatedDrawers(self.logger)
        self.hardware.add_drawer(self.drawer)

    def cabinet(self):
        return CabinetStateMachine(self.hardware, self.logger)

    def test_failed_unlock_aborts_and_records_mechanical_fault(self):
        cabinet = self.cabinet()
        cabinet.run_self_test()
        self.drawer.simulate_unlock_failure()
        self.assertFalse(cabinet.start_simulated_dispense(authorized=True))
        self.assertTrue(self.drawer.locked)
        self.assertFalse(self.drawer.isOpen)
        self.assertEqual(cabinet.dispense_status, 'ABORTED')
        self.assertIs(cabinet.state, State.FAULT)
        self.assertTrue(any(e.fault and e.fault.fault_type is FaultType.UNLOCK_FAILED
                            for e in cabinet.audit))
        self.logger.error.assert_called()

    def test_sensor_failure_during_access_aborts_without_claiming_completion(self):
        cabinet = self.cabinet()
        cabinet.run_self_test()
        self.assertTrue(cabinet.start_simulated_dispense(authorized=True))
        self.drawer.open()
        self.drawer.sensor_failed = True
        cabinet.check_hardware()
        self.assertEqual(cabinet.dispense_status, 'ABORTED_UNRESOLVED')
        self.assertIs(cabinet.state, State.FAULT)
        self.assertFalse(self.drawer.locked)
        original = cabinet.active_faults
        cabinet.check_hardware()
        self.assertEqual(cabinet.active_faults, original)
        self.drawer.sensor_failed = False
        cabinet.check_hardware()
        self.assertIs(cabinet.state, State.FAULT)

    def test_startup_error_blocks_normal_and_new_access(self):
        self.drawer.startup_error = True
        cabinet = self.cabinet()
        self.assertIs(cabinet.run_self_test(), State.FAULT)
        self.assertTrue(self.drawer.locked)
        self.assertFalse(cabinet.start_simulated_dispense(authorized=True))
        self.assertIn(FaultType.SELF_TEST_FAILED, [f.fault_type for f in cabinet.active_faults])

    def test_hazard_aborts_access_and_locks_closed_drawer(self):
        cabinet = self.cabinet()
        cabinet.run_self_test()
        cabinet.start_simulated_dispense(authorized=True)
        self.drawer.critical_hazard = True
        cabinet.check_hardware()
        self.assertTrue(self.drawer.locked)
        self.assertEqual(cabinet.dispense_status, 'ABORTED_UNRESOLVED')
        self.assertIs(cabinet.state, State.FAULT)
        self.assertIn(FaultType.CRITICAL_HAZARD, [f.fault_type for f in cabinet.active_faults])

    def test_hazard_with_open_drawer_does_not_fabricate_lock_success(self):
        cabinet = self.cabinet()
        cabinet.run_self_test()
        cabinet.start_simulated_dispense(authorized=True)
        self.drawer.open()
        self.drawer.critical_hazard = True
        cabinet.check_hardware()
        self.assertTrue(self.drawer.isOpen)
        self.assertFalse(self.drawer.locked)
        self.assertIs(cabinet.state, State.FAULT)

    def test_authorization_and_mode_checks_prevent_unlock(self):
        cabinet = self.cabinet()
        self.assertFalse(cabinet.start_simulated_dispense(authorized=True))
        cabinet.run_self_test()
        self.assertFalse(cabinet.start_simulated_dispense())
        self.assertTrue(self.drawer.locked)

    def test_cleared_unlock_failure_requires_authorized_recovery(self):
        cabinet = self.cabinet()
        cabinet.run_self_test()
        self.drawer.simulate_unlock_failure()
        cabinet.start_simulated_dispense(authorized=True)
        cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
        with self.assertRaises(TransitionRejected):
            cabinet.handle(Event.MAINTENANCE_COMPLETED, maintenance_authorized=True)
        self.drawer.simulate_unlock_failure(False)
        with self.assertRaises(TransitionRejected):
            cabinet.handle(Event.MAINTENANCE_COMPLETED)
        cabinet.handle(Event.MAINTENANCE_COMPLETED, maintenance_authorized=True)
        self.assertIs(cabinet.run_self_test(), State.NORMAL)

    def test_direct_pass_event_cannot_bypass_startup_failure(self):
        self.drawer.startup_error = True
        cabinet = self.cabinet()
        with self.assertRaises(TransitionRejected):
            cabinet.handle(Event.SELF_TEST_PASSED)

    def test_lock_failure_flag_affects_the_next_lock_command(self):
        self.drawer.unlock()
        self.drawer.simulate_lock_failure()
        cabinet = self.cabinet()
        self.assertIs(cabinet.state, State.FAULT)
        self.assertFalse(self.drawer.locked)

    def test_demo_commands_show_fault_for_each_simulated_condition(self):
        from adc.fault_demo import main
        for scenario in ('unlock', 'sensor', 'startup', 'hazard'):
            with self.subTest(scenario=scenario), patch('sys.argv', ['fault_demo', scenario]), patch(
                'adc.fault_demo.configure_logging', return_value=self.logger
            ), redirect_stdout(io.StringIO()) as output:
                main()
                self.assertIn('State: FAULT', output.getvalue())


if __name__ == '__main__':
    unittest.main()
