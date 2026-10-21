import logging
import tempfile
import unittest
from pathlib import Path

from adc_logging import configure_logging
from state_machine import CabinetStateMachine, Event, HardwareSafetyError, TransitionRejected
from test_state_machine import FakeHardware


class LoggingTests(unittest.TestCase):
    def test_audit_events_persist_once_including_rejections_and_lock_failures(self):
        logger = logging.getLogger("adc")
        original_handlers = logger.handlers[:]
        original_level, original_propagate = logger.level, logger.propagate
        for handler in original_handlers:
            logger.removeHandler(handler)
        try:
            with tempfile.TemporaryDirectory() as directory:
                try:
                    self.assertIs(configure_logging(Path(directory)), logger)
                    self.assertEqual(len(logger.handlers), 1)
                    path = Path(logger.handlers[0].baseFilename)
                    hardware = FakeHardware()
                    cabinet = CabinetStateMachine(hardware, logger)
                    self.assertIs(cabinet.logger, logger)
                    cabinet.handle(Event.SELF_TEST_PASSED)
                    with self.assertRaises(TransitionRejected):
                        cabinet.handle(Event.REQUEST_MAINTENANCE)
                    hardware.fail = True
                    with self.assertRaises(HardwareSafetyError):
                        cabinet.handle(Event.CRITICAL_FAULT, detail="Sensor fault\nextra line")

                    lines = path.read_text(encoding="utf-8").splitlines()
                    self.assertEqual(len(lines), len(cabinet.audit))
                    self.assertEqual(
                        [line.split(" | ")[1] for line in lines],
                        ["INFO", "INFO", "WARNING", "ERROR", "ERROR"],
                    )
                    for entry, line in zip(cabinet.audit, lines):
                        self.assertIn(f"| {entry.event} |", line)
                        self.assertIn(f"{entry.previous.value} -> {entry.current.value}", line)
                        self.assertIn(f"accepted={entry.accepted}", line)
                        self.assertIn(f"detail={entry.detail!r}", line)
                finally:
                    for handler in logger.handlers[:]:
                        logger.removeHandler(handler)
                        handler.close()
        finally:
            for handler in original_handlers:
                logger.addHandler(handler)
            logger.setLevel(original_level)
            logger.propagate = original_propagate


if __name__ == "__main__":
    unittest.main()
