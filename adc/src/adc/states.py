"""Operational modes, transaction states, and permitted state transitions.

TODO: Define Normal, Maintenance, and Fault modes separately from transaction
states. Describe valid transitions and their guards using the requirement issues.
"""

from enum import Enum


class State(Enum):
    FAULT = 0,
    SELF_TEST = 1,
    NORMAL = 2,
    MAINTENANCE = 3


class Event(Enum):
    SELF_TEST_FAILED = 0,
    SELF_TEST_PASSED = 1,
    REQUEST_MAINTENANCE = 2,
    MAINTENANCE_COMPLETED = 3,
    CRITICAL_FAULT = 4


class FaultType(Enum):
    """Specific fault codes recorded alongside a fault event."""

    DRAWER_OPEN_TIMEOUT = 0,
    LOCK_REQUEST_FAILED = 1,
    LOCK_RESPONSE_TIMEOUT = 2,
    HARDWARE_FEEDBACK_MISSING = 3,
    HARDWARE_FEEDBACK_CONFLICT = 4,
    SELF_TEST_FAILED = 5,
    STORAGE_FAULT = 6,
    CRITICAL_HAZARD = 7
    UNLOCK_FAILED = 8
    UNEXPECTED_UNLOCK = 9
    INVENTORY_FAULT = 10

    def severity(self):
        return FAULT_SEVERITY[self]

FAULT_SEVERITY = {
    FaultType.DRAWER_OPEN_TIMEOUT: 'warning',
    FaultType.LOCK_REQUEST_FAILED: 'error',
    FaultType.LOCK_RESPONSE_TIMEOUT: 'error',
    FaultType.HARDWARE_FEEDBACK_MISSING: 'error',
    FaultType.HARDWARE_FEEDBACK_CONFLICT: 'error',
    FaultType.SELF_TEST_FAILED: 'error',
    FaultType.STORAGE_FAULT: 'error',
    FaultType.CRITICAL_HAZARD: 'critical',
    FaultType.UNLOCK_FAILED: 'error',
    FaultType.UNEXPECTED_UNLOCK: 'warning',
    FaultType.INVENTORY_FAULT: 'error'
}