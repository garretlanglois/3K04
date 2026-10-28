# Automated Dispensing Cabinet (ADC)

Part A of the Team 20 SFWRENG 3K04 project. This package contains the initial
ADC skeleton. Component implementations and executable test cases will be added
as work progresses.

The planned cabinet stack is Python, Tkinter, and SQLite, with a separate
communication adapter for the HMS. Tkinter and SQLite are supplied with standard
Windows Python distributions. No GUI, database, or network connection is opened
by this skeleton.

## Setup

Use Python 3.11 or newer. From this directory in PowerShell:

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[dev]"
.\.venv\Scripts\python.exe -m adc
```

The entry point currently prints a skeleton status message and exits.

## Component boundaries

| File | Responsibility |
| --- | --- |
| `src/adc/__main__.py` | Support launching the package with `python -m adc`. |
| `src/adc/app.py` | Create and connect component implementations at startup. |
| `src/adc/settings.py` | Define validated configuration, timing values, cabinet identity, and runtime paths. |
| `src/adc/models.py` | Define shared users, medications, drawers, inventory records, transactions, events, and results. |
| `src/adc/states.py` | Define operational modes, transaction states, and valid state transitions. |
| `src/adc/controller.py` | Coordinate cabinet requests, validation, hardware actions, and transaction outcomes. |
| `src/adc/authorization.py` | Check cached credentials, role permissions, session validity, and explicit emergency authorization. |
| `src/adc/hardware.py` | Define the hardware interface and a simulated implementation with controllable feedback and faults. |
| `src/adc/storage.py` | Define persistence operations and the SQLite implementation for inventory, transactions, audit records, and pending events. |
| `src/adc/communication.py` | Define the HMS communication interface and a mock implementation before adding the planned ZeroMQ adapter. |
| `src/adc/ui.py` | Collect input and display controller results through Tkinter. |

Keep Tkinter, SQL, and network-protocol details inside their respective adapters.
The controller should depend on defined component interfaces. The UI should call
the controller instead of directly changing inventory or commanding hardware.
Keep imports free of startup side effects; application startup belongs in `app.py`.

When defining interfaces, document exported operations, inputs, outputs, expected
effects, and failure results. Agree on shared models and interfaces before
implementing components independently.

## Tests

The files in `tests/` are placeholders containing scope notes. They do not yet
contain executable tests, so pytest will initially report that no tests were
collected.

After adding tests, run:

```powershell
.\.venv\Scripts\python.exe -m pytest
```

Use simulated hardware, temporary databases, a controllable clock, and a mock HMS
to exercise both normal and failure scenarios.

## Runtime data

`data/` is reserved for generated cabinet databases, logs, and exports. Only its
directory placeholder is tracked. Use synthetic development data and keep local
credentials and runtime records out of Git. Tests should use temporary storage.
