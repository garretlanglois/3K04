"""HMS communication interface and replaceable communication adapters.

TODO: Define the contract for sending events, receiving configuration, handling
acknowledgements, and reporting connection status. Begin with a mock adapter;
keep the planned ZeroMQ protocol details separate from cabinet-operation rules.
"""

from typing import Protocol
import json
import threading
from dataclasses import asdict
from urllib.request import Request, urlopen
from urllib.error import URLError

from .models import Fault
from .storage import FaultStore, InventoryStore


class FaultSender(Protocol):
    def send_fault(self, fault: Fault) -> str | None:
        """Return the acknowledged event ID, or None when not acknowledged.

        Adapters must use bounded calls and authenticate/validate HMS ACKs.
        """


def deliver_pending(store: FaultStore, sender: FaultSender) -> int:
    """Try pending faults once; retain original records until their exact ACK.

    Run from communication scheduling, not the time-sensitive monitoring loop.
    No production HMS transport is implemented here.
    """
    delivered = 0
    for fault in store.pending():
        try:
            acknowledged_id = sender.send_fault(fault)
        except (OSError, TimeoutError):
            break
        if acknowledged_id != fault.event_id:
            break
        store.acknowledge(fault.event_id)
        delivered += 1
    return delivered


class HttpSender:
    """Small replaceable JSON transport. Pair with adc.mock_hms for a local demo.

    This is a demo interface, not the team's unimplemented ZeroMQ contract.
    """

    def __init__(self, url, token):
        self.url, self.token = url, token

    def send_event(self, payload):
        request = Request(self.url, json.dumps(payload).encode('utf-8'),
                          {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + self.token})
        try:
            with urlopen(request, timeout=1) as response:
                ack = json.loads(response.read(65536))
            return ack.get('event_id') if ack.get('status') == 'ACK' else None
        except (URLError, TimeoutError, OSError, ValueError, AttributeError):
            return None

    def send_fault(self, fault):
        payload = asdict(fault)
        payload['fault_type'] = fault.fault_type.name
        payload['detected_at'] = fault.detected_at.isoformat()
        payload['event_type'] = 'FAULT'
        return self.send_event(payload)


class DeliveryWorker:
    """Own separate SQLite connections on a background thread; never block monitoring."""

    def __init__(self, fault_path, inventory_path, sender, logger):
        self.fault_path, self.inventory_path = fault_path, inventory_path
        self.sender, self.logger = sender, logger
        self.online = False
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True, name='adc-delivery')

    def start(self):
        self._thread.start()

    def close(self):
        self._stop.set()
        self._thread.join(timeout=3)

    def _send(self, payload, acknowledge):
        if self._stop.is_set():
            return False
        self.online = self.sender.send_event(payload) == payload['event_id']
        if self.online:
            acknowledge(payload['event_id'])
        return self.online

    def _run(self):
        # sqlite3 connections must be created and used by this same thread.
        faults = inventory = None
        try:
            faults = FaultStore(self.fault_path)
            inventory = InventoryStore(self.inventory_path)
            while not self._stop.is_set():
                successful = True
                for fault in faults.pending()[:100]:
                    payload = asdict(fault)
                    payload.update(event_type='FAULT', fault_type=fault.fault_type.name,
                                   detected_at=fault.detected_at.isoformat())
                    if not self._send(payload, faults.acknowledge):
                        successful = False
                        break
                if successful:
                    for transaction in inventory.pending_transactions()[:100]:
                        payload = asdict(transaction)
                        payload.update(event_id=transaction.transaction_id, event_type=transaction.operation,
                                       timestamp=transaction.timestamp.isoformat())
                        if not self._send(payload, inventory.acknowledge_transaction):
                            successful = False
                            break
                if successful:
                    for payload in inventory.pending_events()[:100]:
                        if not self._send(payload, inventory.acknowledge_event):
                            successful = False
                            break
                self._stop.wait(0.2 if successful else 10)
        except Exception:
            self.online = False
            self.logger.exception('Delivery worker stopped; unacknowledged events remain saved')
        finally:
            if inventory:
                inventory.close()
            if faults:
                faults.close()
