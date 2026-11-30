"""Deliver live cabinet status and saved records over authenticated CURVE sockets."""

import os
import sqlite3
import threading
import time
from contextlib import ExitStack, closing, contextmanager
from uuid import uuid4

from .hms_outbox import HmsOutbox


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
        self.status_request = None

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
        if reply.get('message_type') == 'STATUS_REQUEST' and not payload:
            self.status_request = reply
            return
        if reply['cabinet_id'] != self.cabinet:
            return
        reply_to = payload.get('reply_to')
        if not isinstance(reply_to, str) or not reply_to:
            return
        if reply_to == self.heartbeat_id and reply.get('message_type') == 'NACK':
            self.status[self.cabinet] = 'HMS rejected heartbeat; check registration'
            logger.warning('HMS rejected the heartbeat from %s. Check its credential.', self.cabinet)
            # Every record uses the same registration. Hold the queue until the next heartbeat.
            self.read_at = self.retry_at = self.next_heartbeat
            return
        if not self.in_flight or reply_to != self.in_flight['message_id']:
            return
        if reply.get('message_type') == 'ACK':
            outbox.acknowledge(self.cabinet, reply_to)
            self.status[self.cabinet] = 'Last HMS acknowledgement at ' + time.strftime('%H:%M:%S')
        elif reply.get('message_type') == 'NACK':
            outbox.defer(self.cabinet, reply_to)
            self.status[self.cabinet] = 'HMS rejected a record; queued for retry'
            logger.warning('HMS rejected %s %s from %s (%s)', self.in_flight['message_type'],
                           reply_to, self.cabinet, payload.get('error_code'))
        else:
            return
        self.in_flight = None
        self.retry_at = 0

    def _send(self, zmq, message_type, payload):
        message_id = str(uuid4())
        self.socket.send_json({'message_type': message_type, 'protocol_version': 2,
                               'message_id': message_id, 'occurred_at': int(time.time()),
                               'cabinet_id': self.cabinet, 'credential': self.credential,
                               'payload': payload}, flags=zmq.DONTWAIT)
        return message_id

    def poll(self, zmq, outbox, hms_key, logger, now):
        events = self.socket.events
        if events & zmq.POLLIN and self.status_request is None:
            try:
                reply = self.socket.recv_json(flags=zmq.DONTWAIT)
            except (ValueError, zmq.Again):
                reply = None
            self.receive(reply, hms_key, outbox, logger)
        if not events & zmq.POLLOUT:
            return
        if now >= self.next_heartbeat:
            self.heartbeat_id = self._send(zmq, 'HEARTBEAT', {})
            self.next_heartbeat = now + T_TELEM
            self.last_mode = None  # Refresh STATUS even if the mode hasn't changed.
        if self.status_request and self.status_request['cabinet_id'] != self.cabinet:
            self._send(zmq, 'NACK', {'reply_to': self.status_request['message_id'],
                                     'error_code': 'WRONG_CABINET', 'error': 'Request names another cabinet'})
            self.status_request = None
        mode = self.controller.state.name
        if self.status_request or mode != self.last_mode:
            self._send(zmq, 'STATUS', {'mode': mode})
            self.last_mode = mode
            self.status_request = None
        if self.in_flight is None and now >= self.read_at:
            pending = outbox.pending(self.cabinet, limit=1)
            if not pending:
                self.read_at = now + 0.25
                return
            self.in_flight = pending[0]
        if self.in_flight and now >= self.retry_at:
            self.socket.send_json(dict(self.in_flight, credential=self.credential), flags=zmq.DONTWAIT)
            self.retry_at = now + 10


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
    status = {cabinet.cabinet_id: 'Awaiting HMS acknowledgement' for cabinet, _ in configured}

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
                            pass  # Peer disconnected between poll and send.
                        except sqlite3.OperationalError as exc:
                            code = getattr(exc, 'sqlite_errorcode', 0) & 0xff
                            if code not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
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
