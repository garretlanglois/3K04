"""Shared audit payloads, readable file entries and operator-action boundaries."""

from datetime import datetime, timedelta, timezone
from functools import wraps
from inspect import signature
import json
import logging
from uuid import uuid4


def event_payload(event_type, *, cabinet_id, outcome, user_id=None, **details):
    for name, value in (('event_type', event_type), ('cabinet_id', cabinet_id), ('outcome', outcome)):
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f'{name} must be a nonempty string')
    if user_id is not None and (not isinstance(user_id, str) or not user_id.strip()):
        raise ValueError('user_id must be a nonempty string or None')
    return dict(details, event_type=event_type, cabinet_id=cabinet_id, outcome=outcome,
                user_id=user_id, event_id=str(uuid4()),
                timestamp=datetime.now(timezone(timedelta(hours=-5), 'EST')).isoformat())


def log_event(logger, payload):
    """Use the same event ID in SQLite and the readable text log."""
    details = {key: value for key, value in payload.items()
               if key not in ('cabinet_id', 'event_type', 'outcome', 'user_id', 'recovery_number')}
    recovery = payload.get('recovery_number')
    message = '%s | %s | %s | actor=%s%s | %s'
    level = (logging.ERROR if payload.get('outcome') == 'FAILED' else
             logging.INFO if payload.get('outcome') == 'SUCCESS' else logging.WARNING)
    if payload.get('fault_id') and payload.get('action') in ('CRITICAL_FAULT', 'SELF_TEST_FAILED', 'lock_request_failed'):
        level = logging.ERROR
    logger.log(level, message, payload['cabinet_id'], payload['event_type'],
               payload.get('outcome', payload.get('status', 'RECORDED')),
               payload.get('user_id') or 'SYSTEM/UNKNOWN',
               f' | Recovery #{recovery}' if recovery is not None else '',
               json.dumps(details, ensure_ascii=True, sort_keys=True))


def audited_action(action):
    """Record one outcome for an action, including nested workflow/service calls.

    Capture only operational inputs. The cabinet's own mode/fault events remain
    separate evidence, even when they happen during an operator action.
    """
    def decorate(method):
        method_signature = signature(method)

        @wraps(method)
        def run(self, *args, **kwargs):
            cabinet = getattr(self, 'cabinet', self)
            bound = method_signature.bind(self, *args, **kwargs)
            bound.apply_defaults()
            arguments = bound.arguments
            actor = arguments.get('user_id', getattr(self, 'user_id', cabinet._audit_actor))
            actor = actor if isinstance(actor, str) and actor.strip() else None
            fields = {}
            for key in ('transaction_id', 'quantity', 'operation', 'count', 'reason',
                        'cabinet_id', 'medication_id'):
                if key in arguments:
                    value = arguments[key]
                    name = 'requested_' + key if key in ('cabinet_id', 'medication_id') else key
                    fields[name] = value if type(value) in (str, int, float, bool, type(None)) else repr(value)
            if not fields.get('transaction_id'):
                fields['transaction_id'] = getattr(self, 'transaction_id',
                                                   getattr(self, 'active_transaction_id', None))
            service = cabinet.dispensing
            if service:
                fields['medication_id'] = service.inventory.medication_id
            outermost = cabinet._action_depth == 0
            previous_actor = cabinet._audit_actor
            cabinet._action_depth += 1
            if outermost:
                cabinet._audit_actor = actor
            try:
                result = method(self, *args, **kwargs)
            except Exception as exc:
                if outermost:
                    outcome = ('DENIED' if isinstance(exc, PermissionError) else
                               'REJECTED' if isinstance(exc, ValueError) or type(exc) is RuntimeError else 'FAILED')
                    cabinet.record_audit(action + '_' + outcome, outcome=outcome,
                                         user_id=actor, **dict(fields, reason=str(exc)))
                raise
            else:
                if outermost:
                    if isinstance(result, dict) and 'transaction_id' in result:
                        fields['transaction_id'] = result['transaction_id']
                        fields['request_status'] = result['status']
                        fields['operation'] = result['operation']
                    elif hasattr(result, 'transaction_id'):
                        fields['transaction_id'] = result.transaction_id
                    cabinet.record_audit(action, outcome='SUCCESS', user_id=actor, **fields)
                return result
            finally:
                cabinet._action_depth -= 1
                cabinet._audit_actor = previous_actor
        return run
    return decorate
