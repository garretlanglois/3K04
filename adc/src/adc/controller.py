"""Manage cabinet modes, drawer safety and dispensing transactions."""

import logging
import sqlite3
import time
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from typing import Protocol
from uuid import uuid4

from .states import Event, State, FaultType
from .models import Fault, InventoryRecord, InventoryTransaction, InventoryDataError, positive_quantity
from .storage import FaultStore, InventoryStore
from .audit import audited_action, event_payload, log_event


EST = timezone(timedelta(hours=-5), "EST")

class DrawerHardware(Protocol):
    drawers: list

    def lock_all(self) -> None:
        """Request all locks to engage; raise an exception if the request fails."""


@dataclass(frozen=True)
class AuditEntry:
    timestamp: datetime
    event: str
    previous: State
    current: State
    accepted: bool
    detail: str
    fault: Fault | None = None
    cabinet_id: str = ''
    user_id: str | None = None
    recovery_number: int | None = None

class TransitionRejected(ValueError):
    """An event is invalid in this mode, or its authorization guard failed."""


class HardwareSafetyError(RuntimeError):
    """The lock request failed. The controller remains in Fault mode."""


class CabinetStateMachine:
    """Single-threaded mode controller; call from one application event loop.

    Owns drawer commands, feedback checks and mode transitions.
    """

    _TRANSITIONS = {
        (State.SELF_TEST, Event.SELF_TEST_PASSED): State.NORMAL,
        (State.SELF_TEST, Event.SELF_TEST_FAILED): State.FAULT,
        (State.NORMAL, Event.REQUEST_MAINTENANCE): State.MAINTENANCE,
        (State.FAULT, Event.REQUEST_MAINTENANCE): State.MAINTENANCE,
        (State.MAINTENANCE, Event.MAINTENANCE_COMPLETED): State.SELF_TEST,
    }

    def __init__(self, hardware: DrawerHardware, logger: logging.Logger,
                 *, cabinet_id: str = 'CAB1', store: FaultStore | None = None):
        self.logger = logger
        self._hardware = hardware
        self.cabinet_id = cabinet_id
        self._store = store
        self._active_faults = {f.fault_type: f for f in store.active(cabinet_id)} if store else {}
        self._state = State.SELF_TEST
        if self._active_faults:
            self._state = State.FAULT
        self._audit: list[AuditEntry] = []
        self.dispensing: Dispensing | None = None
        self._dispense_status = 'IDLE'
        self._access_expected = False
        self._action_depth = 0
        self._audit_actor = None
        self._recovery_number = None
        self._handling_audit_failure = False
        if store:
            for payload in store.interrupt_recoveries(cabinet_id):
                log_event(self.logger, payload)
        self._record("startup", self.state, True, "Startup requires self-test")
        for fault in self.active_faults:
            self._display_fault(fault, 'Restored active fault')
        self._secure_after_fault()

    @property
    def state(self) -> State:
        return self._state

    @property
    def dispensing_allowed(self) -> bool:
        """Mode-level permission only; user, stock and quantity checks still apply."""
        return self.state is State.NORMAL

    @property
    def dispense_status(self) -> str:
        return self._dispense_status

    @property
    def audit(self) -> tuple[AuditEntry, ...]:
        return tuple(self._audit)

    @property
    def active_faults(self) -> tuple[Fault, ...]:
        return tuple(self._active_faults.values())

    def _display_fault(self, fault: Fault, detail: str) -> None:
        print(f'ADC {fault.cabinet_id}: {fault.fault_type.name} | '
              f'Detected: {fault.detected_at.isoformat()} | {detail}', flush=True)

    def _activate_fault(self, fault: Fault, detail: str) -> bool:
        """Return False for the same ongoing fault; keep its first timestamp."""
        if fault.cabinet_id != self.cabinet_id:
            raise ValueError('Fault belongs to a different ADC')
        self._state = State.FAULT
        if fault.fault_type in self._active_faults:
            return False
        self._active_faults[fault.fault_type] = fault
        self._display_fault(fault, detail)
        if self._store:
            try:
                fault = self._store.save(fault)
                self._active_faults[fault.fault_type] = fault
            except (sqlite3.Error, OSError) as exc:
                storage_fault = Fault(FaultType.STORAGE_FAULT, self.cabinet_id, datetime.now(EST))
                self._active_faults.setdefault(FaultType.STORAGE_FAULT, storage_fault)
                self._display_fault(storage_fault, f'Fault NOT saved or queued: {exc}')
        return True

    def _secure_after_fault(self) -> None:
        try:
            self._lock_all()
        except HardwareSafetyError as exc:
            # State is Fault. Keep monitoring even when the drawer cannot secure.
            print(f'ADC {self.cabinet_id}: UNSECURED — {exc}', flush=True)

    def _hardware_problem(self):
        """Read simulated fault signals; priority goes to critical hazards."""
        for drawer in self._hardware.drawers:
            if drawer.critical_hazard:
                return FaultType.CRITICAL_HAZARD, 'Critical hardware hazard detected'
            if drawer.startup_error:
                return FaultType.SELF_TEST_FAILED, 'Simulated startup diagnostic failed'
            if drawer.sensor_failed:
                return FaultType.HARDWARE_FEEDBACK_MISSING, 'Drawer sensor failed; feedback is unavailable'
            if drawer.feedback_conflict or (drawer.isOpen and drawer.locked):
                return FaultType.HARDWARE_FEEDBACK_CONFLICT, 'Contradictory drawer/lock feedback'
            if (drawer.command_target is not None and drawer.locked != drawer.command_target
                    and time.monotonic() - drawer.command_started >= 1.0):
                return FaultType.LOCK_RESPONSE_TIMEOUT, 'Lock/unlock feedback missed its 1-second deadline'
            if self.state is State.NORMAL and not drawer.locked and not self._access_expected:
                return FaultType.UNEXPECTED_UNLOCK, 'ADC unlocked without authorized access'
        return None

    def report_fault(self, fault_type: FaultType, detail: str) -> None:
        """Report a fault for this cabinet through its normal safety and audit path."""
        fault = Fault(fault_type, self.cabinet_id, datetime.now(EST))
        self.handle(Event.CRITICAL_FAULT, detail=detail, fault=fault)

    def _report_hardware_problem(self) -> bool:
        problem = self._hardware_problem()
        if problem is None:
            return False
        self.report_fault(*problem)
        return True

    def run_self_test(self) -> State:
        """Check simulator signals and locks before allowing Normal mode."""
        if self.state is not State.SELF_TEST:
            self._record('SELF_TEST_REJECTED', self.state, False, 'Self-test must start in Self-Test mode')
            raise TransitionRejected('Self-test must start in Self-Test mode')
        if self._report_hardware_problem():
            return self.state
        self._secure_after_fault()
        if self.state is State.SELF_TEST:
            self.handle(Event.SELF_TEST_PASSED)
        return self.state

    def start_simulated_dispense(self, *, authorized: bool = False) -> bool:
        """Exercise hardware access only; no medication or inventory is changed.

        The caller supplies a trusted authorization decision, as with maintenance.
        Full credential/quantity/persistence checks belong to transaction work.
        """
        if not authorized or not self.dispensing_allowed:
            self._record('dispense_denied', self.state, False, 'Authorization and Normal mode required')
            return False
        if self._dispense_status == 'ACTIVE':
            return False
        if self._report_hardware_problem():
            return False
        if len(self._hardware.drawers) != 1:
            raise ValueError('The simulation requires exactly one ADC drawer')
        drawer = self._hardware.drawers[0]
        self._access_expected = True
        drawer.unlock()
        if drawer.locked:
            self._dispense_status = 'ABORTED'
            self._access_expected = False
            self.report_fault(FaultType.UNLOCK_FAILED,
                              'Unlock requested but feedback still reports locked; request aborted')
            return False
        self._dispense_status = 'ACTIVE'
        self._record('simulated_dispense_started', self.state, True, 'Hardware access granted; no inventory transaction')
        return True

    def check_hardware(self) -> None:
        """Poll simulator signals as well as the existing open timer."""
        if not self._report_hardware_problem():
            self.check_drawer_open_state()

    def drawer_status(self) -> dict:
        """Expose simulator feedback without giving the UI the hardware object."""
        if len(self._hardware.drawers) != 1:
            raise ValueError('The simulation requires exactly one ADC drawer')
        drawer = self._hardware.drawers[0]
        if drawer.sensor_failed or drawer.feedback_conflict:
            return {'open': None, 'locked': None}
        return {'open': drawer.isOpen, 'locked': drawer.locked}

    @audited_action('DRAWER_OPEN')
    def open_simulated_drawer(self) -> None:
        """Simulate physical access after the transaction service grants release."""
        self.check_hardware()
        if not self.dispensing_allowed or self._dispense_status != 'ACTIVE':
            raise TransitionRejected('An active request in Normal mode is required')
        if self.dispensing and self.dispensing.active_transaction_id:
            self.dispensing.validate_active_access()
        self.drawer_status()  # Validate the single-drawer simulator configuration.
        self._hardware.drawers[0].open()

    @audited_action('DRAWER_CLOSE')
    def close_simulated_drawer(self) -> None:
        """Allow physical closure even in Fault; this does not complete a request."""
        self.drawer_status()
        drawer = self._hardware.drawers[0]
        drawer.close()
        drawer.lock()
        self.check_hardware()

    def validate_access_request(self) -> None:
        """Check drawer preconditions before the service saves an access request."""
        if self._dispense_status == 'ACTIVE':
            raise TransitionRejected('An operation is already active')
        drawer = self._transaction_drawer()
        if drawer.isOpen or not drawer.locked:
            raise TransitionRejected('ADC must be closed and locked before beginning')

    @audited_action('DRAWER_RELEASE')
    def release_drawer(self, transaction_id: str) -> None:
        """Release the drawer for the service's durably recorded request."""
        if not self.dispensing_allowed or self.active_faults:
            raise TransitionRejected('Normal mode required')
        active_id = self.dispensing.active_transaction_id if self.dispensing else None
        if active_id is None or active_id != transaction_id:
            raise TransitionRejected('A recorded access request is required')
        self.validate_access_request()
        drawer = self._transaction_drawer()
        drawer.access_observed = False
        self._access_expected = True
        self._dispense_status = 'ACTIVE'
        drawer.unlock()

    def verify_drawer_access(self) -> None:
        """Require observed opening and confirmed closure and locking."""
        drawer = self._transaction_drawer()
        if not drawer.access_observed:
            raise TransitionRejected('Open the drawer before confirming medication handling')
        if drawer.isOpen:
            raise TransitionRejected('Close the drawer before confirmation')
        if drawer.command_target is not True:
            drawer.lock()
        if not drawer.locked:
            raise TransitionRejected('Awaiting lock feedback; monitor and retry confirmation')

    def complete_access(self) -> None:
        self._access_expected = False
        self._dispense_status = 'COMPLETED'

    def cancel_access(self) -> None:
        self._dispense_status = 'ABORTED_UNRESOLVED'

    def drawers_secured(self) -> bool:
        return bool(self._hardware.drawers) and all(
            not drawer.isOpen and drawer.locked for drawer in self._hardware.drawers
        )

    def secure_for_reconciliation(self) -> None:
        if self._hardware_problem():
            raise TransitionRejected('Repair sensor/hazard conditions before reconciling stock')
        self._secure_after_fault()
        if not self.drawers_secured():
            raise TransitionRejected('Close and secure the drawer before confirming its count')

    def check_fault_records(self) -> None:
        if self._store:
            self._store.pending()
            self._store.check_health()

    def _prepare_maintenance_entry(self, event: Event) -> None:
        """Require confirmed closure/locking before changing mode; never wait here."""
        if len(self._hardware.drawers) != 1:
            self._reject(event, 'Exactly one cabinet drawer must be configured')
        drawer = self._hardware.drawers[0]
        if drawer.sensor_failed or drawer.feedback_conflict or (drawer.isOpen and drawer.locked):
            self._report_hardware_problem()
            self._reject(event, 'Reliable closed-and-locked feedback is required for maintenance')
        if drawer.isOpen:
            self._reject(event, 'Close the cabinet before entering maintenance')
        # Cancel any pending unlock. Preserve an existing lock command's deadline
        # when an operator retries while waiting for feedback.
        if not drawer.locked or drawer.command_target is False:
            if drawer.command_target is not True:
                self._lock_all()
            if not drawer.locked:
                self._reject(event, 'Waiting for lock confirmation; monitor and retry maintenance')

    def _transaction_drawer(self):
        if len(self._hardware.drawers) != 1:
            raise InventoryDataError('Exactly one drawer must be configured for an ADC')
        return self._hardware.drawers[0]

    def recover(self, user_id: str) -> State:
        """Keep one numbered history for the entire attempt, including denials."""
        if self._store is None:
            raise TransitionRejected('Recovery requires durable fault storage')
        if not isinstance(user_id, str) or not user_id.strip():
            self.record_audit('RECOVERY_REJECTED', outcome='REJECTED', reason='A staff ID is required')
            raise ValueError('A staff ID is required')
        previous_actor = self._audit_actor
        try:
            payload = self._store.start_recovery(self.cabinet_id, user_id,
                                                  [fault.event_id for fault in self.active_faults])
        except (sqlite3.Error, OSError):
            self.logger.error('%s | AUDIT_NOT_SAVED | RECOVERY_STARTED | actor=%s', self.cabinet_id, user_id)
            self._audit_storage_failure()
            raise
        self._recovery_number = payload['recovery_number']
        self._audit_actor = user_id
        log_event(self.logger, payload)
        authorized = False
        try:
            if self.dispensing is None or not self.dispensing.authorization.check_operation(user_id, 'MAINTENANCE'):
                raise PermissionError('Maintenance permission required')
            authorized = True
            self._access_expected = False
            if self.state is State.FAULT:
                self.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
            self.handle(Event.MAINTENANCE_COMPLETED, maintenance_authorized=True)
            result = self.run_self_test()
            if result is not State.NORMAL:
                raise HardwareSafetyError('Recovery self-test did not reach Normal mode')
        except Exception as exc:
            if authorized and self.state in (State.MAINTENANCE, State.SELF_TEST):
                previous = self.state
                self._state = State.FAULT
                self._record('RECOVERY_ABORTED', previous, False, str(exc))
            status = ('DENIED' if isinstance(exc, PermissionError) else
                      'REJECTED' if isinstance(exc, ValueError) else 'FAILED')
            self._finish_recovery(status, str(exc))
            raise
        else:
            self._finish_recovery('COMPLETED')
            return result
        finally:
            self._recovery_number = None
            self._audit_actor = previous_actor

    def _finish_recovery(self, status, reason=''):
        try:
            payload = self._store.finish_recovery(self._recovery_number, status, reason)
        except (sqlite3.Error, OSError):
            self.logger.error('%s | AUDIT_NOT_SAVED | RECOVERY_%s | Recovery #%s | reason=%r',
                              self.cabinet_id, status, self._recovery_number, reason)
            self._audit_storage_failure()
            raise
        log_event(self.logger, payload)

    def check_drawer_open_state(self) -> None:
        """Check if any drawer has been open too long and transition to Fault if so."""
        for drawer in self._hardware.drawers:
            if drawer.is_open_too_long:
                self.report_fault(FaultType.DRAWER_OPEN_TIMEOUT,
                                  'Drawer open too long; close the drawer and request authorized recovery')

    def handle(
        self,
        event: Event,
        *,
        maintenance_authorized: bool = False,
        detail: str = "",
        fault : Fault | None = None,
    ) -> State:
        """Event handler, handle one event and return the new state.

        Only trusted authentication code should set maintenance_authorized.
        SELF_TEST_PASSED must come from completed hardware/safety checks.
        MAINTENANCE_COMPLETED means work is finished, not that safety is proven:
        a fresh self-test is required before dispensing can resume.
        """
        if not isinstance(event, Event):
            raise TypeError("event must be an Event")
        if fault is not None and event not in (Event.CRITICAL_FAULT, Event.SELF_TEST_FAILED):
            raise ValueError('A fault record must accompany a fault event')

        previous = self.state
        if event is Event.CRITICAL_FAULT:
            target = State.FAULT
        else:
            target = self._TRANSITIONS.get((previous, event))

        if target is None:
            self._reject(event, f"{event.name} is invalid in {previous.name}")

        if event in (Event.REQUEST_MAINTENANCE, Event.MAINTENANCE_COMPLETED):
            if not maintenance_authorized:
                self._reject(event, "Maintenance permission is required")
            if event is Event.REQUEST_MAINTENANCE and self._dispense_status == 'ACTIVE':
                self._reject(event, 'Cannot start maintenance during simulated medication access')
            if event is Event.REQUEST_MAINTENANCE:
                self._prepare_maintenance_entry(event)

        if event is Event.SELF_TEST_PASSED:
            if self.dispensing is not None:
                self.dispensing.validate_recovery()
            if self.active_faults or self._hardware_problem() or any(
                d.isOpen or not d.locked for d in self._hardware.drawers
            ):
                self._reject(event, 'Hardware checks must pass before entering Normal')

        if event is Event.MAINTENANCE_COMPLETED:
            if self.dispensing is not None:
                self.dispensing.validate_recovery()
            else:
                self._reject(event, 'Inventory/storage recovery requires a configured inventory service')
            if self._recovery_number is not None:
                self.record_audit('STORAGE_HEALTH_VERIFIED', outcome='SUCCESS', user_id=self._audit_actor,
                                  stores=['inventory', 'faults'])

        if event is Event.MAINTENANCE_COMPLETED and self.active_faults:
            if self._hardware_problem() or any(d.lock_failure or d.unlock_failure for d in self._hardware.drawers):
                self._reject(event, 'Clear the simulated hardware failures before recovery')
            if any(d.isOpen or not d.locked for d in self._hardware.drawers):
                self._reject(event, 'Drawer must be confirmed closed and locked')
            if self._store:
                if self._recovery_number is None or self._audit_actor is None:
                    self._reject(event, 'Use recover(user_id) to record who clears faults')
                try:
                    self._store.pending()  # Verify storage can be read before clearing faults.
                    clearances = self._store.resolve(self.cabinet_id, user_id=self._audit_actor,
                                                     recovery_number=self._recovery_number)
                except (sqlite3.Error, OSError):
                    self._state = State.FAULT
                    raise
                for payload in clearances:
                    log_event(self.logger, payload)
            self._active_faults.clear()

        if fault is None and event in (Event.CRITICAL_FAULT, Event.SELF_TEST_FAILED):
            fault_type = (FaultType.CRITICAL_HAZARD if event is Event.CRITICAL_FAULT
                          else FaultType.SELF_TEST_FAILED)
            fault = Fault(fault_type, self.cabinet_id, datetime.now(EST))
        was_active = target is State.FAULT and self._dispense_status == 'ACTIVE'
        if was_active:
            self._dispense_status = 'ABORTED_UNRESOLVED'
        if target is State.FAULT:
            self._state = State.FAULT
            self._access_expected = False
            secure = fault is None or fault.fault_type not in self._active_faults
            transaction_id = self.dispensing.active_transaction_id if self.dispensing else None
            never_unlocked = False
            if transaction_id is not None:
                drawer = self._transaction_drawer()
                never_unlocked = (not drawer.sensor_failed and not drawer.feedback_conflict
                                  and drawer.locked and not drawer.access_observed
                                  and drawer.command_target is False)
                self._dispense_status = 'ABORTED' if never_unlocked else 'ABORTED_UNRESOLVED'
                if fault is not None:
                    fault = replace(fault, transaction_id=transaction_id)
            # Capture feedback before locking and issue the safety command before writing the outcome.
            if secure:
                self._secure_after_fault()
            if transaction_id is not None:
                self.dispensing.abort_for_fault(detail, never_unlocked=never_unlocked)
            if was_active:
                self._record('simulated_dispense_aborted', previous, False,
                             ('Request aborted before access' if self._dispense_status == 'ABORTED'
                              else 'Stopped hardware access; medication outcome is unconfirmed'), fault)
        if fault is not None:
            if not self._activate_fault(fault, detail):
                return self.state

        self._state = target
        self._record(event.name, previous, True, detail, fault)

        # Disable dispensing before requesting locks. If hardware fails, remain
        # in Fault and propagate an error rather than claiming locks are secure.
        if target not in (State.NORMAL, State.FAULT):
            self._secure_after_fault()
        return self.state

    def _reject(self, event: Event, reason: str) -> None:
        self._record(event.name, self.state, False, reason)
        raise TransitionRejected(reason)

    def _lock_all(self) -> None:
        try:
            self._hardware.lock_all()
        except Exception as exc:
            previous = self.state
            self._state = State.FAULT
            fault = Fault(FaultType.LOCK_REQUEST_FAILED, self.cabinet_id, datetime.now(EST))
            if self._activate_fault(fault, 'Drawer remains unsecured: ' + str(exc)):
                self._record("lock_request_failed", previous, False, str(exc), fault)
            raise HardwareSafetyError("Unable to request all locks; ADC is in Fault") from exc

    def _record(self, event: str, previous: State, accepted: bool, detail: str, fault: Fault | None = None) -> None:
        entry = AuditEntry(datetime.now(EST), event, previous, self.state, accepted, detail, fault,
                           self.cabinet_id, self._audit_actor, self._recovery_number)
        self._audit.append(entry)
        safety_event = self.state is State.FAULT
        try:
            self.record_audit('MODE_CHANGED' if previous is not self.state else 'CONTROLLER_EVENT',
                              outcome='SUCCESS' if accepted else 'REJECTED', user_id=self._audit_actor,
                              action=event, previous_mode=previous.name, mode=self.state.name,
                              reason=detail, fault_id=fault.event_id if fault else None,
                              fault_type=fault.fault_type.name if fault else None,
                              transaction_id=fault.transaction_id if fault else None)
        except (sqlite3.Error, OSError):
            # Continue fault monitoring even when its evidence cannot be saved.
            if not safety_event:
                raise

    def record_audit(self, event_type, *, outcome, user_id=None, **details):
        fields = dict(details, cabinet_id=self.cabinet_id, outcome=outcome, user_id=user_id,
                      recovery_number=self._recovery_number)
        fields.setdefault('mode', self.state.name)
        try:
            payload = (self._store.record_event(event_type, **fields) if self._store else
                       event_payload(event_type, **fields))
        except (sqlite3.Error, OSError):
            self.logger.error('%s | AUDIT_NOT_SAVED | action=%s | fields=%r',
                              self.cabinet_id, event_type, fields)
            self._audit_storage_failure()
            raise
        log_event(self.logger, payload)
        return payload

    def _audit_storage_failure(self):
        """Fail closed without recursively trying to journal a failed journal."""
        if self._handling_audit_failure:
            return
        self._handling_audit_failure = True
        try:
            self._access_expected = False
            transaction_id = self.dispensing.active_transaction_id if self.dispensing else None
            self._activate_fault(Fault(FaultType.STORAGE_FAULT, self.cabinet_id, datetime.now(EST),
                                       transaction_id=transaction_id),
                                 'Audit storage unavailable; standard access blocked')
            self._secure_after_fault()
            if transaction_id is not None:
                self._dispense_status = 'ABORTED_UNRESOLVED'
                self.dispensing.abort_for_fault('Audit storage unavailable during access', never_unlocked=False)
        finally:
            self._handling_audit_failure = False


class Dispensing:
    """Coordinate medication access and confirmed stock movements.

    begin() saves intent before unlocking. confirm() requires observed drawer
    access, matching operator confirmation, and closed/locked feedback.
    SQLite saves the new stock and transaction in the same commit.
    """

    def __init__(self, inventory: InventoryRecord | list[InventoryRecord], store: InventoryStore,
                 cabinet: CabinetStateMachine, authorization_service):
        records = [inventory] if isinstance(inventory, InventoryRecord) else list(inventory)
        if not records or any(not isinstance(record, InventoryRecord) for record in records):
            raise TypeError('Expected one or more InventoryRecords or medication subclasses')
        if any(record.cabinet_id != cabinet.cabinet_id for record in records):
            raise ValueError('Inventory must belong to this ADC')
        self._inventories = {record.medication_id: record for record in records}
        if len(self._inventories) != len(records):
            raise ValueError('Medication IDs must be unique within an ADC')
        self.inventory = records[0]
        self._store = store
        self.cabinet = cabinet
        self.authorization = authorization_service
        self._cabinet_id = cabinet.cabinet_id
        self._medication_id = self.inventory.medication_id
        self.last_transaction_id: str | None = None
        self._active_id: str | None = None
        self.inventory_uncertain = False
        if self._store.config_items(self._cabinet_id, 'MEDICATIONS') is None:
            for record in records:
                self._store.register(record)
        self.refresh()
        # Reopening the app never repeats an unlock command.
        for request in self.open_requests():
            if request['status'] == 'ACTIVE':
                status = 'UNRESOLVED' if request['access_possible'] else 'CANCELLED'
                self._store.set_outcome(request['transaction_id'], status, 'Application restarted')
        if self.open_requests():
            self.cabinet.report_fault(FaultType.INVENTORY_FAULT, 'Interrupted transaction needs stock reconciliation')

    def medication_options(self) -> tuple[tuple[str, str], ...]:
        """Read the latest complete formulary, falling back to the initial cabinet catalog."""
        meds = self._store.config_items(self._cabinet_id, 'MEDICATIONS')
        if meds is not None:
            return tuple((med['medication_id'], med['name']) for med in meds)
        return tuple((key, record.medication_name) for key, record in self._inventories.items())

    def inventory_snapshot(self) -> tuple[InventoryRecord, ...]:
        """Read every medication's current stock without changing selection."""
        return tuple(self._store.get(self._cabinet_id, key) for key, _ in self.medication_options())

    @audited_action('SELECT_MEDICATION')
    def select_medication(self, medication_id: str) -> None:
        """Change the selected stock record only when no access request is active."""
        if medication_id not in dict(self.medication_options()):
            raise ValueError('Unknown medication for this ADC')
        if self._active_id is not None or any(r['status'] == 'ACTIVE' for r in self.open_requests()):
            raise TransitionRejected('Finish or cancel the active request before selecting another medication')
        self._store.get(self._cabinet_id, medication_id)
        self._medication_id = medication_id
        self.refresh()

    @property
    def active_transaction_id(self) -> str | None:
        return self._active_id

    def request(self, transaction_id: str) -> dict | None:
        request = self._store.request(transaction_id)
        if request and request['cabinet_id'] == self._cabinet_id:
            return request
        return None

    def validate_active_access(self):
        request = self.request(self._active_id)
        self._store.allowed_stock(self._cabinet_id, request['medication_id'], request['user_id'],
                                  request['operation'], request['requested_quantity'])

    def open_requests(self) -> tuple[dict, ...]:
        return self._store.open_requests(self._cabinet_id)

    def record_event(self, event_type: str, *, cabinet_id: str, **details) -> dict:
        if cabinet_id != self._cabinet_id:
            raise ValueError('Event belongs to a different ADC')
        payload = self._store.record_event(event_type, cabinet_id=cabinet_id, **details)
        log_event(self.cabinet.logger, payload)
        return payload

    def _guard(self, user_id, operation):
        if not self.authorization.check_operation(user_id, operation):
            raise PermissionError('Operation is not authorized')
        self.cabinet.check_hardware()
        if self.cabinet.state is not State.NORMAL or self.cabinet.active_faults:
            raise TransitionRejected('Normal mode required')

    @audited_action('REQUEST')
    def begin(self, quantity: int, *, user_id: str, operation='DISPENSE', transaction_id=None):
        """Validate and save intent, then issue ONE unlock. Never subtract stock here."""
        request_id = transaction_id if transaction_id is not None else str(uuid4())
        self.last_transaction_id = request_id
        try:
            positive_quantity(quantity)
            if not self.authorization.check_operation(user_id, operation):
                raise PermissionError('Operation is not authorized')
            old = self._store.request(request_id)
            if old is not None:
                if (old['cabinet_id'], old['medication_id'], old['user_id'], old['operation'], old['requested_quantity']) != (
                    self._cabinet_id, self._medication_id, user_id, operation, quantity):
                    raise ValueError('Transaction ID belongs to a different request')
                return old  # ACTIVE/COMPLETED/UNRESOLVED: report, never replay hardware.
            self._guard(user_id, operation)
            self.cabinet.validate_access_request()
            request, created = self._store.begin_access(self._cabinet_id, self._medication_id,
                                                       quantity, operation, user_id, request_id)
            if not created:
                return request
            self._active_id = request_id
            self._store.mark_access_possible(request_id)
            try:
                self.cabinet.release_drawer(request_id)
            except TransitionRejected as exc:
                self.cabinet.report_fault(FaultType.INVENTORY_FAULT, f'Cannot release drawer for {request_id}: {exc}')
                raise
            return self._store.request(request_id)
        except InventoryDataError as exc:
            self.cabinet.report_fault(FaultType.INVENTORY_FAULT, str(exc))
            raise
        except PermissionError:
            raise
        except (sqlite3.Error, OSError):
            self.cabinet.report_fault(FaultType.STORAGE_FAULT, f'Cannot persist request {request_id}; access blocked')
            raise

    @audited_action('CONFIRMATION')
    def confirm(self, transaction_id: str, quantity: int, *, user_id: str):
        """Complete a matching quantity after drawer access and closure.

        A quantity mismatch requires reconciliation. Incomplete drawer feedback
        rejects completion; retry the same ID once the required feedback exists.
        """
        try:
            request = self._store.request(transaction_id)
            if request is None or request['cabinet_id'] != self._cabinet_id or request['medication_id'] != self._medication_id:
                raise ValueError('Unknown transaction for this ADC/medication')
            if request['user_id'] != user_id:
                raise PermissionError('Only the transaction actor can confirm')
            if request['status'] == 'COMPLETED':
                return self._store.change_quantity(self._cabinet_id, self._medication_id, quantity,
                    operation=request['operation'], user_id=user_id, transaction_id=transaction_id)
            if request['status'] != 'ACTIVE' or self._active_id != transaction_id:
                raise TransitionRejected('Transaction is not active; reconcile uncertain outcomes')
            if type(quantity) is not int or quantity < 0:
                raise ValueError('Confirmed quantity must be a nonnegative whole number')
            self._guard(user_id, request['operation'])
            if quantity != request['requested_quantity']:
                self.cabinet.report_fault(
                    FaultType.INVENTORY_FAULT,
                    'Confirmed quantity differs from the authorized request; reconcile actual stock')
                self.refresh()
                raise TransitionRejected('Quantity mismatch: transaction UNRESOLVED; stock reconciliation required')
            self.cabinet.verify_drawer_access()
            result = self._change(quantity, request['operation'], user_id, transaction_id)
            self._active_id = None
            self.cabinet.complete_access()
            return result
        except InventoryDataError as exc:
            self.cabinet.report_fault(FaultType.INVENTORY_FAULT, str(exc))
            raise
        except PermissionError:
            raise
        except (sqlite3.Error, OSError):
            self.cabinet.report_fault(FaultType.STORAGE_FAULT, f'Cannot finish {transaction_id}; inspect saved outcome')
            raise

    @audited_action('CANCELLATION')
    def cancel(self, transaction_id: str, *, user_id: str):
        try:
            request = self._store.request(transaction_id)
            if not request or request['cabinet_id'] != self._cabinet_id or request['user_id'] != user_id:
                raise PermissionError('Transaction does not belong to this actor/ADC')
            if request['status'] not in ('ACTIVE', 'UNRESOLVED'):
                return request
            self._store.set_outcome(transaction_id, 'UNRESOLVED' if request['access_possible'] else 'CANCELLED',
                                   'Operator cancelled')
            self._active_id = None
            self.cabinet.cancel_access()
            self.cabinet.report_fault(FaultType.INVENTORY_FAULT, 'Cancelled after possible access; confirm physical stock')
            return self._store.request(transaction_id)
        except PermissionError:
            raise
        except (sqlite3.Error, OSError):
            self.cabinet.report_fault(FaultType.STORAGE_FAULT, 'Unable to save cancellation; inspect outcome')
            raise

    def abort_for_fault(self, reason, *, never_unlocked: bool):
        """Persist the outcome after the cabinet has requested securing the drawer."""
        transaction_id = self._active_id
        if transaction_id is None:
            return
        self._active_id = None
        try:
            self._store.set_outcome(transaction_id, 'FAILED' if never_unlocked else 'UNRESOLVED',
                                    reason or 'Hardware fault')
        except (sqlite3.Error, OSError) as exc:
            print(f'ADC {self._cabinet_id}: STORAGE_FAULT; abort not saved: {exc}', flush=True)

    @audited_action('STOCK_RECONCILIATION')
    def reconcile(self, transaction_id: str, count: int, *, user_id: str, reason: str):
        if not self.authorization.check_operation(user_id, 'RESTOCK'):
            raise PermissionError('Stock-management permission required')
        request = self._store.request(transaction_id)
        if (not request or request['cabinet_id'] != self._cabinet_id
                or (request['medication_id'] != self._medication_id
                    and request['medication_id'] in dict(self.medication_options()))):
            raise ValueError('Transaction belongs to another ADC/medication')
        self.cabinet.secure_for_reconciliation()
        try:
            self._store.reconcile(transaction_id, count, user_id, reason)
            self.refresh()
        except InventoryDataError as exc:
            self.cabinet.report_fault(FaultType.INVENTORY_FAULT, str(exc))
            raise
        except (sqlite3.Error, OSError):
            self.cabinet.report_fault(FaultType.STORAGE_FAULT, 'Unable to save reconciliation')
            raise
        # Stock adjustment does not clear Fault or replace maintenance acknowledgment.

    def validate_recovery(self):
        try:
            self.inventory_snapshot()
            self.refresh()
            if self.open_requests():
                raise TransitionRejected('Reconcile interrupted transactions before recovery')
            self._store.pending_transactions()
            self._store.pending_events()
            self._store.check_health()
            self.cabinet.check_fault_records()
        except InventoryDataError as exc:
            self.cabinet.report_fault(FaultType.INVENTORY_FAULT, str(exc))
            raise
        except (sqlite3.Error, OSError):
            self.cabinet.report_fault(FaultType.STORAGE_FAULT, 'Recovery storage validation failed')
            raise

    def refresh(self) -> InventoryRecord | None:
        """Refresh the same subclass instance from SQLite, preserving its type."""
        options = dict(self.medication_options())
        requests = self.open_requests()
        self.inventory_uncertain = any(request['access_possible'] for request in requests)
        if self._medication_id not in options:
            self._medication_id = requests[0]['medication_id'] if requests else next(iter(options), None)
            if self._medication_id is None:
                return None
        saved = self._store.get(self._cabinet_id, self._medication_id)
        self.inventory = self._inventories.get(self._medication_id, saved)
        self.inventory.medication_id = saved.medication_id
        self.inventory.cabinet_id = saved.cabinet_id
        self.inventory.medication_name = saved.medication_name
        self.inventory.quantity = saved.quantity
        self.inventory.max_dispense = saved.max_dispense
        self.inventory.par_min = saved.par_min
        return self.inventory

    @audited_action('CONFIRMATION')
    def decrease(self, quantity: int, *, user_id: str,
                 transaction_id: str | None = None) -> InventoryTransaction:
        """Record confirmed removal; requires dispensing permission."""
        return self._confirm_active(quantity, user_id, transaction_id, 'DISPENSE')

    @audited_action('CONFIRMATION')
    def increase(self, quantity: int, *, user_id: str,
                 transaction_id: str | None = None) -> InventoryTransaction:
        """Record confirmed replenishment; requires stock-management permission."""
        return self._confirm_active(quantity, user_id, transaction_id, 'RESTOCK')

    def _confirm_active(self, quantity, user_id, transaction_id, operation):
        transaction_id = transaction_id or self._active_id
        request = self._store.request(transaction_id) if transaction_id else None
        if not request or request['operation'] != operation:
            raise ValueError('Begin the corresponding operation before confirming stock')
        return self.confirm(transaction_id, quantity, user_id=user_id)

    # Descriptive names for the same operations.
    dispense = decrease
    restock = increase

    def _change(self, quantity: int, operation: str, user_id: str,
                transaction_id: str) -> InventoryTransaction:
        cabinet = self.cabinet
        self.last_transaction_id = transaction_id
        try:
            positive_quantity(quantity)
            if not self.authorization.check_operation(user_id, operation):
                raise PermissionError('User does not have permission for this operation')
            cabinet.check_hardware()
            if cabinet.state is not State.NORMAL or cabinet.active_faults:
                raise TransitionRejected('Confirmed stock movements require Normal mode')
            if not cabinet.drawers_secured():
                raise TransitionRejected('Close and secure the ADC before confirming stock')
            transaction = self._store.change_quantity(
                self._cabinet_id, self._medication_id, quantity,
                operation=operation, user_id=user_id,
                transaction_id=transaction_id)
            self.refresh()
        except PermissionError:
            raise
        except (sqlite3.Error, OSError):
            cabinet.report_fault(
                FaultType.STORAGE_FAULT,
                f'Unable to save/verify {operation}, transaction={transaction_id}; inspect history before retrying')
            raise
        except InventoryDataError as exc:
            self.cabinet.report_fault(FaultType.INVENTORY_FAULT, str(exc))
            raise
        cabinet.logger.info(
            '%s | transaction=%s | staff=%s | medication=%s | ADC=%s | quantity=%s | stock=%s -> %s | time=%s',
            transaction.operation, transaction.transaction_id, transaction.user_id,
            transaction.medication_id, transaction.cabinet_id, transaction.quantity,
            transaction.quantity_before, transaction.quantity_after, transaction.timestamp.isoformat())
        return transaction
