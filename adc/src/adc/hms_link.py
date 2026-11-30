"""Advertise each registered cabinet to the HMS over its own CURVE connection."""

import os
import time
from contextlib import ExitStack, contextmanager
from uuid import uuid4


@contextmanager
def cabinet_heartbeats(cabinet_ids, logger):
    credentials = {cabinet: key for cabinet in cabinet_ids
                   if (key := os.getenv(f'ADC_{cabinet}_CREDENTIAL'))}
    if not credentials:
        yield None
        return

    try:
        import zmq
    except ImportError:
        raise SystemExit("ADC connection requires pyzmq. Install the adc[hms] extra.") from None
    server_key = os.getenv('ADC_ZMQ_SERVER_KEY')
    if not server_key:
        raise SystemExit("Set ADC_ZMQ_SERVER_KEY to the HMS proxy's public key.")
    endpoint = os.getenv('ADC_ZMQ_ENDPOINT', 'tcp://localhost:5555')

    with zmq.Context() as context, ExitStack() as stack:
        sockets = {}
        next_send = {}
        for cabinet in credentials:
            socket = stack.enter_context(context.socket(zmq.DEALER))
            socket.linger = 0
            socket.immediate = True
            socket.routing_id = cabinet.encode()
            socket.curve_publickey, socket.curve_secretkey = zmq.curve_keypair()
            socket.curve_serverkey = server_key.encode('ascii')
            socket.connect(endpoint)
            sockets[cabinet] = socket
            next_send[cabinet] = 0

        def poll():
            now = time.monotonic()
            for cabinet, socket in sockets.items():
                events = socket.events
                if events & zmq.POLLIN:
                    try:
                        reply = socket.recv_json()
                    except ValueError:
                        reply = None
                    if (isinstance(reply, dict) and reply.get('cabinet_id') == cabinet
                            and reply.get('message_type') == 'NACK'):
                        logger.warning('HMS rejected a message from %s. Check its registration and credential.', cabinet)
                if now < next_send[cabinet] or not events & zmq.POLLOUT:
                    continue
                try:
                    socket.send_json({'message_type': 'HEARTBEAT', 'protocol_version': 2,
                                      'message_id': str(uuid4()), 'occurred_at': int(time.time()),
                                      'cabinet_id': cabinet, 'credential': credentials[cabinet],
                                      'payload': {}}, flags=zmq.DONTWAIT)
                except zmq.Again:
                    continue  # A disconnected cabinet must not delay the others or the UI.
                next_send[cabinet] = now + 10

        yield poll
