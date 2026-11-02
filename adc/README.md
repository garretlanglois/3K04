# ADC Python state machine starter

## Interactive dispensing interface (ADC-FR-014 / #98)

From the repository root, run `python adc/run_demo.py`. No package installation
is needed. Alternatively, after installing the package, use `python -m adc --gui`.
Python must include Tkinter (normally included with Python on Windows).
`python -m adc` retains the console monitor.

The window connects the existing cached sign-in, durable workflow audit, and
transaction services. These are synthetic medication units, not dosage advice.
Each medication currently belongs to a separate simulated single-drawer cabinet.
Select a medication before signing in; sign out to select another cabinet.

Normal walkthrough:

1. Select Acetaminophen / CAB1 and sign in with `TEST-NURSE-001`.
2. Enter `2` units and select **Request / unlock**. Stock stays unchanged.
3. Select **Open drawer**, simulate removing two units, then **Close / lock**.
4. Enter `2` as the actual units removed and select **Confirm removal**.
5. Check the completed receipt, operator, transaction ID and stock reduction.
   You can request another dispense, or sign out. Restarting retains saved stock.

The interface shows cabinet mode, operator, stock/limit, request state, observed
drawer/lock feedback, and HMS connection state. Hardware checks run every 0.1
seconds on the same event loop as operator actions. Sign-in and drawer events
use the public durable audit interface; the controller still saves authorized
intent before unlocking and commits stock only after matching confirmation.
Only the selected cabinet is released. Operator/cabinet switching is blocked
during an active request. Sign-out clears the current receipt from the screen.

Useful rejection checks: an unknown badge or `TEST-TECHNICIAN-001` cannot sign
in to dispense; requesting `0`, a fraction, or more than the displayed limit
does not unlock. After drawer handling, confirming a different count enters
Fault with an **UNRESOLVED** outcome and no stock change. Cancelling after
release, closing the window mid-request, or restarting an interrupted request
also requires reconciliation. These outcomes deliberately block further access;
the GUI does not yet provide reconciliation or maintenance screens. Use a
separate cabinet for another normal run rather than deleting its saved records.

Runtime data remains in `adc/data/inventory.sqlite3` and `adc/data/faults.sqlite3`.
The launcher does not refill or reset it. Workflow tests use temporary stores.
Run the regression suite from `adc/` with `PYTHONPATH=src;tests` set on Windows,
then `python -m unittest discover -s tests -v` (or install the package first).

This implements the normal dispensing portion of #98. Full role-specific screens,
session inactivity expiry, adjustable audio, activity browsing (#99), and a
configurable data directory (#100) remain separate work. The entry ID is the
existing synthetic cached identity, not a real badge reader or production login.

The starter reference below contains historical examples. For the current
transaction API, see [TRANSACTIONS.md](TRANSACTIONS.md). Access and stock changes
now use `begin()` followed by `confirm()`/`cancel()`. The accounting-only examples
below are historical; increase/decrease now confirm an existing active request.

## Inventory records and confirmed stock movements

`models.InventoryRecord` holds medication ID/name, ADC ID, quantity and maximum
dispense quantity. In `app.py`, `Acetaminophen`, `Ibuprofen` and `VitaminC` inherit
from it and supply example configuration. These are synthetic demo unit counts,
not dosage instructions. Add your own subclass in the same way:

```python
class ExampleMedication(InventoryRecord):
    def __init__(self, quantity=20):
        super().__init__('DEMO-EXAMPLE', 'Example medication', 'CAB4', quantity, 5)
```

`app.main()` creates one controller/drawer for each template: CAB1 (40 units),
CAB2 (30), CAB3 (25). Saved stock and configuration take precedence over template
defaults. Restarting never refills stock. Status reports include medication and
current stock. `__main__.py` continues to delegate setup to `app.main()`.

`storage.InventoryStore` saves inventory and transaction history in
`adc/data/inventory.sqlite3`. It is separate from the existing fault database.
`controller.Dispensing` accepts any `InventoryRecord` subclass, preserves that
instance, and refreshes its values from SQLite. Editing an object's quantity
directly does not save a transaction or change the database.

The setup helper returns controllers with an attached `dispensing` service:

```python
from pathlib import Path
from adc.adc_logging import configure_logging
from adc.app import create_cabinets
from adc.authorization import authorization
from adc.storage import FaultStore, InventoryStore

logger = configure_logging()
faults = FaultStore(Path('adc/data/faults.sqlite3'))
inventory = InventoryStore(Path('adc/data/inventory.sqlite3'))
try:
    cabinets = create_cabinets(logger, faults, inventory, authorization(logger))
    acetaminophen = cabinets[0].dispensing

    # Accounting for a quantity already confirmed by the operator.
    movement = acetaminophen.decrease(
        2, user_id='TEST-NURSE-001', transaction_id='example-removal-001')
    print(acetaminophen.inventory.quantity)
    acetaminophen.increase(
        12, user_id='TEST-PHARMACIST-001', transaction_id='example-restock-001')
finally:
    inventory.close()
    faults.close()
```

`dispense()` is an alias for `decrease()`; `restock()` is an alias for `increase()`.
Only positive whole numbers are accepted. The service checks the cached user's
operation permission, Normal mode, active faults, and closed/locked feedback.
Dispensing also enforces available stock and the saved per-medication limit.
The nurse/charge nurse can dispense, pharmacists can dispense/restock, pharmacy
technicians can restock, and maintenance technicians cannot change stock. The
existing generic `technician` fixture means maintenance technician.

SQLite locks the write transaction before reading stock, then commits the stock
change and its history/pending-event row together. Reusing the same transaction
ID with identical data returns the original result without moving stock again;
reusing it with different data is rejected. Supply the same ID when retrying an
operation. Without one, the service generates a new ID and exposes it through
`last_transaction_id`. Transactions include actor, ADC, medication, operation,
quantity, stock before/after and an EST timestamp. `pending_transactions()` and
`acknowledge_transaction()` provide retention for future HMS integration; no
automatic inventory-event transport is connected yet.

These methods record **confirmed** stock movements. They do not unlock hardware
or count pills. The UI/request flow must still validate before granting access,
save intent, obtain quantity confirmation, and handle uncertain physical outcomes.
The earlier hardware-only simulation remains available separately. This change
does not implement full interrupted-transaction reconciliation. Storage errors
enter Fault; invalid/unauthorized requests are rejected without being mislabeled
as hardware failures. Runtime authorization still uses the synthetic JSON fixture.

## Fault reporting and pending delivery

The package entry point is `python -m adc` after installation (`python -m pip
install -e ./adc` from the repository root). The simulation runs one drawer per
ADC, with the three medication templates above. It monitors every 0.1 seconds
and reports status every 10 seconds.

Each new fault prints its type, ADC ID, original EST detection timestamp and
explanation. Repeated detection of an active fault does not create another log
entry or pending event. An unsecured drawer keeps the controller in Fault while
monitoring continues. Audit entries retain their fault record.

`models.Fault` defines the shared record, including a unique event ID.
`storage.FaultStore` commits faults to `adc/data/faults.sqlite3`. Unresolved faults
are restored at startup, keeping the ADC in Fault even if the simulated drawer
now looks healthy. Pending events retain their original IDs/timestamps after
reopening the database. SQLite uses FULL synchronous commits; durability still
depends on the filesystem and storage device honoring those commits.

`communication.deliver_pending(store, sender)` makes one delivery pass through
a supplied adapter. Only an ACK containing the exact event ID marks delivery
complete. Missing/wrong ACKs and connection failures leave events pending.
No real HMS transport, authentication, background retry scheduler or queue
capacity limit is implemented yet. The application runs offline and leaves
events pending until a transport is connected. Do not run network calls in the
monitoring loop.

Delivery acknowledgement does not clear an active fault. For drawer timeout and
lock-request faults, an authorized maintenance completion can resolve them only
after the drawer is closed and locked; it returns through Self-Test. Resolution
does not discard events still awaiting HMS acknowledgement. The simulated
hardware recovery checks below cover additional fault types; storage faults
remain blocked pending repair and validation. This is a small
recovery foundation, not the complete inventory/configuration/transaction checks
required by ADC-FR-006/012/013. Database startup failure blocks application startup;
failed runtime saves show a local STORAGE_FAULT without claiming persistence.

Run the fault-reporting tests from `adc/` with the package installed:
`python -m unittest discover -s tests -p test_fault_reporting.py -v`.

The following starter notes predate the package migration; use the entry point
and fault-delivery description above for the current application.

## Simple hardware failure examples

With the package installed, run any of these from a terminal:

```powershell
python -m adc.fault_demo unlock
python -m adc.fault_demo sensor
python -m adc.fault_demo startup
python -m adc.fault_demo hazard
```

These small examples inject simulator flags; the controller detects the condition
and reports Fault. Each uses a fresh in-memory controller and the normal file
logger (no SQLite queue in the standalone examples).

- `unlock`: the unlock command leaves feedback locked. Access is aborted and
  `UNLOCK_FAILED` is recorded.
- `sensor`: after simulated access starts and the drawer opens, sensor feedback
  fails. Access is aborted with `ABORTED_UNRESOLVED`; the open drawer is not
  claimed secured.
- `startup`: a failed diagnostic prevents Normal mode.
- `hazard`: a simulated critical hazard aborts access and requests locking. If
  the drawer is open or a lock fails, the controller reports it as unsecured.

`Drawer` exposes `sensor_failed`, `startup_error`, `critical_hazard`, and persistent
lock/unlock failure flags. Use `simulate_unlock_failure(False)` or
`simulate_lock_failure(False)` to disable the corresponding injection.
`check_hardware()` polls the signals and the open timer. The application calls it
every 0.1 seconds and now runs `run_self_test()` at startup before entering Normal.

`start_simulated_dispense(authorized=True)` is only a hardware-access demonstration;
its Boolean is a trusted caller decision, not a credential check. It does not
dispense/count medication, save a transaction, or implement inventory recovery.
The normal authorization/inventory transaction flow remains separate work. Faults
abort active simulated access; no successful medication outcome is fabricated.

Authorized maintenance completion requires clearing the simulator failures and
confirming the drawer closed and locked, then a fresh self-test. These checks
extend the drawer-fault recovery described above to sensor/startup/hazard faults;
they do not implement the full transaction-reconciliation requirements.

Requires Python 3.10+; uses only the standard library.

From this directory:

```powershell
python main.py
python demo.py
python -m unittest -v
```

`main.py` starts the cabinet with simulated drawers and prints/logs its current
state immediately, then every 10 seconds using the spec's `T_TELEM` status
interval. Press Ctrl+C to stop. It stays in Self-Test until diagnostic code
supplies a result. This loop reports state; it does not perform diagnostics or
send HMS telemetry. Critical fault handling must not wait for this interval.

## Logging

`adc_logging.py` defines `configure_logging()`, which returns a shared Python
logger. Create it in your entry point and pass it into each class:

```python
logger = configure_logging()
drawers = SimulatedDrawers(logger)
cabinet = CabinetStateMachine(drawers, logger)
```

Each class saves it as `self.logger` and can call `self.logger.info("message")`,
`self.logger.warning("message")`, or `self.logger.error("message")`.
Normal events use INFO, rejected requests use WARNING, and failed self-tests,
critical faults and lock failures use ERROR.

Logs are written to timestamped UTF-8 files under `ADC/logs/`, with UTC logging
time, severity, logger name and message. Audit messages include the event,
previous/current state, acceptance result and detail. Repeated setup calls reuse
the same logger and file handler. The default threshold is INFO.
No file is created just by importing a module. The in-memory audit API still works.
These local files do not implement the persistent HMS delivery queue.

## Transitions

| Current mode | Event | Guard | Next mode |
|---|---|---|---|
| Startup | Automatic | None | Self-Test |
| Self-Test | SELF_TEST_PASSED | Completed safety checks | Normal |
| Self-Test | SELF_TEST_FAILED | None | Fault |
| Normal | REQUEST_MAINTENANCE | Maintenance permission | Maintenance |
| Fault | REQUEST_MAINTENANCE | Maintenance permission | Maintenance |
| Maintenance | MAINTENANCE_COMPLETED | Maintenance permission | Self-Test |
| Any | CRITICAL_FAULT | None | Fault |

Other transitions raise TransitionRejected and produce an audit entry.
Only Normal mode permits dispensing. All non-Normal entries request that all
drawers lock. A lock request failure leaves the controller in Fault and raises
HardwareSafetyError. Physical sensor confirmation is still required; a successful
function call does not prove a physical drawer is locked.

## Scope and assumptions

This implements the operating-mode foundation for ADC-FR-005/006,
ADC-NFR-003 and US-ADC-04/05. It does not establish complete compliance.
Maintenance always returns through Self-Test before Normal, following the
document's state diagram. Completing work with unresolved faults must result in
a failed self-test or a CRITICAL_FAULT event, never SELF_TEST_PASSED.

The maintenance_authorized flag is an integration boundary, not authentication.
Your credential service must determine it; do not connect it directly to user input.
Self-test result events must come from trusted diagnostic code.

The GUI should display cabinet.state.value. Transaction code must check
dispensing_allowed, then independently validate the user's permissions, stock,
quantity, and hardware conditions. Authentication does not itself unlock drawers.
Run event handling and transaction coordination on one event loop to avoid races.

Next integration work:

1. Connect self-test to simulated sensor/lock checks.
2. Add an active transaction controller so a critical fault also explicitly aborts
   an in-progress dispense, including inventory reconciliation.
3. Store audit entries in SQLite and queue fault notifications for HMS delivery.
4. Add sensor confirmation, timeouts and measured lock-response verification.
5. Define noncritical faults and drawer-specific restrictions with the team.

Audit entries are kept in memory and written to a local file when logging is
configured. This starter has no GUI, database,
networking, emergency override, actual badge reader or actual actuator driver.
Startup always requires Self-Test; operating mode is not restored from disk.
