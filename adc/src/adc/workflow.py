"""Connect the local UI to sign-in and dispensing, without a Tk dependency."""

import sqlite3
from dataclasses import dataclass

from .authorization import OperatorSession
from .controller import TransitionRejected
from .states import Event, FaultType
from .audit import audited_action


@dataclass(frozen=True)
class RequestSummary:
    status: str
    requested_quantity: int
    operation: str = 'DISPENSE'


class DispenseWorkflow:
    def __init__(self, cabinets, authorization_service):
        self.cabinets = {cabinet.cabinet_id: cabinet for cabinet in cabinets}
        self.cabinet_id = next(iter(self.cabinets))
        self._sign_in = OperatorSession(authorization_service, self.service, cabinet_id=self.cabinet_id)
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
        return self._sign_in

    @property
    def user_id(self):
        return self.sign_in.user_id

    def cabinet_options(self) -> tuple[str, ...]:
        """Return the available ADC identifiers, independently of medications."""
        return tuple(self.cabinets)

    def medication_options(self) -> tuple[tuple[str, str], ...]:
        return self.service.medication_options()

    def _durable(self, action, *args, **kwargs):
        try:
            return action(*args, **kwargs)
        except PermissionError:
            # PermissionError is an OSError subclass, but an ordinary denial is
            # not a disk failure and must not fault a healthy cabinet.
            raise
        except (sqlite3.Error, OSError):
            self.cabinet.report_fault(FaultType.STORAGE_FAULT, 'Unable to read/save workflow records')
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

    @audited_action('SELECT_CABINET')
    def select(self, cabinet_id):
        if self.active:
            raise TransitionRejected('Finish or cancel the active request before selecting another cabinet')
        if cabinet_id not in self.cabinets:
            raise ValueError('Unknown cabinet')
        if cabinet_id == self.cabinet_id:
            return
        self._durable(self.sign_in.select_cabinet, self.cabinets[cabinet_id].dispensing,
                      cabinet_id=cabinet_id)
        self.cabinet_id = cabinet_id
        self.transaction_id = None
        self.last_result = None

    @audited_action('SELECT_MEDICATION')
    def select_medication(self, medication_id):
        self._durable(self.service.select_medication, medication_id)
        self.transaction_id = None
        self.last_result = None

    def login(self, badge_id):
        return self._durable(self.sign_in.login, badge_id)

    @audited_action('LOGOUT')
    def logout(self):
        if self.active:
            raise TransitionRejected('Finish or cancel the active request before signing out')
        self.last_result = None
        self.transaction_id = None
        self._durable(self.sign_in.logout)

    def _actor(self, operation='DISPENSE'):
        return self._durable(self.sign_in.require_user, operation)

    def _request_actor(self):
        request = self.request
        actor = self._actor(request['operation'] if request else 'DISPENSE')
        if request and request['user_id'] != actor:
            raise PermissionError('Only the transaction actor can handle this request')
        return actor

    @staticmethod
    def _quantity(value):
        # Convert entry text; the controller still validates type and range.
        if isinstance(value, str):
            try:
                return int(value)
            except ValueError:
                raise ValueError('Enter a whole number of units') from None
        return value

    @audited_action('REQUEST')
    def begin(self, quantity, operation='DISPENSE'):
        if operation not in ('DISPENSE', 'RESTOCK'):
            raise ValueError('Choose dispensing or restocking')
        actor = self._actor(operation)
        if self.active:
            raise TransitionRejected('A request is already active')
        self.last_result = None
        request = self._durable(self.service.begin, self._quantity(quantity), user_id=actor,
                                operation=operation)
        self.transaction_id = request['transaction_id']
        return request

    @audited_action('DRAWER_OPEN')
    def open_drawer(self):
        self._request_actor()
        if not self.active:
            raise TransitionRejected('Request access first')
        self.cabinet.open_simulated_drawer()
        self._record('DRAWER_OPENED')

    @audited_action('DRAWER_CLOSE')
    def close_drawer(self):
        # Physical closure remains possible after a fault or permission loss.
        self.cabinet.close_simulated_drawer()
        self._record('DRAWER_CLOSED')

    @audited_action('CONFIRMATION')
    def confirm(self, quantity):
        actor = self._request_actor()
        if self.transaction_id is None:
            raise TransitionRejected('Request access first')
        self.last_result = self._durable(
            self.service.confirm, self.transaction_id, self._quantity(quantity), user_id=actor)
        return self.last_result

    @audited_action('CANCELLATION')
    def cancel(self):
        if self.active:
            self.last_result = None
            return self._durable(self.service.cancel, self.transaction_id, user_id=self.user_id)

    @audited_action('RECONCILIATION')
    def reconcile(self, transaction_id, count, reason):
        actor = self._actor('RESTOCK')
        if self.active:
            raise TransitionRejected('Finish or cancel the active request before reconciling stock')
        self._durable(self.service.reconcile, transaction_id, self._quantity(count),
                      user_id=actor, reason=reason)
        self.last_result = None

    @audited_action('MAINTENANCE_ENTRY')
    def enter_maintenance(self):
        self._actor('MAINTENANCE')
        if self.active:
            raise TransitionRejected('Finish or cancel the active request before maintenance')
        return self._durable(self.cabinet.handle, Event.REQUEST_MAINTENANCE,
                             maintenance_authorized=True)

    def recover(self):
        actor = self._actor('MAINTENANCE')
        if self.active:
            raise TransitionRejected('Finish or cancel the active request before recovery')
        return self._durable(self.cabinet.recover, actor)

    def poll(self):
        for cabinet in self.cabinets.values():
            cabinet.check_hardware()

    def alert_snapshot(self):
        """Local active alarms, independent of storage reads and HMS delivery."""
        rank = {'warning': 1, 'error': 2, 'critical': 3}
        faults = [
            {'cabinet_id': cabinet.cabinet_id, 'type': fault.fault_type.name,
             'severity': fault.fault_type.severity()}
            for cabinet in self.cabinets.values() for fault in cabinet.active_faults
        ]
        faults.sort(key=lambda fault: (-rank[fault['severity']], fault['cabinet_id'], fault['type']))
        selected = tuple(f for f in faults if f['cabinet_id'] == self.cabinet_id)
        return {
            'faults': selected,
            'selected_severity': selected[0]['severity'] if selected else None,
            'alarms': tuple(faults),
            'severity': faults[0]['severity'] if faults else None,
        }

    def snapshot(self):
        inventory = self._durable(self.service.refresh)
        request = self.request
        open_requests = self._durable(self.service.open_requests)
        permissions = self.sign_in.permissions
        return {
            'cabinet_id': self.cabinet_id, 'medication_id': inventory.medication_id if inventory else None,
            'medication': inventory.medication_name if inventory else None,
            'stock': inventory.quantity if inventory else None, 'limit': inventory.max_dispense if inventory else None,
            'par_min': inventory.par_min if inventory else None,
            'mode': self.cabinet.state.name, 'user_id': self.user_id,
            'role': self.sign_in.role, 'permissions': permissions,
            'drawer': self.cabinet.drawer_status(),
            'request': RequestSummary(request['status'], request['requested_quantity'],
                                      request['operation']) if request else None,
            'inventory': self._durable(self.service.inventory_snapshot) if 'RESTOCK' in permissions else (),
            'unresolved_requests': tuple(r for r in open_requests if r['status'] == 'UNRESOLVED'),
            'unresolved': any(r['status'] == 'UNRESOLVED' for r in open_requests),
            'faults': tuple(f.fault_type.name for f in self.cabinet.active_faults),
            'result': self.last_result,
        }

    def shutdown(self):
        """Interrupted access remains unresolved; never fabricate completion."""
        self.cancel()
        self.logout()
