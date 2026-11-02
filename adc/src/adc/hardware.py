"""Cabinet hardware interface and simulated hardware adapter.

TODO: Define drawer/lock commands and observed feedback, then implement a simulator
with explicit drawer controls and fault injection. Keep commanded and observed
states distinct so a command is never mistaken for confirmed physical success.
"""

import time
import logging

class Drawer(): # Class to simulate drawer status
    OPEN_TIMEOUT_SECONDS = 60

    def __init__(self):
        self._locked = False
        self._opened = False
        self._opened_at: float | None = None
        # Failure flags change simulator behaviour until explicitly cleared.
        self.lock_failure = False
        self.unlock_failure = False
        self.sensor_failed = False
        self.startup_error = False
        self.critical_hazard = False
        self.feedback_conflict = False
        self.lock_response_delay = 0.0
        self.unlock_response_delay = 0.0
        self.command_target = None
        self.command_started = None
        self.access_observed = False

    def lock(self):
        if not self._opened:
            self._command(True)
        else:
            raise RuntimeError("Cannot lock an open drawer, please close drawer first")

    def simulate_lock_failure(self, enabled=True):
        """Make subsequent lock commands fail to change observed feedback."""
        self.lock_failure = enabled

    def simulate_unlock_failure(self, enabled=True):
        """Make subsequent unlock commands fail to change observed feedback."""
        self.unlock_failure = enabled

    def unlock(self):
        self._command(False)

    def _command(self, locked):
        self.command_target = locked
        self.command_started = time.monotonic()
        self._update_feedback()

    def _update_feedback(self):
        if self.command_target is None:
            return
        target = self.command_target
        failed = self.lock_failure if target else self.unlock_failure
        delay = self.lock_response_delay if target else self.unlock_response_delay
        if not failed and time.monotonic() - self.command_started >= delay:
            self._locked = target

    def simulate_unexpected_unlock(self):
        """Change feedback without an authorized unlock command."""
        self.command_target = None
        self.command_started = None
        self._locked = False

    def open(self):
        if not self._opened:
            if self._locked:
                raise RuntimeError("Cannot open a locked drawer")
            else:
                self._opened = True
                self.access_observed = True
                self._opened_at = time.monotonic()
        else:
            raise RuntimeError("Drawer is already open")

    def close(self):
        if self._opened:
            self._opened = False
            self._opened_at = None
        else:
            raise RuntimeError("Drawer is already closed")

    @property
    def locked(self):
        self._update_feedback()
        return self._locked

    @property
    def isOpen(self):
        return self._opened

    @property
    def open_duration_seconds(self) -> float:
        """Return how long the drawer has been open, or zero if closed."""
        if self._opened_at is None:
            return 0.0
        return time.monotonic() - self._opened_at

    @property
    def is_open_too_long(self) -> bool:
        """Return whether the open drawer has reached its 60-second timeout."""
        return self.open_duration_seconds >= self.OPEN_TIMEOUT_SECONDS


class SimulatedDrawers:
    """Provide the controller's lock interface using one simulated drawer."""

    def __init__(self, logger: logging.Logger):
        self.logger = logger
        self.drawers = []

    def add_drawer(self, drawer: Drawer):
        self.drawers.append(drawer)
        self.logger.info("Hardware: simulated drawer added")

    def lock_all(self) -> None:
        for drawer in self.drawers:
            drawer.lock()
            if drawer.sensor_failed:
                raise RuntimeError('Lock command issued, but sensor feedback is unavailable')
            if drawer.feedback_conflict:
                raise RuntimeError('Lock command issued, but sensor feedback is contradictory')
            if not drawer.locked and drawer.lock_failure:
                raise RuntimeError('Lock command failed: drawer still unlocked')
        self.logger.info("Hardware: simulated lock commands issued")
