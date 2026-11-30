"""Translate committed cabinet records into HMS protocol v2 messages."""

from datetime import datetime
from uuid import NAMESPACE_URL, uuid5

from .adc_logging import EST
from .states import FaultType


# The simulator has one physical drawer per cabinet, shared by all medications.
DRAWER_ID = 'DRAWER-1'
_SEVERITY = {'warning': 'WARNING', 'error': 'CRITICAL', 'critical': 'CRITICAL'}


def journal_time(value):
    when = datetime.fromisoformat(value) if isinstance(value, str) else value
    # The ADC journal uses fixed EST. Interpret an unqualified value in that same zone.
    return when.replace(tzinfo=EST) if when.tzinfo is None else when


def _seconds(value):
    return value if isinstance(value, int) else int(journal_time(value).timestamp())


def _message_id(cabinet, source, local_id):
    # The HMS deduplicates IDs globally, including across message types.
    return str(uuid5(NAMESPACE_URL, f'adc/{cabinet}/{source}/{local_id}'))


def _message(kind, cabinet, message_id, when, payload):
    return dict(message_type=kind, cabinet_id=cabinet, protocol_version=2,
                message_id=message_id, occurred_at=_seconds(when), payload=payload)


def _event(cabinet, message_id, when, event_type, details, **fields):
    record = dict(event_type=event_type, occurred_at=_seconds(when), details=details)
    record.update((key, value) for key, value in fields.items() if value is not None)
    return _message('EVENT', cabinet, message_id, when, {'records': [record]})


def _drawer(medication, quantity):
    return dict(drawer_id=DRAWER_ID, medication_id=medication, quantity=quantity)


def inventory_snapshot(cabinet_id, records, occurred_at, message_id):
    drawers = [_drawer(record.medication_id, record.quantity) for record in records]
    return _message('INVENTORY', cabinet_id, message_id, occurred_at, {'drawers': drawers})


def transaction_messages(tx):
    cabinet, local_id, when = tx.cabinet_id, tx.transaction_id, tx.timestamp
    details = dict(transaction_id=local_id, drawer_id=DRAWER_ID,
                   quantity_before=tx.quantity_before, quantity_after=tx.quantity_after)
    event = _event(cabinet, _message_id(cabinet, 'movement', local_id), when,
                   tx.operation + '_COMPLETED', details, user_id=tx.user_id,
                   medication_id=tx.medication_id, quantity=tx.quantity)
    inventory = _message('INVENTORY', cabinet, _message_id(cabinet, 'stock', local_id), when,
                         {'drawers': [_drawer(tx.medication_id, tx.quantity_after)]})
    return event, inventory


def audit_messages(row):
    cabinet, local_id, when = row['cabinet_id'], row['event_id'], row['timestamp']
    kind = row['event_type']
    if kind == 'AUTHENTICATION':
        kind = 'AUTH_SUCCESS' if row['outcome'] == 'SUCCESS' else 'AUTH_FAILED'
    # The local journal can include attempted badges, operator-entered text
    # and exceptions. Only send structured operational fields to the HMS.
    details = {key: row[key] for key in (
        'outcome', 'decision', 'status', 'operation', 'transaction_id', 'fault_id',
        'fault_type', 'mode', 'previous_mode', 'action', 'recovery_number',
        'requested_quantity', 'confirmed_count', 'previous_quantity',
    ) if type(row.get(key)) in (str, int)}
    if kind.startswith('DRAWER_') or row.get('medication_id'):
        details['drawer_id'] = DRAWER_ID
    quantity = row.get('quantity')
    event = _event(cabinet, _message_id(cabinet, 'audit', local_id), when, kind, details,
                   user_id=row.get('actor_id') or row.get('user_id'),
                   medication_id=row.get('medication_id'), order_id=row.get('order_id'),
                   quantity=quantity if type(quantity) is int and 0 <= quantity < 2**53 else None)
    if kind == 'STOCK_RECONCILED':
        stock = _drawer(row['medication_id'], row['confirmed_count'])
        return event, _message('INVENTORY', cabinet, _message_id(cabinet, 'reconciliation', local_id),
                               when, {'drawers': [stock]})
    return (event,)


def alarm_message(fault, *, cleared=False):
    cabinet, alarm_id, kind = fault['cabinet_id'], fault['event_id'], fault['fault_type']
    raised = _seconds(fault['detected_at'])
    payload = dict(alarm_id=alarm_id, type=kind, raised_at=raised,
                   severity=_SEVERITY[FaultType[kind].severity()])
    if cleared:
        payload['cleared_at'] = _seconds(fault['cleared_at'])
    message_id = _message_id(cabinet, 'clear' if cleared else 'raise', alarm_id)
    return _message('ALARM', cabinet, message_id, payload.get('cleared_at', raised), payload)


def fault_messages(fault):
    cabinet, alarm_id = fault['cabinet_id'], fault['event_id']
    kind = fault['fault_type']
    details = dict(fault=kind, fault_id=alarm_id)
    if kind.startswith(('DRAWER_', 'LOCK_', 'HARDWARE_FEEDBACK_', 'UNLOCK_', 'UNEXPECTED_UNLOCK')):
        details['drawer_id'] = DRAWER_ID
    if fault.get('transaction_id'):
        details['transaction_id'] = fault['transaction_id']
    event = _event(cabinet, _message_id(cabinet, 'fault', alarm_id), fault['detected_at'],
                   'FAULT_DETECTED', details)
    return event, alarm_message(fault)
