"""Live cabinet telemetry on a nonblocking HMS socket."""

import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from adc.hms_link import CabinetLink
from adc.states import State


ZMQ = SimpleNamespace(POLLIN=1, POLLOUT=2, DONTWAIT=1, Again=BlockingIOError)


class HmsMonitoringTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch('adc.hms_link.CONFIG_TYPES', ()))
        self.cabinet = SimpleNamespace(cabinet_id='CAB2', state=State.NORMAL)
        self.socket = Mock()
        self.link = CabinetLink(self.cabinet, 'cabinet-key', self.socket, {})
        self.outbox = Mock()
        self.outbox.next_delivery.return_value = None
        self.request = dict(message_type='STATUS_REQUEST', protocol_version=2, message_id='request-1',
                            occurred_at=1, cabinet_id='CAB2', credential='hms-key', payload={})

    def poll(self, now, request=None, writable=True):
        self.socket.events = ZMQ.POLLOUT if writable else 0
        if request is not None:
            self.socket.events |= ZMQ.POLLIN
            self.socket.recv_json.return_value = request
        self.socket.send_json.reset_mock()
        self.link.poll(ZMQ, self.outbox, 'hms-key', Mock(), now)
        return [call.args[0] for call in self.socket.send_json.call_args_list]

    def test_heartbeat_and_current_mode_every_ten_seconds(self):
        ids = []
        for now in (0, 10, 20):
            messages = self.poll(now)
            self.assertCountEqual([msg['message_type'] for msg in messages], ['HEARTBEAT', 'STATUS'])
            for msg in messages:
                ids.append(msg['message_id'])
                self.assertEqual(msg['cabinet_id'], 'CAB2')
                self.assertEqual(msg['credential'], 'cabinet-key')
                self.assertEqual(msg['protocol_version'], 2)
                self.assertIsInstance(msg['occurred_at'], int)
                expected = {'mode': 'NORMAL'} if msg['message_type'] == 'STATUS' else {}
                self.assertEqual(msg['payload'], expected)
            self.assertEqual(self.poll(now + 9.99), [])
        self.assertEqual(len(ids), len(set(ids)))

    def queue_delivery(self):
        delivery = dict(message_type='EVENT', message_id='event-1', protocol_version=2,
                        occurred_at=1, cabinet_id='CAB2', payload={})
        self.outbox.next_delivery.side_effect = lambda *args, **kwargs: (
            None if self.outbox.resolve.called else delivery)
        self.outbox.resolve.return_value = True
        return delivery

    def delivery_ack(self):
        return dict(self.request, message_type='ACK',
                    payload={'reply_to': self.link.in_flight['message_id']})

    def test_disconnect_replaces_previous_acknowledgement(self):
        self.queue_delivery()
        self.poll(0)
        self.poll(1, self.delivery_ack())
        self.assertIn('HMS connected', self.link.status['CAB2'])
        self.assertEqual(self.poll(2, writable=False), [])
        self.assertIn('disconnected; retrying', self.link.status['CAB2'])
        self.assertIn('records retained locally', self.link.status['CAB2'])
        self.poll(3)
        self.assertIn('awaiting acknowledgement', self.link.status['CAB2'])

    def test_missing_delivery_ack_shows_retrying_and_preserves_message(self):
        delivery = self.queue_delivery()
        self.poll(0)
        self.poll(9.99)
        self.assertIn('awaiting acknowledgement', self.link.status['CAB2'])
        sent = self.poll(10)
        self.assertIn('not responding; retrying', self.link.status['CAB2'])
        self.assertCountEqual([msg['message_type'] for msg in sent], ['HEARTBEAT', 'STATUS', 'EVENT'])
        self.assertEqual(sent[-1], dict(delivery, credential='cabinet-key'))
        self.poll(11, self.delivery_ack())
        self.assertIn('HMS connected', self.link.status['CAB2'])
        self.poll(20)
        self.assertIn('HMS connected', self.link.status['CAB2'])
        self.poll(30)
        self.assertIn('HMS connected', self.link.status['CAB2'])

    def test_forged_or_unrelated_ack_cannot_clear_retry_status(self):
        self.queue_delivery()
        self.poll(0)
        self.poll(10)
        ack = self.delivery_ack()
        for override in (dict(credential='wrong-key'), dict(cabinet_id='CAB1'),
                         dict(payload={'reply_to': 'unknown'})):
            with self.subTest(override=override):
                self.poll(11, dict(ack, **override))
                self.assertIn('not responding; retrying', self.link.status['CAB2'])

    def test_heartbeats_do_not_require_acknowledgements(self):
        for now in (0, 10, 20, 30):
            self.poll(now)
            self.assertIn('awaiting acknowledgement', self.link.status['CAB2'])

    def test_rejected_heartbeat_keeps_registration_error_visible(self):
        self.poll(0)
        nack = dict(self.request, message_type='NACK', payload={
            'reply_to': self.link.heartbeat_id, 'error_code': 'DATA_ERROR', 'error': 'Rejected'})
        self.poll(1, nack)
        self.poll(10)
        self.assertEqual(self.link.status['CAB2'], 'HMS rejected heartbeat; check registration')

    def test_mode_changes_and_requests_do_not_delay_the_heartbeat(self):
        self.poll(0)
        for now, mode in enumerate([State.FAULT, State.MAINTENANCE, State.SELF_TEST], start=1):
            self.cabinet.state = mode
            changed, = self.poll(now)
            self.assertEqual((changed['message_type'], changed['payload']), ('STATUS', {'mode': mode.name}))
        requested, = self.poll(9, self.request)
        self.assertEqual((requested['message_type'], requested['payload']), ('STATUS', {'mode': 'SELF_TEST'}))
        self.assertIn('HEARTBEAT', [msg['message_type'] for msg in self.poll(10)])

    def test_status_request_survives_backpressure(self):
        self.poll(0)
        self.assertEqual(self.poll(1, self.request, writable=False), [])
        self.socket.send_json.side_effect = BlockingIOError
        try:
            self.poll(2)
        except BlockingIOError:
            pass  # The worker polls again when a send races a disconnect.
        self.socket.send_json.assert_called_once()
        self.socket.send_json.side_effect = None
        reply, = self.poll(3)
        self.assertEqual((reply['message_type'], reply['payload']), ('STATUS', {'mode': 'NORMAL'}))
        self.assertEqual(self.poll(4), [])

    def test_only_authenticated_well_formed_requests_receive_status(self):
        self.poll(0)
        for override in (dict(credential='unregistered'), dict(protocol_version=4),
                         dict(message_id=''), dict(payload=[]), dict(payload={'reply_to': 'record'})):
            with self.subTest(override=override):
                replies = self.poll(1, dict(self.request, **override))
                self.assertNotIn('STATUS', [msg['message_type'] for msg in replies])
        nack, = self.poll(2, dict(self.request, cabinet_id='CAB1'))
        self.assertEqual((nack['cabinet_id'], nack['message_type']), ('CAB2', 'NACK'))
        self.assertEqual(nack['payload']['error_code'], 'WRONG_CABINET')
        self.assertEqual(nack['payload']['reply_to'], self.request['message_id'])
