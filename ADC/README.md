# ADC Python state machine starter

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
