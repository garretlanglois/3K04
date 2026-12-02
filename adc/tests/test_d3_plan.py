"""Reproduce the ADC test cases documented in Deliverable 3, section 3.2.

Run from the repository root: python adc/tests/test_d3_plan.py
Run one method from adc/tests: python -m unittest test_d3_plan.PlanUnitTests.test_T_ADC_04_lock_feedback_deadline -v
Only temporary databases and simulated/stubbed hardware and HMS are used.
"""

from contextlib import closing, redirect_stdout
from copy import deepcopy
from datetime import datetime, timezone
from io import StringIO
import json
import logging
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE_DIR = ROOT / "adc" / "test-plan"
sys.path[:0] = [str(ROOT / "adc" / "src"), str(ROOT / "adc" / "tests")]

from adc.authorization import authorization
from adc.app import create_cabinets
from adc.controller import CabinetStateMachine
from adc.hms_config import apply_config, config_items, config_version, create_config_table
from adc.hms_link import CabinetLink
from adc.models import InventoryRecord
from adc.states import FaultType, State
from adc.storage import FaultStore, InventoryStore
from adc.workflow import DispenseWorkflow


class PlanUnitTests(unittest.TestCase):
    """Six individual-module tests; callers and external collaborators are stubs."""

    def setUp(self):
        self.directory = Path(self.enterContext(TemporaryDirectory()))
        self.logger = Mock(spec=logging.Logger)
        self.enterContext(redirect_stdout(StringIO()))

    def stock(self, quantity=40, limit=5):
        path = self.directory / f"stock-{len(list(self.directory.iterdir()))}.db"
        store = self.enterContext(closing(InventoryStore(path)))
        store.register(InventoryRecord("DEMO-ACET", "Acetaminophen", "CAB1", quantity, limit))
        return store

    def test_T_ADC_01_cached_permissions(self):
        cache = Mock()
        cache.config_items.return_value = [
            dict(user_id="N1", badge_id="N1", role="NURSE"),
            dict(user_id="P1", badge_id="P1", role="PHARMACIST"),
            dict(user_id="T1", badge_id="T1", role="MAINTENANCE_TECHNICIAN"),
        ]
        auth = authorization(self.logger).for_cabinet(cache, "CAB1")
        decisions = {}
        for actor, operation, expected in (
            ("N1", "DISPENSE", True), ("N1", "RESTOCK", False),
            ("P1", "RESTOCK", True), ("T1", "DISPENSE", False),
            ("T1", "MAINTENANCE", True), ("UNKNOWN", "DISPENSE", False),
        ):
            with self.subTest(actor=actor, operation=operation):
                actual = auth.check_operation(actor, operation)
                self.assertEqual(actual, expected)
                decisions[f"{actor}/{operation}"] = actual
        cache.config_items.return_value = []
        self.assertFalse(auth.check_operation("N1", "DISPENSE"))
        self.observed = dict(decisions=decisions, after_revocation=False)

    def test_T_ADC_02_quantity_and_stock_boundaries(self):
        rejected = []
        for quantity in (0, -1, 1.5, 6):
            store = self.stock()
            with self.subTest(quantity=quantity), self.assertRaises(ValueError):
                store.begin_access("CAB1", "DEMO-ACET", quantity, "DISPENSE", "N1", "tx")
            self.assertEqual(store.open_requests("CAB1"), ())
            self.assertEqual(store.get("CAB1", "DEMO-ACET").quantity, 40)
            rejected.append(quantity)
        for stock, request in ((0, 1), (2, 3)):
            store = self.stock(stock)
            with self.subTest(stock=stock), self.assertRaises(ValueError):
                store.begin_access("CAB1", "DEMO-ACET", request, "DISPENSE", "N1", "tx")
            self.assertEqual(store.get("CAB1", "DEMO-ACET").quantity, stock)
            self.assertEqual(store.open_requests("CAB1"), ())
        accepted = []
        for stock, request in ((40, 5), (1, 1)):
            store = self.stock(stock)
            saved, created = store.begin_access("CAB1", "DEMO-ACET", request, "DISPENSE", "N1", "tx")
            self.assertTrue(created)
            self.assertEqual(saved["status"], "ACTIVE")
            self.assertEqual(store.get("CAB1", "DEMO-ACET").quantity, stock)
            accepted.append(dict(stock=stock, quantity=request, status=saved["status"]))
        self.observed = dict(rejected_quantities=rejected, insufficient_stock_rejected=True,
                             accepted=accepted, stock_unchanged_before_confirmation=True)

    def test_T_ADC_03_atomic_stock_and_idempotent_retry(self):
        store = self.stock()
        store.begin_access("CAB1", "DEMO-ACET", 2, "DISPENSE", "N1", "tx-03")
        first = store.change_quantity("CAB1", "DEMO-ACET", 2, operation="DISPENSE",
                                      user_id="N1", transaction_id="tx-03")
        retry = store.change_quantity("CAB1", "DEMO-ACET", 2, operation="DISPENSE",
                                      user_id="N1", transaction_id="tx-03")
        self.assertEqual(first, retry)
        self.assertEqual((first.quantity_before, first.quantity_after), (40, 38))
        self.assertEqual(store.get("CAB1", "DEMO-ACET").quantity, 38)
        self.assertEqual(store.pending_transactions(), (first,))
        self.assertEqual(store.request("tx-03")["status"], "COMPLETED")
        with self.assertRaises(ValueError):
            store.change_quantity("CAB1", "DEMO-ACET", 1, operation="DISPENSE",
                                  user_id="N1", transaction_id="tx-03")
        self.observed = dict(before=40, after=38, transaction_records=1,
                             request_status="COMPLETED", identical_retry_same_result=True,
                             conflicting_retry_rejected=True)

    def test_T_ADC_04_lock_feedback_deadline(self):
        drawer = SimpleNamespace(critical_hazard=False, startup_error=False, sensor_failed=False,
                                 feedback_conflict=False, isOpen=False, locked=True,
                                 command_target=None, command_started=None,
                                 is_open_too_long=False, lock_failure=False, unlock_failure=False)
        hardware = Mock(drawers=[drawer])
        controller = CabinetStateMachine(hardware, self.logger, cabinet_id="CAB1")
        self.assertIs(controller.run_self_test(), State.NORMAL)
        # Authorized access is still active while closure is waiting for lock feedback.
        controller._access_expected = True
        # Stub a closed drawer that has not acknowledged a lock requested at t=100.
        drawer.locked = False
        drawer.command_target, drawer.command_started = True, 100.0
        with patch("adc.controller.time.monotonic", return_value=100.999):
            self.assertIsNone(controller._hardware_problem())
        with patch("adc.controller.time.monotonic", return_value=101.0):
            controller.check_hardware()
        self.assertIs(controller.state, State.FAULT)
        self.assertFalse(controller.dispensing_allowed)
        self.assertIn(FaultType.LOCK_RESPONSE_TIMEOUT, {f.fault_type for f in controller.active_faults})
        hardware.lock_all.assert_called()
        self.observed = dict(before_deadline="no timeout", at_one_second="LOCK_RESPONSE_TIMEOUT",
                             state="FAULT", dispensing_allowed=False, lock_requested=True)

    def test_T_ADC_05_authorization_snapshot_atomicity(self):
        db = self.enterContext(closing(sqlite3.connect(self.directory / "config.db")))
        create_config_table(db)
        users = [dict(user_id="N1", badge_id="N1", role="NURSE")]
        def update(version, items):
            apply_config(db, "CAB1", dict(config_type="AUTHORIZED_USERS", version=version, items=items))
        update(1, users)
        update(2, [])
        with self.assertRaises(ValueError):
            update(1, users)
        with self.assertRaises(ValueError):
            update(3, users + [dict(user_id="T1", badge_id="T1", role="UNKNOWN")])
        db.execute("CREATE TRIGGER fail_save BEFORE UPDATE ON hms_config "
                   "BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            update(3, users)
        self.assertEqual(config_version(db, "CAB1", "AUTHORIZED_USERS"), 2)
        self.assertEqual(config_items(db, "CAB1", "AUTHORIZED_USERS"), [])
        self.observed = dict(committed_version=2, committed_users=[], stale_rejected=True,
                             invalid_snapshot_rejected=True, failed_write_rolled_back=True)

    def test_T_ADC_06_retry_boundary_and_ack_identity(self):
        socket = Mock(events=2)
        controller = SimpleNamespace(cabinet_id="CAB1", state=State.NORMAL)
        link = CabinetLink(controller, "synthetic-cabinet-key", socket, {})
        link.connected, link.last_mode, link.next_heartbeat = True, "NORMAL", float("inf")
        original = dict(message_id="event-06", message_type="EVENT", cabinet_id="CAB1",
                        protocol_version=2, occurred_at=1, payload={"records": []})
        link.in_flight = deepcopy(original)
        outbox = Mock()
        outbox.resolve.return_value = True
        zmq = SimpleNamespace(POLLIN=1, POLLOUT=2, DONTWAIT=1, Again=BlockingIOError)
        def sent_at(now):
            socket.send_json.reset_mock()
            link.poll(zmq, outbox, "synthetic-hms-key", self.logger, now)
            return [call.args[0] for call in socket.send_json.call_args_list]
        first, = sent_at(0)
        self.assertEqual(sent_at(9.999), [])
        retry, = sent_at(10)
        self.assertEqual(first, retry)
        reply = dict(message_type="ACK", cabinet_id="CAB1", credential="synthetic-hms-key",
                     protocol_version=2, message_id="ack-06", occurred_at=1,
                     payload={"reply_to": "event-06"})
        link.receive(dict(reply, credential="wrong"), "synthetic-hms-key", outbox, self.logger)
        link.receive(dict(reply, payload={"reply_to": "wrong-id"}), "synthetic-hms-key", outbox, self.logger)
        outbox.resolve.assert_not_called()
        self.assertEqual(link.in_flight, original)
        link.receive(reply, "synthetic-hms-key", outbox, self.logger)
        outbox.resolve.assert_called_once_with("CAB1", "ACK", {"reply_to": "event-06"})
        self.assertIsNone(link.in_flight)
        self.observed = dict(initial_send=0, no_retry_at=9.999, retry_at=10,
                             same_message_and_timestamp=True, invalid_acks_ignored=True,
                             matching_authenticated_ack_accepted=True)


class PlanComponentTests(unittest.TestCase):
    def test_T_ADC_11_revoked_operator_cannot_confirm(self):
        self.enterContext(redirect_stdout(StringIO()))
        data = Path(self.enterContext(TemporaryDirectory()))
        inventory = self.enterContext(closing(InventoryStore(data / "stock.db")))
        faults = self.enterContext(closing(FaultStore(data / "faults.db")))
        logger = Mock(spec=logging.Logger)
        auth = authorization(logger)
        flow = DispenseWorkflow(create_cabinets(logger, faults, inventory, auth), auth)
        flow.login("TEST-NURSE-001")
        transaction = flow.begin(2)["transaction_id"]
        flow.open_drawer()
        flow.close_drawer()
        apply_config(inventory._db, "CAB1", dict(config_type="AUTHORIZED_USERS", version=1, items=[]))
        with self.assertRaises(PermissionError):
            flow.confirm(2)
        self.assertEqual(inventory.get("CAB1", "DEMO-ACET").quantity, 40)
        self.assertEqual(inventory.pending_transactions(), ())
        self.assertNotEqual(inventory.request(transaction)["status"], "COMPLETED")
        self.observed = dict(revoked_operator_confirmation="DENIED", stock=40,
                             completed_movements=0, request_not_completed=True)


# Additional component scenarios reuse the repository's existing assertions.
COMPONENTS = {
    "T-ADC-07": ["test_adc.ADCTests.test_dispense_updates_only_selected_cabinet_once_and_survives_restart"],
    "T-ADC-08": ["test_adc.ADCTests.test_access_is_saved_before_unlock",
                 "test_adc.ADCTests.test_storage_failure_rolls_back_intent_and_prevents_unlock"],
    "T-ADC-09": ["test_adc.ADCTests.test_release_and_confirmation_require_the_current_access_sequence",
                 "test_adc.ADCTests.test_wrong_count_requires_reconciliation_and_maintenance"],
    "T-ADC-10": ["test_adc.ADCTests.test_restart_after_access_does_not_replay_or_complete_request"],
    "T-ADC-11": ["test_hms_config.ConfigurationTests.test_badge_identity_and_session_revocation_are_scoped_and_survive_restart",
                 f"{__name__}.PlanComponentTests.test_T_ADC_11_revoked_operator_cannot_confirm"],
    "T-ADC-12": ["test_adc.ADCTests.test_fault_delivery_retries_until_matching_ack",
                 "test_hms_outbox.OutboxTests.test_lost_batch_ack_replays_original_envelope_after_restart"],
}


class EvidenceResult(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.records = []

    def addSuccess(self, test):
        super().addSuccess(test)
        self.records.append(dict(test=test.id(), outcome="PASS", observed=getattr(test, "observed", None)))

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.records.append(dict(test=test.id(), outcome="FAIL", error=self._exc_info_to_string(err, test)))

    def addError(self, test, err):
        super().addError(test, err)
        self.records.append(dict(test=test.id(), outcome="ERROR", error=self._exc_info_to_string(err, test)))


if __name__ == "__main__":
    suite = unittest.TestSuite([unittest.defaultTestLoader.loadTestsFromTestCase(PlanUnitTests)])
    for names in COMPONENTS.values():
        suite.addTests(unittest.defaultTestLoader.loadTestsFromNames(names))
    stream = StringIO()
    result = unittest.TextTestRunner(stream=stream, verbosity=2, resultclass=EvidenceResult).run(suite)
    print(stream.getvalue())
    evidence = dict(
        executed_at_utc=datetime.now(timezone.utc).isoformat(),
        python=sys.version, commit=subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
        command="python adc/tests/test_d3_plan.py", tests_run=result.testsRun,
        failures=len(result.failures), errors=len(result.errors),
        coverage="Branch coverage is the target; no instrumented percentage was measured.",
        component_mapping=COMPONENTS, results=result.records,
        scope="Temporary databases, six module unit tests and six ADC component cases; no live HMS or physical hardware.",
    )
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    target = EVIDENCE_DIR / "results.json"
    target.write_text(json.dumps(evidence, indent=2), encoding="utf-8")
    target.with_name("test-run.txt").write_text(stream.getvalue(), encoding="utf-8")
    raise SystemExit(not result.wasSuccessful())
