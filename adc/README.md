# ADC demo cheat sheet

From the repository root, run this with Python 3.11 or later and Tkinter.

```powershell
python adc/run_demo.py
```

## Operational roles

Sign-in resolves the badge using the selected ADC's latest cached HMS user
configuration. Each role opens its permitted views. The same permissions are
checked again by workflow and controller operations.

| Role | Views and actions |
| --- | --- |
| Nurse / Charge nurse | Dispense medication, confirm removal and cancel their request |
| Pharmacist | Dispense or restock medication, view inventory and reconcile unresolved stock |
| Pharmacy technician | Restock medication, view inventory and reconcile unresolved stock |
| Maintenance technician | View diagnostics, enter maintenance and complete recovery with a self-test |

With no HMS user snapshot, the existing example badges are `TEST-NURSE-001`,
`TEST-PHARMACIST-001` and `TEST-TECHNICIAN-001` (maintenance). For pharmacy
technicians, use a badge assigned to an active `PHARMACY_TECHNICIAN` account
through the HMS's existing account/configuration workflow. Once an HMS snapshot
is applied, that snapshot determines which badges work at that ADC.

Pharmacists choose `DISPENSE` or `RESTOCK` in the operation selector. Restocking
uses the same request, open, close/lock and matching-count confirmation sequence.
The dispense limit applies to removals. The **Inventory & reconciliation** tab
shows recorded stock and allows an unresolved transaction for the selected
medication to be reconciled using the actual total stock and a required reason.
A maintenance technician then completes recovery before the ADC resumes Normal.

The **Maintenance & diagnostics** view shows mode, drawer/lock feedback, active
faults and unresolved transaction count. Maintenance entry requires confirmed
closure and locking. Recovery uses the existing numbered audit and self-test.
The shared close/lock and cancel controls remain accessible when permissions
are revoked during a request. Sign out after cancelling to change operators.

The window refreshes permissions from the applied HMS cache. A changed role
updates its visible views, and a revoked badge loses protected controls. Changing
ADC still signs out. IT Admin and Hospital Manager accounts have no ADC
operational permissions. The existing HMS role codes, configuration format,
message translation and delivery interfaces are used by these workflows.

**Normal demo** — Select an ADC and medication → sign in as `TEST-NURSE-001` → request
**2** → open the drawer → close and lock it → enter **2** under
**Units actually removed** → confirm and show the receipt.

**Fault demo** — Request **2** and confirm **1** after closing the drawer.
Show **Fault**, the **UNRESOLVED** request, and the unchanged stock. Use a
different cabinet for another normal run because the unresolved request persists.

## Follow one dispense through the code

The links open the relevant modules and supporting code for the demo.

| If someone asks… | Say this | Open this code |
| --- | --- | --- |
| **1. What runs first?** | The launcher passes `--gui` to `app.main()`. Startup opens `adc/data/faults.sqlite3` and `adc/data/inventory.sqlite3`, loads the synthetic badge list, and creates the cabinets. The GUI starts after those steps succeed. | [Launcher passes `--gui`](run_demo.py#L11-L12)<br>[Open stores and load badges](src/adc/app.py)<br>[Launch the window](src/adc/app.py) |
| **2. How are cabinets initialized?** | The demo builds CAB1, CAB2, and CAB3, each holding acetaminophen, ibuprofen, and vitamin C with independent stock and limits. Each ADC gets one shared simulated drawer, a state machine, and a dispensing service. The store seeds new stock records and preserves existing ones. The controller restores active faults. Cabinets in Self-Test enter Normal only after the startup checks pass. | [Medication defaults](src/adc/app.py)<br>[Assemble each cabinet](src/adc/app.py)<br>[Seed or keep saved stock](src/adc/storage.py#L141-L159)<br>[Restore faults](src/adc/controller.py) · [Run self-test](src/adc/controller.py) |
| **3. How does the badge create a session?** | The GUI calls the workflow, which delegates to `OperatorSession`. The authorization service checks the ID and role against the local JSON list. A successful `AUTHENTICATION` event is saved before the session stores the user ID. Protected actions recheck that user's permission. | [Sign-in button callback](src/adc/ui.py)<br>[Workflow login](src/adc/workflow.py)<br>[Badge list](src/adc/authorization_users.json) · [Role rules](src/adc/authorization.py)<br>[Save sign-in before setting the user](src/adc/authorization.py) · [Recheck permission](src/adc/authorization.py) |
| **4. What does the ADC check when I request two units?** | The UI passes entry text to the workflow, which converts it to a whole number and calls `Dispensing.begin()`. The service requires a positive count, permission, Normal mode, and a closed and locked drawer. SQLite checks for an existing active or unresolved request, available stock, and the dispense limit. | [Request button callback](src/adc/ui.py)<br>[Parse quantity and submit request](src/adc/workflow.py)<br>[Service checks](src/adc/controller.py) · [Drawer preconditions](src/adc/controller.py)<br>[Open-request and stock checks](src/adc/storage.py#L287-L293) |
| **5. Where is the order of saving and unlocking enforced?** | `begin_access()` saves the `ACTIVE` request and `REQUEST_AUTHORIZED` event together. The service then persists `access_possible = 1` before asking the controller to unlock. That flag tells the ADC how to handle a restart if it cannot know whether access occurred. Stock stays the same at this stage. | [Save request and authorization event](src/adc/storage.py#L294-L301)<br>[Set access marker, then request release](src/adc/controller.py) · [Persist the marker](src/adc/storage.py#L303-L307)<br>[Validate active request ID and issue unlock](src/adc/controller.py) |
| **6. What do opening and closing prove?** | The workflow records `DRAWER_OPENED` and `DRAWER_CLOSED`. The simulator tracks whether the drawer opened during the current request and whether it is now closed and locked. The demo's **Units actually removed** field supplies the count that a physical sensor would verify. | [Drawer actions and audit events](src/adc/workflow.py)<br>[Controller commands](src/adc/controller.py)<br>[Observed opening and lock feedback](src/adc/hardware.py#L62-L85) · [Count field and sensor note](src/adc/ui.py) |
| **7. What happens when I confirm removal?** | `confirm()` checks that the request belongs to this cabinet, medication, and operator. It requires the active transaction, a matching count, and feedback showing that the drawer opened and is now closed and locked. If the lock is still responding, confirmation asks the operator to retry. | [Confirm button callback](src/adc/ui.py) → [Workflow confirmation](src/adc/workflow.py)<br>[Request, actor, and count checks](src/adc/controller.py)<br>[Require observed opening, closure, and lock](src/adc/controller.py) |
| **8. Exactly where does stock change?** | `change_quantity()` starts a SQLite write transaction, checks the original stock, then deducts stock, inserts the movement record, and marks the request `COMPLETED` in the same commit. A retry with the same transaction ID and matching details returns the saved result. The receipt shows the actor, transaction ID, and stock before and after. | [Check for a completed retry](src/adc/storage.py#L195-L205) · [Check original stock](src/adc/storage.py#L206-L220)<br>[Deduct stock, insert movement, complete request](src/adc/storage.py#L225-L237)<br>[Render the receipt](src/adc/ui.py) |
| **9. Can the nurse dispense again or switch medications?** | After a completed request, the operator can dispense again or select another medication within the same ADC while staying signed in. Changing ADCs signs out of the original ADC and requires a new sign-in at the selected ADC, including when returning. Both selections are blocked during an active request. Changing selection clears the previous receipt. | [Enable selector when there is no active request](src/adc/ui.py)<br>[Switch cabinet and clear request and receipt](src/adc/workflow.py)<br>[Sign out before changing audit cabinet](src/adc/authorization.py) · [Clear operator on sign-out](src/adc/authorization.py) |

## Follow the fault and delivery paths

| If someone asks… | Say this | Open this code |
| --- | --- | --- |
| **What if the count differs?** | The mismatch reports an inventory fault before the stock write. The controller blocks dispensing and attempts to secure the drawer. The active request becomes `UNRESOLVED` when the medication outcome is uncertain, and recorded stock stays unchanged. | [Report count mismatch](src/adc/controller.py)<br>[Enter Fault and request securing before saving the outcome](src/adc/controller.py)<br>[Save the abort outcome](src/adc/controller.py) |
| **How are hardware faults detected?** | The GUI schedules a check every 100 ms and the workflow polls all cabinets. The controller checks for failed or contradictory feedback, unexpected unlocking, overdue lock commands, and a drawer left open. The workflow gathers active faults and the GUI displays them by severity. | [GUI timer](src/adc/ui.py) → [Poll every cabinet](src/adc/workflow.py)<br>[Feedback and command checks](src/adc/controller.py) · [Drawer timeout](src/adc/controller.py)<br>[Sort active faults by severity](src/adc/workflow.py) · [Render the alarm](src/adc/ui.py) |
| **What happens after cancellation or restart?** | Cancellation after possible access leaves the request unresolved. On restart, an interrupted request with the access marker is also unresolved. An interrupted request without the marker is cancelled. Startup never replays an unlock. | [Cancel a request](src/adc/controller.py)<br>[Recover interrupted requests at startup](src/adc/controller.py)<br>[Restart test](tests/test_adc.py) |
| **Who can restore the cabinet?** | An operator with stock-management permission records the physical count and a reason. The store saves the corrected stock and a reconciliation event. An authorized maintenance user then acknowledges recovery. The cabinet checks for unresolved work and runs a fresh self-test. | [Authorize reconciliation](src/adc/controller.py) → [Save count and event](src/adc/storage.py#L360-L377)<br>[Maintenance recovery](src/adc/controller.py) · [Verify records before recovery](src/adc/controller.py)<br>[Transaction guide](TRANSACTIONS.md) |
| **What if the HMS is offline?** | Each ADC saves records locally. The GUI shows disconnection/retrying when the socket is unavailable, or not responding/retrying when a delivery has no acknowledgement within 10 seconds. A valid delivery acknowledgement restores the connected status. Registered cabinets send translated events, drawer counts, and alarm raises and clearances over ZeroMQ. They retain each message until the HMS acknowledges its ID. Reconnecting or restarting resumes delivery. This status display uses the existing messages and retry schedule; the HMS does not acknowledge heartbeats. The optional HTTP demo receiver tracks its acknowledgements separately. | [Configure the connection](../README.md#running-the-hms-and-adc-together) · [Translate the records](src/adc/hms_messages.py) · [Queue for delivery](src/adc/hms_outbox.py) · [Verify the ACK](src/adc/hms_link.py) |

## If someone asks about the design

| If someone asks… | Say this | Open this code |
| --- | --- | --- |
| **Where is the information hiding?** | The UI renders a workflow snapshot. The controller owns the safety rules and drawer commands. The inventory store owns SQL and atomic writes. The delivery adapter owns HTTP and acknowledgements. | [Workflow snapshot](src/adc/workflow.py) · [UI refresh](src/adc/ui.py)<br>[Drawer release](src/adc/controller.py) · [SQLite commit](src/adc/storage.py#L225-L237) · [HTTP sender](src/adc/communication.py#L55-L72) |
| **What are the inputs and outputs?** | Operator inputs are badge ID, requested count, and the demo confirmation count. Hardware inputs are observed position and lock state. The controller issues lock commands. The ADC records stock and events and displays the receipt or fault. | [Badge and quantity inputs](src/adc/ui.py)<br>[Position and lock feedback](src/adc/controller.py)<br>[Stock write](src/adc/storage.py#L226-L235) · [Receipt and fault display](src/adc/ui.py) |
| **Where would a change go?** | A real count sensor would supply a reading through the hardware and controller interface. The workflow could then obtain the count there in place of reading a GUI field. A new HMS protocol would go in the communication adapter. The rules about when stock may change belong in the dispensing service. | [Current GUI count input](src/adc/ui.py) · [Workflow passes count](src/adc/workflow.py) · [Dispensing rules](src/adc/controller.py)<br>[Current transport adapter](src/adc/communication.py#L55-L75) |

## Run the tests

From the repository root in PowerShell.

```powershell
$env:PYTHONPATH = 'adc/src'
python -m unittest discover -s adc/tests -v
```

Good tests to open during the demo are [dispense and restart](tests/test_adc.py),
[save before unlock](tests/test_adc.py),
[wrong count and recovery](tests/test_adc.py), and
[HMS acknowledgement](tests/test_adc.py).

With the package installed or on `PYTHONPATH`, use `python -m adc` for console
monitoring or `python -m adc.fault_demo` with `unlock`, `sensor`, `startup`, or
`hazard` for standalone fault examples.
