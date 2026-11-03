"""Connect the local UI to sign-in and dispensing, without a Tk dependency."""

import sqlite3
from dataclasses import dataclass
from datetime import datetime

from .authorization import DemoSignIn
from .controller import EST, TransitionRejected
from .models import Fault
from .states import Event, FaultType


@dataclass(frozen=True)
class RequestSummary:
    status: str
    requested_quantity: int


class DispenseWorkflow:
    def __init__(self, cabinets, authorization_service):
        self.cabinets = {cabinet.cabinet_id: cabinet for cabinet in cabinets}
        self.cabinet_id = next(iter(self.cabinets))
        self._sign_ins = {
            key: DemoSignIn(authorization_service, cabinet.dispensing, cabinet_id=key)
            for key, cabinet in self.cabinets.items()
        }
        self.transaction_id = None
        self.last_result = None

    @property
    def cabinet(self):
        return self.cabinets[self.cabinet_id]

    @property
    def service(self):
        return self.cabinet.dispensing

    @property
    def sign_in(self):
        return self._sign_ins[self.cabinet_id]

    @property
    def user_id(self):
        return self.sign_in.user_id

    def cabinet_options(self) -> tuple[tuple[str, str], ...]:
        """Return cabinet IDs and medication names for the selector."""
        return tuple((key, cabinet.dispensing.inventory.medication_name)
                     for key, cabinet in self.cabinets.items())

    def _durable(self, action, *args, **kwargs):
        try:
            return action(*args, **kwargs)
        except PermissionError:
            # PermissionError is an OSError subclass, but an ordinary denial is
            # not a disk failure and must not fault a healthy cabinet.
            raise
        except (sqlite3.Error, OSError):
            self.cabinet.handle(
                Event.CRITICAL_FAULT, detail='Unable to read/save workflow records',
                fault=Fault(FaultType.STORAGE_FAULT, self.cabinet_id, datetime.now(EST)))
            raise

    @property
    def request(self):
        return self._durable(self.service.request, self.transaction_id) if self.transaction_id else None

    @property
    def active(self):
        request = self.request
        return request is not None and request['status'] == 'ACTIVE'

    def _record(self, event_type):
        return self._durable(
            self.service.record_event, event_type, cabinet_id=self.cabinet_id,
            user_id=self.user_id, outcome='SUCCESS', transaction_id=self.transaction_id)

    def select(self, cabinet_id):
        if self.user_id is not None or self.active:
            raise TransitionRejected('Sign out before selecting another medication/cabinet')
        if cabinet_id not in self.cabinets:
            raise ValueError('Unknown cabinet')
        self.cabinet_id = cabinet_id
        self.transaction_id = None
        self.last_result = None

    def login(self, badge_id):
        return self._durable(self.sign_in.login, badge_id)

    def logout(self):
        if self.active:
            raise TransitionRejected('Finish or cancel the active request before signing out')
        self.last_result = None
        self.transaction_id = None
        self._durable(self.sign_in.logout)

    def _actor(self):
        return self._durable(self.sign_in.require_user, 'DISPENSE')

    @staticmethod
    def _quantity(value):
        # Convert entry text; the controller still validates type and range.
        if isinstance(value, str):
            try:
                return int(value)
            except ValueError:
                raise ValueError('Enter a whole number of units') from None
        return value

    def begin(self, quantity):
        actor = self._actor()
        if self.active:
            raise TransitionRejected('A request is already active')
        self.last_result = None
        try:
            request = self._durable(self.service.begin, self._quantity(quantity), user_id=actor)
        except ValueError as exc:
            self._durable(self.service.record_event, 'REQUEST_REJECTED',
                          cabinet_id=self.cabinet_id, user_id=actor, outcome='REJECTED',
                          reason=str(exc), requested_quantity=quantity)
            raise
        self.transaction_id = request['transaction_id']
        return request

    def open_drawer(self):
        self._actor()
        if not self.active:
            raise TransitionRejected('Request access first')
        self.cabinet.open_simulated_drawer()
        self._record('DRAWER_OPENED')

    def close_drawer(self):
        # Physical closure remains possible after a fault or permission loss.
        self.cabinet.close_simulated_drawer()
        self._record('DRAWER_CLOSED')

    def confirm(self, quantity):
        actor = self._actor()
        if self.transaction_id is None:
            raise TransitionRejected('Request access first')
        self.last_result = self._durable(
            self.service.confirm, self.transaction_id, self._quantity(quantity), user_id=actor)
        return self.last_result

    def cancel(self):
        if self.active:
            self.last_result = None
            return self._durable(self.service.cancel, self.transaction_id, user_id=self.user_id)

    def poll(self):
        for cabinet in self.cabinets.values():
            cabinet.check_hardware()

    def alert_snapshot(self):
        """Local active alarms, independent of storage reads and HMS delivery."""
        rank = {'warning': 1, 'error': 2, 'critical': 3}
        faults = tuple(
            {'cabinet_id': cabinet.cabinet_id, 'type': fault.fault_type.name,
             'severity': fault.fault_type.severity()}
            for cabinet in self.cabinets.values() for fault in cabinet.active_faults
        )
        faults = tuple(sorted(faults, key=lambda f: (-rank[f['severity']], f['cabinet_id'], f['type'])))
        selected = tuple(f for f in faults if f['cabinet_id'] == self.cabinet_id)
        return {
            'faults': selected,
            'selected_severity': max((f['severity'] for f in selected), key=rank.get, default=None),
            'alarms': faults,
            'severity': max((f['severity'] for f in faults), key=rank.get, default=None),
        }

    def snapshot(self):
        inventory = self._durable(self.service.refresh)
        request = self.request
        open_requests = self._durable(self.service.open_requests)
        return {
            'cabinet_id': self.cabinet_id, 'medication': inventory.medication_name,
            'stock': inventory.quantity, 'limit': inventory.max_dispense,
            'mode': self.cabinet.state.name, 'user_id': self.user_id,
            'drawer': self.cabinet.drawer_status(),
            'request': RequestSummary(request['status'], request['requested_quantity']) if request else None,
            'unresolved': any(r['status'] == 'UNRESOLVED' for r in open_requests),
            'faults': tuple(f.fault_type.name for f in self.cabinet.active_faults),
            'result': self.last_result,
        }

    def shutdown(self):
        """Interrupted access remains unresolved; never fabricate completion."""
        self.cancel()
        self.logout()
