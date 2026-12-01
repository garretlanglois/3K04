"""Delivery state survives a restart independently of the legacy HTTP sender."""

from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import sqlite3
import time
import unittest
from unittest.mock import patch

from adc.hms_config import apply_config
from adc.hms_outbox import HmsOutbox
from adc.models import InventoryRecord
from adc.storage import FaultStore, InventoryStore


class OutboxTests(unittest.TestCase):
    def setUp(self):
        data = Path(self.enterContext(TemporaryDirectory()))
        self.paths = data / "faults.sqlite3", data / "inventory.sqlite3"
        self.enterContext(closing(FaultStore(self.paths[0])))
        self.inventory = self.enterContext(closing(InventoryStore(self.paths[1])))
        for med in ("A", "B"):
            self.inventory.register(InventoryRecord(med, med, "CAB1", 10, 5))

    def reply(self, box, message, kind="ACK"):
        payload = {"reply_to": message["message_id"]}
        if message["message_type"] == "SYNC_BATCH":
            payload["batch_id"] = message["payload"]["batch_id"]
        if kind == "NACK":
            payload.update(error_code="DATA_ERROR", error="Unknown reference")
        self.assertTrue(box.resolve("CAB1", kind, payload))

    def test_lost_batch_ack_replays_original_envelope_after_restart(self):
        with closing(HmsOutbox(*self.paths)) as box:
            original = box.next_delivery("CAB1")
            self.assertEqual(original["message_type"], "SYNC_BATCH")
            self.assertEqual(len(original["payload"]["messages"]), 2)

        self.inventory.register(InventoryRecord("C", "C", "CAB1", 4, 1))
        with closing(HmsOutbox(*self.paths)) as box:
            self.assertEqual(box.next_delivery("CAB1", synchronize=True), original)
            envelope, batch = original["message_id"], original["payload"]["batch_id"]
            for cabinet, kind, payload in (
                    ("CAB2", "ACK", dict(reply_to=envelope, batch_id=batch)),
                    ("CAB1", "ACK", dict(reply_to=envelope)),
                    ("CAB1", "ACK", dict(reply_to=envelope, batch_id="other")),
                    ("CAB1", "ACK", dict(reply_to="other", batch_id=batch)),
                    ("CAB1", "ACK", dict(reply_to=envelope, batch_id=batch, error="bad ACK")),
                    ("CAB1", "NACK", dict(reply_to=envelope, batch_id=batch)),
                    ("CAB1", "NACK", dict(reply_to=envelope, batch_id=batch, error_code="OTHER", error="bad"))):
                with self.subTest(cabinet=cabinet, kind=kind, payload=payload):
                    self.assertFalse(box.resolve(cabinet, kind, payload))
                    self.assertEqual(box.next_delivery("CAB1"), original)
            # Inject a failure after member removal; the next attempt must see the whole batch.
            box.db.execute("""CREATE TRIGGER interrupt_ack BEFORE DELETE ON hms_transmissions
                              BEGIN SELECT RAISE(ABORT, 'interrupted'); END""")
            with self.assertRaises(sqlite3.IntegrityError):
                box.resolve("CAB1", "ACK", dict(reply_to=envelope, batch_id=batch))
            queued = {row[0] for row in box.db.execute("SELECT message_id FROM hms_outbox")}
            self.assertTrue(all(m["message_id"] in queued for m in original["payload"]["messages"]))
            self.assertEqual(box.next_delivery("CAB1"), original)
            box.db.execute("DROP TRIGGER interrupt_ack")
            self.reply(box, original)
            one = box.next_delivery("CAB1", synchronize=True)
            member, = one["payload"]["messages"]
            self.assertEqual(member["payload"]["drawers"][0]["medication_id"], "C")
            self.assertFalse(box.resolve("CAB1", "ACK", dict(reply_to=envelope, batch_id=batch)))
            self.reply(box, one)

        with closing(HmsOutbox(*self.paths)) as box:
            self.assertIsNone(box.next_delivery("CAB1"))

    def test_retries_keep_same_second_stock_changes_in_order_across_restart(self):
        when = datetime(2026, 1, 3, 10, tzinfo=timezone.utc)
        with closing(HmsOutbox(*self.paths)) as box:
            self.reply(box, box.next_delivery("CAB1"))  # Initial stock
            with patch("adc.storage.datetime", wraps=datetime) as clock:
                clock.now.return_value = when
                for transaction, med, qty in (("first", "A", 2), ("second", "A", 3), ("other", "B", 1)):
                    self.inventory.change_quantity("CAB1", med, qty, operation="RESTOCK",
                                                   user_id="pharmacist", transaction_id=transaction)
            self.inventory.acknowledge_transaction("first")  # Independent HTTP delivery
            batch = box.next_delivery("CAB1")
            stock = {m["payload"]["drawers"][0]["medication_id"]: m for m in batch["payload"]["messages"]
                     if m["message_type"] == "INVENTORY"}
            first = stock["A"]
            self.assertEqual(first["occurred_at"], int(when.timestamp()))
            self.assertEqual(first["payload"]["drawers"][0]["quantity"], 12)
            self.reply(box, batch, "NACK")
            # Isolate and defer just the rejected stock record. Independent records can progress.
            sent = []
            while (single := box.next_delivery("CAB1", synchronize=True)) is not None:
                self.assertNotEqual(single["message_type"], "SYNC_BATCH")
                self.assertFalse(box.resolve("CAB1", "ACK", dict(reply_to=single["message_id"], batch_id="x")))
                self.reply(box, single, "NACK" if single == first else "ACK")
                sent.append(single)
            self.assertCountEqual(sent, batch["payload"]["messages"])

        with closing(HmsOutbox(*self.paths)) as box:
            self.assertIsNone(box.next_delivery("CAB1"))
            with patch("adc.hms_outbox.time.time", return_value=time.time() + 30):
                self.assertEqual(box.next_delivery("CAB1"), first)
                self.reply(box, first)
                second = box.next_delivery("CAB1")
                self.assertNotEqual(second["message_id"], first["message_id"])
                self.assertEqual(second["occurred_at"], int(when.timestamp()))
                self.assertEqual(second["payload"]["drawers"][0]["quantity"], 15)
                self.reply(box, second)
                self.assertIsNone(box.next_delivery("CAB1"))
        self.assertEqual([t.transaction_id for t in self.inventory.pending_transactions()], ["second", "other"])

    def test_formulary_removal_only_filters_new_initial_stock(self):
        self.inventory.change_quantity("CAB1", "B", 2, operation="RESTOCK",
                                       user_id="pharmacist", transaction_id="before-removal")
        with closing(HmsOutbox(*self.paths)) as box:
            def configure(version, *ids):
                items = [dict(medication_id=med, name=med, par_min=1, max_dispense=5) for med in ids]
                apply_config(box.db, "CAB1", dict(config_type="MEDICATIONS", version=version, items=items))
                box.inventory_changed("CAB1")

            configure(1, "A")
            pending = box.next_delivery("CAB1")
            movements = [m for m in pending["payload"]["messages"] if m["message_type"] == "INVENTORY"]
            self.assertCountEqual([m["payload"]["drawers"][0]["medication_id"] for m in movements], ["A", "B"])
            configure(2)  # Keep the already queued A observation and B movement.
            self.assertEqual(box.next_delivery("CAB1"), pending)
            self.reply(box, pending)
            self.assertIsNone(box.next_delivery("CAB1"))
            configure(3, "B")
            initial = box.next_delivery("CAB1")
            self.assertEqual(initial["payload"]["drawers"][0],
                             dict(drawer_id="DRAWER-1", medication_id="B", quantity=12))
            self.assertNotIn(initial["message_id"], [m["message_id"] for m in movements])
