"""Cabinet-operation coordination and transaction lifecycle management.

TODO: Coordinate authorization, request validation, transaction intent, hardware
feedback, quantity confirmation, inventory/event completion, and failure recovery.
Depend on component interfaces; keep Tkinter, SQL, and network details elsewhere.
"""

"""ADC operating modes. Run demo.py for an example; no third-party packages needed."""

import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Protocol


EST = timezone(timedelta(hours=-5), "EST")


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


class DrawerHardware(Protocol):
    def lock_all(self) -> None:
        """Request all locks to engage; raise an exception if the request fails."""


@dataclass(frozen=True)
class AuditEntry:
    timestamp: datetime
    event: str
    previous: State
    current: State
    accepted: bool
    detail: str


class TransitionRejected(ValueError):
    """An event is invalid in this mode, or its authorization guard failed."""


class HardwareSafetyError(RuntimeError):
    """The lock request failed. The controller remains in Fault mode."""


class CabinetStateMachine:
    """Single-threaded mode controller; call from one application event loop.

    Authentication, sensor checks and transaction handling belong to other
    components. Those components submit events after performing their checks.
    """

    _TRANSITIONS = {
        (State.SELF_TEST, Event.SELF_TEST_PASSED): State.NORMAL,
        (State.SELF_TEST, Event.SELF_TEST_FAILED): State.FAULT,
        (State.NORMAL, Event.REQUEST_MAINTENANCE): State.MAINTENANCE,
        (State.FAULT, Event.REQUEST_MAINTENANCE): State.MAINTENANCE,
        (State.MAINTENANCE, Event.MAINTENANCE_COMPLETED): State.SELF_TEST,
    }

    def __init__(self, hardware: DrawerHardware, logger: logging.Logger):
        self.logger = logger
        self._hardware = hardware
        self._state = State.SELF_TEST
        self._audit: list[AuditEntry] = []
        self._record("startup", self.state, True, "Startup requires self-test")
        self._lock_all()

    @property
    def state(self) -> State:
        return self._state

    @property
    def dispensing_allowed(self) -> bool:
        """Mode-level permission only; user, stock and quantity checks still apply."""
        return self.state is State.NORMAL 
        # Later we need to define what states allow dispensing, maybe need to look more or add more states/conditions

    @property
    def audit(self) -> tuple[AuditEntry, ...]: # Tuple is used to make it immutable, so that the caller cannot modify the internal list of audit entries.
        return tuple(self._audit)

    def handle(
        self,
        event: Event,
        *,
        maintenance_authorized: bool = False,
        detail: str = "",
    ) -> State:
        """Handle one event and return the new state.

        Only trusted authentication code should set maintenance_authorized.
        SELF_TEST_PASSED must come from completed hardware/safety checks.
        MAINTENANCE_COMPLETED means work is finished, not that safety is proven:
        a fresh self-test is required before dispensing can resume.
        """
        if not isinstance(event, Event):
            raise TypeError("event must be an Event")

        previous = self.state
        if event is Event.CRITICAL_FAULT:
            target = State.FAULT
        else:
            target = self._TRANSITIONS.get((previous, event))

        if target is None:
            self._reject(event, f"{event.value} is invalid in {previous.value}")

        if event in (Event.REQUEST_MAINTENANCE, Event.MAINTENANCE_COMPLETED):
            if not maintenance_authorized:
                self._reject(event, "Maintenance permission is required")

        self._state = target
        self._record(event.value, previous, True, detail)

        # Disable dispensing before requesting locks. If hardware fails, remain
        # in Fault and propagate an error rather than claiming locks are secure.
        if target is not State.NORMAL:
            self._lock_all()
        return self.state

    def _reject(self, event: Event, reason: str) -> None:
        self._record(event.value, self.state, False, reason)
        raise TransitionRejected(reason)

    def _lock_all(self) -> None:
        try:
            self._hardware.lock_all()
        except Exception as exc:
            previous = self.state
            self._state = State.FAULT``
            self._record("lock_request_failed", previous, False, str(exc))
            raise HardwareSafetyError("Unable to request all locks; ADC is in Fault") from exc

    def _record(self, event: str, previous: State, accepted: bool, detail: str) -> None:
        entry = AuditEntry(datetime.now(EST), event, previous, self.state, accepted, detail)
        self._audit.append(entry)
        message = (
            f"{entry.event} | {entry.previous.value} -> {entry.current.value} | "
            f"accepted={entry.accepted} | detail={entry.detail!r}"
        )
        if event == "lock_request_failed" or (
            accepted and event in (Event.CRITICAL_FAULT.value, Event.SELF_TEST_FAILED.value)
        ):
            self.logger.error(message)
        elif not accepted:
            self.logger.warning(message)
        else:
            self.logger.info(message)
