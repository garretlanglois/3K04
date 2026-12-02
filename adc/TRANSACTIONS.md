# Current transaction and fault workflow

`Dispensing` connects drawer access and inventory changes through a saved transaction ID.

## Normal operation

The medication subclasses and `create_cabinets()` remain in `adc.app`. Each ADC
has one shared simulated drawer, its own mode, and all three example medications:
acetaminophen, ibuprofen, and vitamin C. Each medication has independent stock
and a dispense limit within each ADC. `InventoryRecord` remains the base class;
saved SQLite counts override template starting counts. Existing inventory is
preserved, and missing cabinet/medication combinations are seeded at startup.

The UI selects the ADC and medication separately. A sign-in belongs to the
selected ADC: switching ADCs signs the operator out and requires a new sign-in,
including when returning to a previously used ADC. Switching medications within
the same ADC keeps the sign-in. Both selectors are blocked during active access.
Only one active/unresolved operation is allowed per ADC, across all medications.

With a configured controller (`cabinet`) and its `dispensing` service:

```python
service = cabinet.dispensing
service.select_medication('DEMO-IBU')
request = service.begin(2, user_id='TEST-NURSE-001')
transaction_id = request['transaction_id']

cabinet.open_simulated_drawer()
# Operator removes medication and confirms the actual quantity.
cabinet.close_simulated_drawer()
result = service.confirm(transaction_id, 2, user_id='TEST-NURSE-001')
print(result.quantity_before, result.quantity_after)
```

For restocking, use `begin(12, user_id='TEST-PHARMACIST-001', operation='RESTOCK')`
and confirm the actual replenished quantity in the same way.

The GUI workflow also accepts `begin(quantity, operation='RESTOCK')`. Opening and
confirmation recheck the saved request's operation and actor. GUI sign-in accepts
cached operational roles independently of dispensing permission. Nurses and
charge nurses dispense, pharmacy technicians restock/reconcile, pharmacists have
both capabilities, and maintenance technicians enter maintenance and recover.
`workflow.reconcile(transaction_id, count, reason)`, `enter_maintenance()` and
`recover()` obtain their actor from the cabinet session and delegate to existing
services. Role and permission display fields are refreshed from the HMS cache.

`begin()` checks cached permission, Normal mode, hardware, stock and quantity
limits, then commits intent before issuing an unlock. It does not change stock.
`confirm()` checks the actor, requested quantity, safe hardware and mode, issues a
relock if needed, then commits the inventory delta and completion record together.
With delayed feedback, it asks you to wait/retry rather than pretending locking
succeeded. Monitoring must continue while waiting.

`decrease()`/`dispense()` and `increase()`/`restock()` now confirm an existing active
operation of the matching kind. They cannot bypass `begin()`. Retries must use
the original transaction ID. A repeated completed ID reports its stored result;
it never repeats an actuator action or inventory deduction. Completion requires
observed drawer opening for the current request, followed by closed/locked
feedback and an operator-confirmed whole quantity equal to the request.
A confirmed quantity mismatch (including zero) leaves stock unverified and enters
Fault with an UNRESOLVED transaction; it requires authorized reconciliation.
Negative or non-integer confirmation input is rejected without completing the request.

## Cancellation, faults and restart

Use `service.cancel(transaction_id, user_id=...)` to cancel. Once access may have
occurred, cancellation/fault/restart is conservative: the request becomes
`UNRESOLVED`, with no fabricated inventory deduction or automatic replay.
A failed unlock with positive locked/unopened feedback can be marked `FAILED`.
An intent saved before any possible access can be cancelled on startup.

An unresolved request blocks new standard operations and recovery. The last
recorded stock remains visible but is unverified until reconciliation. Inspect
`service.open_requests()` to find affected requests. Select the affected
medication with `service.select_medication(request['medication_id'])` before
reconciliation. An unresolved operation blocks dispensing for the entire ADC,
and recovery validates all configured medications.

After clearing hardware failures and closing the drawer, an authorized stock
manager confirms a physical count:

```python
service.reconcile(transaction_id, 38, user_id='TEST-PHARMACIST-001',
                  reason='Physical count after interrupted retrieval')
cabinet.recover('TEST-TECHNICIAN-001')
```

Reconciliation saves the new count and a linked adjustment event while preserving
original evidence. It does not itself clear Fault. Maintenance recovery verifies
inventory/storage, the absence of unresolved requests, cleared hardware signals,
and closed/locked feedback, records actor acknowledgement, then runs self-test.
Do not put patient names or clinical details in free-text reasons.

Maintenance entry requires reliable feedback confirming the cabinet is closed
and locked before the mode changes. An open cabinet is rejected. A closed,
unlocked cabinet receives a lock command; delayed feedback requires monitoring
and retrying, without entering Maintenance or restarting the command's deadline.

Recovery checks both SQLite stores with `PRAGMA quick_check`, reads the required
tables and commits a small timestamp in each store's `storage_health` table.
The probes preserve stock and transaction history. Faults are cleared only after
both checks pass, including when completing maintenance without existing faults.
A failed recovery stays in Fault; the numbered attempt retains its outcome.

## Audit history

`cabinet_id` identifies the cabinet and its shared drawer; there is one identifier
for both. Operator action outcomes and mode changes are saved to `audit_events`
in `faults.sqlite3` and mirrored to the dated text log with the same event ID.
Entries include the cabinet, action, actor when known, timestamp, outcome/reason,
and applicable transaction, fault and recovery links. Workflow and service calls
share one action boundary, so a rejected confirmation is recorded once even when
the workflow delegates to the service. Authentication and inventory evidence
continue to live in `inventory.sqlite3` alongside the atomic stock writes.

Every recovery attempt with a staff ID receives a database-wide, persistent
number, displayed as **Recovery #1**, **Recovery #2**, etc. The recovery's start,
mode changes, fault clearances and final outcome all carry that number. A denied
or rejected attempt retains its reason. Completion is recorded only after a fresh
self-test reaches Normal; a restart marks unfinished attempts interrupted.

Fault clearance updates only active faults and saves `cleared_at`, `cleared_by`
and `recovery_number` together with each linked `FAULT_CLEARED` event in one
SQLite transaction. Older rows keep unknown clearance details as NULL.
`fault_store.events('CAB1', recovery_number=1)` reads a recovery's retained audit
history; `fault_store.fault_history('CAB1')` includes clearance metadata. HMS
acknowledgement marks delivered audit events without deleting their history.

If audit storage fails, normal access is blocked and the controller attempts to
secure the cabinet. Interrupted access remains unresolved. Safety monitoring
continues and the file log identifies evidence that could not be saved.

## Module boundaries

The course's *Project Best Practices – Fall 2026* recommends cohesive modules
with clear responsibilities (§1) and software interfaces for sensors and
actuators (§3, Part A). The cabinet controller owns drawer commands and feedback.
The dispensing service coordinates authorization and persistence, saving intent
and possible access before requesting release. The workflow supplies a request
summary to the UI, which depends on the workflow's display fields.

## Feedback simulation

The polling loop calls `check_hardware()` every 0.1 s. Status reports remain at
10 s. The demo uses a documented 1 s command-feedback deadline (a refinement for
the simple simulator, not a hard-real-time execution guarantee).

- `drawer.simulate_unlock_failure()` / `simulate_lock_failure()` keep subsequent
  commands from changing feedback. Pass `False` to clear the injection.
- `drawer.unlock_response_delay = 2` / `lock_response_delay = 2` demonstrate a
  missed feedback deadline. Reset to `0` for normal instant simulated feedback.
- `drawer.sensor_failed = True` reports unavailable feedback.
- `drawer.feedback_conflict = True` reports contradictory feedback.
- `drawer.simulate_unexpected_unlock()` changes feedback without a command.
- `drawer.startup_error = True` and `critical_hazard = True` provide startup and
  hazard signals.

Faults have IDs, original EST detection times and, where applicable, a linked
transaction ID. They are displayed, logged and persisted once per active fault
type. Safety commands are requested before transaction-abort database writes.
An open/damaged drawer is reported unsecured; software never claims to close it.
Invalid user requests are ordinary rejections. Invalid stored inventory/config
and database failures enter Fault. Fix data/storage before requesting recovery.

## Pending delivery and a local mock HMS

Faults, completed stock movements, cancellation/abort outcomes and reconciliation
events are retained until their exact event IDs are acknowledged. Resolution of
a hardware fault is separate from delivery acknowledgement.

Start the local demo receiver in one terminal (package installed):

```powershell
python -m adc.mock_hms
```

Then start ADC in another terminal:

```powershell
$env:ADC_HMS_URL = 'http://127.0.0.1:8765/events'
$env:ADC_HMS_TOKEN = 'demo-token'
python -m adc
```

The receiver listens on loopback, commits each event once to
`adc/data/mock_hms.sqlite3`, then returns its matching ACK. It rejects a duplicate
ID carrying changed data. The shared demo token is checked on incoming requests.
For the project HMS, use the [registered cabinet's ZeroMQ connection](../README.md#running-the-hms-and-adc-together).
Its queued records and acknowledgements are independent of this HTTP demo.

With a demo receiver URL, a background worker owns its
own SQLite connections, tries new delivery every 0.2 s, and retries connection
failures after 10 s. Individual HTTP calls have a 1 s timeout; they do not block
the monitoring thread. Stop/restart the receiver to demonstrate retention and
reconnection.

Runtime databases are ignored by Git. Existing databases gain the audit/recovery
tables and fault metadata columns without resetting inventory or deleting history.
This prototype does not implement finite queue-capacity management or dose schedules.
