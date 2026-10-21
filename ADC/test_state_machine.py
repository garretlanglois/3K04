import unittest
from unittest.mock import Mock
from logging import Logger

from state_machine import (
    CabinetStateMachine, Event, HardwareSafetyError, State, TransitionRejected,
)


class FakeHardware:
    def __init__(self):
        self.lock_calls = 0
        self.fail = False

    def lock_all(self):
        self.lock_calls += 1
        if self.fail:
            raise OSError("Actuator unavailable")


class StateMachineTests(unittest.TestCase):
    def setUp(self):
        self.hardware = FakeHardware()
        self.logger = Mock(spec=Logger)
        self.machine = CabinetStateMachine(self.hardware, self.logger)

    def test_startup_blocks_dispensing_and_requests_locks(self):
        self.assertEqual(self.machine.state, State.SELF_TEST)
        self.assertFalse(self.machine.dispensing_allowed)
        self.logger.info.assert_called_once()
        self.assertEqual(self.hardware.lock_calls, 1)

    def test_successful_self_test_enables_normal_operation(self):
        self.machine.handle(Event.SELF_TEST_PASSED)
        self.assertTrue(self.machine.dispensing_allowed)

    def test_failed_self_test_cannot_be_bypassed(self):
        self.machine.handle(Event.SELF_TEST_FAILED)
        self.logger.error.assert_called_once()
        with self.assertRaises(TransitionRejected):
            self.machine.handle(Event.SELF_TEST_PASSED)
        self.assertEqual(self.machine.state, State.FAULT)
        self.assertFalse(self.machine.dispensing_allowed)

    def test_unauthorized_maintenance_is_rejected_and_logged(self):
        self.machine.handle(Event.SELF_TEST_PASSED)
        with self.assertRaises(TransitionRejected):
            self.machine.handle(Event.REQUEST_MAINTENANCE)
        self.assertEqual(self.machine.state, State.NORMAL)
        self.assertFalse(self.machine.audit[-1].accepted)
        self.logger.warning.assert_called_once()

    def test_maintenance_completion_requires_permission(self):
        self.machine.handle(Event.CRITICAL_FAULT)
        self.machine.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
        with self.assertRaises(TransitionRejected):
            self.machine.handle(Event.MAINTENANCE_COMPLETED)
        self.assertEqual(self.machine.state, State.MAINTENANCE)

    def test_repair_requires_new_self_test(self):
        self.machine.handle(Event.CRITICAL_FAULT)
        self.machine.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
        self.machine.handle(Event.MAINTENANCE_COMPLETED, maintenance_authorized=True)
        self.assertEqual(self.machine.state, State.SELF_TEST)
        self.assertFalse(self.machine.dispensing_allowed)
        self.machine.handle(Event.SELF_TEST_PASSED)
        self.assertTrue(self.machine.dispensing_allowed)

    def test_critical_fault_from_every_mode_blocks_dispensing_and_locks(self):
        for initial in State:
            with self.subTest(initial=initial):
                hardware = FakeHardware()
                machine = CabinetStateMachine(hardware, self.logger)
                if initial is State.NORMAL:
                    machine.handle(Event.SELF_TEST_PASSED)
                elif initial in (State.FAULT, State.MAINTENANCE):
                    machine.handle(Event.CRITICAL_FAULT)
                    if initial is State.MAINTENANCE:
                        machine.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
                calls = hardware.lock_calls
                machine.handle(Event.CRITICAL_FAULT)
                self.assertEqual(machine.state, State.FAULT)
                self.assertFalse(machine.dispensing_allowed)
                self.assertEqual(hardware.lock_calls, calls + 1)

    def test_lock_failure_leaves_fault_and_surfaces_error(self):
        self.machine.handle(Event.SELF_TEST_PASSED)
        self.hardware.fail = True
        with self.assertRaises(HardwareSafetyError):
            self.machine.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
        self.assertEqual(self.machine.state, State.FAULT)
        self.assertFalse(self.machine.dispensing_allowed)


if __name__ == "__main__":
    unittest.main()
