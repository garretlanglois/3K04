"""Delivery state survives a restart independently of the legacy HTTP sender."""

from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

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

    def test_retries_keep_same_second_stock_changes_in_order_across_restart(self):
        def stock(outbox):
            return {m["payload"]["drawers"][0]["medication_id"]: m for m in outbox.pending("CAB1")
                    if m["message_type"] == "INVENTORY"}

        with closing(HmsOutbox(*self.paths)) as outbox:
            for message in outbox.pending("CAB1"):
                outbox.acknowledge("CAB1", message["message_id"])
            when = datetime(2026, 1, 3, 10, tzinfo=timezone.utc)
            with patch("adc.storage.datetime", wraps=datetime) as clock:
                clock.now.return_value = when
                for transaction, med, qty in (("first", "A", 2), ("second", "A", 3), ("other", "B", 1)):
                    self.inventory.change_quantity("CAB1", med, qty, operation="RESTOCK",
                                                   user_id="pharmacist", transaction_id=transaction)
            # HTTP has already acknowledged the first movement; HMS still needs it.
            self.inventory.acknowledge_transaction("first")
            initial = stock(outbox)
            first = initial["A"]
            message_id = first["message_id"]
            self.assertEqual(first["occurred_at"], int(when.timestamp()))
            self.assertEqual(first["payload"]["drawers"][0]["quantity"], 12)
            outbox.acknowledge("CAB2", message_id)
            self.assertEqual(stock(outbox), initial)
            outbox.defer("CAB1", message_id)

        with closing(HmsOutbox(*self.paths)) as restarted:
            self.assertEqual(stock(restarted), {"B": initial["B"]})
            with patch("adc.hms_outbox.time.time", return_value=time.time() + 30):
                self.assertEqual(stock(restarted)["A"], first)
                restarted.acknowledge("CAB1", message_id)
                second = stock(restarted)["A"]
                self.assertNotEqual(second["message_id"], message_id)
                self.assertEqual(second["occurred_at"], int(when.timestamp()))
                self.assertEqual(second["payload"]["drawers"][0]["quantity"], 15)
                for message in restarted.pending("CAB1"):
                    restarted.acknowledge("CAB1", message["message_id"])

        with closing(HmsOutbox(*self.paths)) as restarted:
            self.assertEqual(restarted.pending("CAB1"), [])
        self.assertEqual([t.transaction_id for t in self.inventory.pending_transactions()], ["second", "other"])
