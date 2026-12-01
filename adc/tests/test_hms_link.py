"""Exercise the wire protocol against the actual cabinet configuration and outbox stores."""

from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import time
import unittest
from unittest.mock import Mock

from adc.hms_config import apply_config, config_items, config_version
from adc.hms_link import CabinetLink
from adc.hms_outbox import HmsOutbox
from adc.models import Fault, InventoryRecord
from adc.states import FaultType, State
from adc.storage import FaultStore, InventoryStore


ZMQ = SimpleNamespace(POLLIN=1, POLLOUT=2, DONTWAIT=1, Again=BlockingIOError)
USERS = dict(config_type='AUTHORIZED_USERS', version=3,
             items=[dict(user_id='nurse', badge_id='badge', role='NURSE')])


def incoming(kind, payload, **overrides):
    return dict(dict(message_type=kind, payload=payload, message_id='hms-1', cabinet_id='CAB1',
                     credential='hms-key', occurred_at=1, protocol_version=2), **overrides)


def messages(sent, kind):
    return [message for message in sent if message['message_type'] == kind]


class CabinetProtocolTests(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(TemporaryDirectory()))
        paths = directory / 'faults.db', directory / 'stock.db'
        self.faults = self.enterContext(closing(FaultStore(paths[0])))
        self.stock = self.enterContext(closing(InventoryStore(paths[1])))
        self.box = self.enterContext(closing(HmsOutbox(*paths)))
        self.socket = Mock()
        self.link = CabinetLink(SimpleNamespace(cabinet_id='CAB1', state=State.NORMAL),
                                'cab-key', self.socket, {})
        self.logger = Mock()

    def poll(self, now, reply=None, writable=True):
        self.socket.events = ZMQ.POLLOUT if writable else 0
        if reply is not None:
            self.socket.events |= ZMQ.POLLIN
            self.socket.recv_json.return_value = reply
        self.socket.send_json.reset_mock()
        self.link.poll(ZMQ, self.box, 'hms-key', self.logger, now)
        return [call.args[0] for call in self.socket.send_json.call_args_list]

    def test_version_requests_retry_until_answered(self):
        apply_config(self.box.db, 'CAB1', USERS)
        first = messages(self.poll(0), 'CONFIG_REQUEST')
        by_type = {m['payload']['config_type']: m for m in first}
        self.assertEqual({k: m['payload']['version'] for k, m in by_type.items()},
                         {'AUTHORIZED_USERS': 3, 'MEDICATIONS': 0})
        self.assertEqual(messages(self.poll(9.9), 'CONFIG_REQUEST'), [])
        self.assertEqual(messages(self.poll(10), 'CONFIG_REQUEST'), first)
        med_id = by_type['MEDICATIONS']['message_id']
        self.poll(11, incoming('ACK', {'reply_to': med_id}))
        self.assertEqual(messages(self.poll(20), 'CONFIG_REQUEST'), [by_type['AUTHORIZED_USERS']])
        self.poll(21, incoming('CONFIG_UPDATE', dict(USERS, version=4)))
        self.assertEqual(messages(self.poll(30), 'CONFIG_REQUEST'), [])
        self.poll(31, writable=False)
        current = messages(self.poll(32), 'CONFIG_REQUEST')
        self.assertIn({'config_type': 'AUTHORIZED_USERS', 'version': 4}, [m['payload'] for m in current])

    def test_failed_updates_do_not_change_access_or_get_ack(self):
        self.poll(0)
        forged = incoming('CONFIG_UPDATE', USERS, credential='wrong-key')
        self.assertEqual(self.poll(1, forged), [])
        misrouted = incoming('CONFIG_UPDATE', USERS, cabinet_id='CAB2')
        nack, = self.poll(2, misrouted)
        self.assertEqual(nack['payload']['error_code'], 'WRONG_CABINET')
        def expect_rejection(update):
            nack, = self.poll(3, incoming('CONFIG_UPDATE', update))
            self.assertEqual(nack['message_type'], 'NACK')
            self.assertEqual(nack['payload']['reply_to'], 'hms-1')
            self.assertEqual(nack['payload']['error_code'], 'DATA_ERROR')
            self.assertEqual(config_version(self.box.db, 'CAB1', 'AUTHORIZED_USERS'), 0)

        expect_rejection(dict(USERS, items=[dict(USERS['items'][0], role='UNKNOWN')]))
        self.box.db.execute("""CREATE TRIGGER fail_save BEFORE INSERT ON hms_config
                               BEGIN SELECT RAISE(ABORT, 'write failed'); END""")
        expect_rejection(USERS)
        self.assertIsNone(config_items(self.box.db, 'CAB2', 'AUTHORIZED_USERS'))

    def test_ack_follows_commit_and_survives_backpressure(self):
        self.poll(0)
        update = incoming('CONFIG_UPDATE', USERS)
        self.assertEqual(self.poll(1, update, writable=False), [])
        self.assertEqual(config_items(self.box.db, 'CAB1', 'AUTHORIZED_USERS'), USERS['items'])
        self.socket.send_json.side_effect = BlockingIOError
        with self.assertRaises(BlockingIOError):
            self.poll(2)
        self.socket.send_json.side_effect = None
        for sent in [self.poll(3), self.poll(4, update)]:
            ack, = messages(sent, 'ACK')
            self.assertEqual(ack['payload'], {'reply_to': 'hms-1'})

    def test_forged_receipts_cannot_retire_or_reschedule_an_in_flight_batch(self):
        self.stock.register(InventoryRecord('med', 'Medication', 'CAB1', 5, 3))
        batch, = messages(self.poll(0), 'SYNC_BATCH')
        receipt = dict(reply_to=batch['message_id'], batch_id=batch['payload']['batch_id'])
        nack = dict(receipt, error_code='DATA_ERROR', error='rejected')
        for reply in [incoming('ACK', receipt, credential='wrong'), incoming('ACK', receipt, cabinet_id='CAB2'),
                      incoming('NACK', nack, credential='wrong'), incoming('NACK', nack, cabinet_id='CAB2'),
                      incoming('ACK', dict(receipt, batch_id='other')), incoming('NACK', dict(nack, reply_to='other'))]:
            self.assertEqual(self.poll(1, reply), [])
        resent, = messages(self.poll(10), 'SYNC_BATCH')
        self.assertEqual(resent, batch)
        self.poll(11, incoming('ACK', receipt))
        self.assertIsNone(self.box.next_delivery('CAB1'))

    def test_alarm_transmission_initiated_within_two_seconds(self):
        start_time = time.monotonic()
        fault = Fault(
            FaultType.DRAWER_OPEN_TIMEOUT,
            "CAB1",
            datetime.now(timezone.utc)
        )

        self.faults.save(fault)

        def contains_alarm(value):
            if isinstance(value, dict):
                if value.get("message_type") == "ALARM":
                    return True
                return any(contains_alarm(item) for item in value.values())

            if isinstance(value, (list, tuple)):
                return any(contains_alarm(item) for item in value)
            return False

        alarm_sent = False
        deadline = start_time + 2.0

        while time.monotonic() < deadline:
            sent = self.poll(time.monotonic())

            if any(contains_alarm(message) for message in sent):
                alarm_sent = True
                break

            time.sleep(0.01)

        elapsed = time.monotonic() - start_time

        self.assertTrue(
            alarm_sent,
            "The alarm wasnt transmitted within 2 seconds"
        )

        self.assertLess(
            elapsed,
            2.0,
            f"Alarm transmission took {elapsed:.3f} seconds"
        )
