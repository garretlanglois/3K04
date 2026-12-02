"""Deliver live cabinet status and saved records over authenticated CURVE sockets."""

import os
import sqlite3
import threading
import time
from contextlib import ExitStack, closing, contextmanager
from uuid import uuid4

from .hms_config import CONFIG_TYPES, apply_config, config_version
from .hms_outbox import HmsOutbox


T_ACK = 10
T_TELEM = 10  # Seconds between periodic cabinet status reports and heartbeats.


class CabinetLink:
    """One cabinet's socket and the single record awaiting its HMS reply."""

    def __init__(self, controller, credential, socket, status):
        self.controller = controller
        self.cabinet, self.credential, self.socket = controller.cabinet_id, credential, socket
        self.status = status
        self.in_flight = None
        self.retry_at = self.next_heartbeat = self.read_at = 0
        self.heartbeat_id = None
        self.last_mode = None
        self.response = None
        self.connected = False
        self.synchronizing = True
        self.config_requests = {}

    def receive(self, reply, hms_key, outbox, logger):
        if (not isinstance(reply, dict) or not isinstance(reply.get('cabinet_id'), str)
                or not reply['cabinet_id'].strip()
                or reply.get('credential') != hms_key or type(reply.get('protocol_version')) is not int
                or reply['protocol_version'] not in (1, 2)
                or not isinstance(reply.get('message_id'), str) or not reply['message_id'].strip()
                or type(reply.get('occurred_at')) is not int or not 0 <= reply['occurred_at'] <= time.time() + 60
                or not isinstance(reply.get('payload'), dict)):
            return
        payload = reply['payload']
        kind = reply.get('message_type')
        if reply['cabinet_id'] != self.cabinet:
            if kind in ('CONFIG_UPDATE', 'STATUS_REQUEST'):
                self.response = ('NACK', {'reply_to': reply['message_id'], 'error_code': 'WRONG_CABINET',
                                          'error': 'Request names another cabinet'})
            return
        if kind == 'STATUS_REQUEST' and not payload:
            self.response = ('STATUS', {})
            return
        if kind == 'CONFIG_UPDATE':
            reference = {'reply_to': reply['message_id']}
            try:
                apply_config(outbox.db, self.cabinet, payload)
            except ValueError as exc:
                self.response = ('NACK', dict(reference, error_code='DATA_ERROR', error=str(exc)))
            except sqlite3.Error as exc:
                if _database_busy(exc):
                    raise
                logger.exception('Could not save HMS configuration for %s', self.cabinet)
                self.response = ('NACK', dict(reference, error_code='DATA_ERROR',
                                              error='Cabinet could not save configuration'))
            else:
                if payload['config_type'] == 'MEDICATIONS':
                    outbox.inventory_changed(self.cabinet)
                self.config_requests.pop(payload['config_type'], None)
                self.response = ('ACK', reference)
            return
        reply_to = payload.get('reply_to')
        if kind not in ('ACK', 'NACK') or not isinstance(reply_to, str) or not reply_to:
            return
        if kind == 'NACK' and (payload.get('error_code') not in ('MALFORMED', 'DATA_ERROR', 'WRONG_CABINET')
                               or not isinstance(payload.get('error'), str) or not payload['error'].strip()):
            return
        if reply_to == self.heartbeat_id and kind == 'NACK':
            self.status[self.cabinet] = 'HMS rejected heartbeat; check registration'
            logger.warning('HMS rejected the heartbeat from %s. Check its credential.', self.cabinet)
            self.read_at = self.retry_at = self.next_heartbeat
            return
        for config_type, (request, _) in self.config_requests.items():
            if request and reply_to == request['message_id']:
                if kind == 'ACK' and set(payload) == {'reply_to'}:
                    del self.config_requests[config_type]
                # An unanswered or rejected request is retried on its existing timer.
                return
        if not self.in_flight or reply_to != self.in_flight['message_id']:
            return
        if not outbox.resolve(self.cabinet, kind, payload):
            return
        if kind == 'ACK':
            self.status[self.cabinet] = 'HMS connected; last acknowledgement at ' + time.strftime('%H:%M:%S')
        else:
            self.status[self.cabinet] = 'HMS rejected a delivery; queued for retry'
            logger.warning('HMS rejected %s %s from %s (%s)', self.in_flight['message_type'],
                           reply_to, self.cabinet, payload['error_code'])
        self.in_flight = None
        self.retry_at = self.read_at = 0

    def _message(self, message_type, payload):
        return {'message_type': message_type, 'protocol_version': 2, 'message_id': str(uuid4()),
                'occurred_at': int(time.time()), 'cabinet_id': self.cabinet,
                'credential': self.credential, 'payload': payload}

    def _send(self, zmq, message_type, payload):
        message = self._message(message_type, payload)
        self.socket.send_json(message, flags=zmq.DONTWAIT)
        return message['message_id']

    def _request_configs(self, zmq, db, now):
        for config_type, (request, retry_at) in self.config_requests.items():
            if now < retry_at:
                continue
            if request is None:
                request = self._message('CONFIG_REQUEST', {
                    'config_type': config_type, 'version': config_version(db, self.cabinet, config_type)})
            self.socket.send_json(request, flags=zmq.DONTWAIT)
            self.config_requests[config_type] = (request, now + T_ACK)

    def poll(self, zmq, outbox, hms_key, logger, now):
        events = self.socket.events
        if events & zmq.POLLIN and self.response is None:
            try:
                reply = self.socket.recv_json(flags=zmq.DONTWAIT)
            except (ValueError, zmq.Again):
                reply = None
            self.receive(reply, hms_key, outbox, logger)
        if not events & zmq.POLLOUT:
            self.connected = False
            self.disconnected()
            return
        if not self.connected:
            self.connected = self.synchronizing = True
            self.status[self.cabinet] = 'HMS connecting/retrying; awaiting acknowledgement'
            self.config_requests = dict.fromkeys(CONFIG_TYPES, (None, 0))
            self.retry_at = self.read_at = 0
        if now >= self.next_heartbeat:
            self.heartbeat_id = self._send(zmq, 'HEARTBEAT', {})
            self.next_heartbeat = now + T_TELEM
            self.last_mode = None  # Refresh STATUS even if the mode hasn't changed.
        mode = self.controller.state.name
        if self.response:
            kind, payload = self.response
            if kind == 'STATUS':
                self._send(zmq, kind, {'mode': mode})
                self.last_mode = mode
            else:
                self._send(zmq, kind, payload)
            self.response = None
        if mode != self.last_mode:
            self._send(zmq, 'STATUS', {'mode': mode})
            self.last_mode = mode
        self._request_configs(zmq, outbox.db, now)
        if self.in_flight is None and now >= self.read_at:
            self.in_flight = outbox.next_delivery(self.cabinet, synchronize=self.synchronizing)
            if self.in_flight is None:
                self.synchronizing = False
                self.read_at = now + 0.25
        if self.in_flight and now >= self.retry_at:
            if self.retry_at:
                self.status[self.cabinet] = 'HMS not responding; retrying — records retained locally'
            self.socket.send_json(dict(self.in_flight, credential=self.credential), flags=zmq.DONTWAIT)
            self.retry_at = now + T_ACK

    def disconnected(self):
        self.status[self.cabinet] = 'HMS disconnected; retrying — records retained locally'


def _database_busy(exc):
    return (getattr(exc, 'sqlite_errorcode', 0) & 0xff) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)


@contextmanager
def cabinet_link(cabinets, fault_path, inventory_path, logger):
    configured = [(cabinet, key) for cabinet in cabinets
                  if (key := os.getenv(f'ADC_{cabinet.cabinet_id}_CREDENTIAL'))]
    if not configured:
        yield {}
        return
    try:
        import zmq
    except ImportError:
        raise SystemExit('ADC connection requires pyzmq. Install the adc[hms] extra.') from None
    server_key = os.getenv('ADC_ZMQ_SERVER_KEY')
    if not server_key:
        raise SystemExit("Set ADC_ZMQ_SERVER_KEY to the HMS proxy's public key.")
    endpoint = os.getenv('ADC_ZMQ_ENDPOINT', 'tcp://localhost:5555')
    hms_key = os.getenv('HMS_CREDENTIAL', 'hms-demo-key')
    stop = threading.Event()
    status = {cabinet.cabinet_id: 'HMS connecting/retrying; awaiting acknowledgement' for cabinet, _ in configured}

    def run():
        # The worker owns both SQLite connections and the sockets. Disk and network
        # latency never interrupt drawer checks or the operator window.
        try:
            with zmq.Context() as context, ExitStack() as stack:
                outbox = stack.enter_context(closing(HmsOutbox(fault_path, inventory_path)))
                links = []
                for cabinet, key in configured:
                    socket = stack.enter_context(context.socket(zmq.DEALER))
                    socket.linger = 0
                    socket.immediate = True
                    socket.routing_id = cabinet.cabinet_id.encode()
                    socket.curve_publickey, socket.curve_secretkey = zmq.curve_keypair()
                    socket.curve_serverkey = server_key.encode('ascii')
                    socket.connect(endpoint)
                    links.append(CabinetLink(cabinet, key, socket, status))
                while not stop.is_set():
                    for link in links:
                        try:
                            link.poll(zmq, outbox, hms_key, logger, time.monotonic())
                        except zmq.Again:
                            link.disconnected()  # Peer disconnected between poll and send.
                        except sqlite3.OperationalError as exc:
                            if not _database_busy(exc):
                                raise
                            # A cabinet operation is committing. Retry on the next tick.
                    stop.wait(0.05)
        except (sqlite3.Error, zmq.ZMQError, ValueError, OSError):
            logger.exception('HMS delivery stopped; saved records remain local')
            status.update(dict.fromkeys(status, 'HMS delivery stopped; see ADC log'))

    thread = threading.Thread(target=run, name='hms-zmq', daemon=True)
    thread.start()
    try:
        yield status
    finally:
        stop.set()
        thread.join()
