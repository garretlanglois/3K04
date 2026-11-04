# ADC demo cheat sheet

From the repository root, run this with Python 3.11 or later and Tkinter.

```powershell
python adc/run_demo.py
```

**Normal demo** — Select a medication → sign in as `TEST-NURSE-001` → request
**2** → open the drawer → close and lock it → enter **2** under
**Units actually removed** → confirm and show the receipt.

**Fault demo** — Request **2** and confirm **1** after closing the drawer.
Show **Fault**, the **UNRESOLVED** request, and the unchanged stock. Use a
different cabinet for another normal run because the unresolved request persists.

## Follow one dispense through the code

The links jump to the specific method or statement to show during the demo.

| If someone asks… | Say this | Open this code |
| --- | --- | --- |
| **1. What runs first?** | The launcher passes `--gui` to `app.main()`. Startup opens `adc/data/faults.sqlite3` and `adc/data/inventory.sqlite3`, loads the synthetic badge list, and creates the cabinets. The GUI starts after those steps succeed. | [Launcher passes `--gui`](run_demo.py#L11-L12)<br>[Open stores and load badges](src/adc/app.py#L62-L69)<br>[Launch the window](src/adc/app.py#L83-L88) |
| **2. How are cabinets initialized?** | The demo builds CAB1 for acetaminophen, CAB2 for ibuprofen, and CAB3 for vitamin C. Each gets a drawer, a state machine, and a dispensing service. The store seeds new stock records and preserves existing ones. The controller restores active faults. Cabinets in Self-Test enter Normal only after the startup checks pass. | [Medication defaults](src/adc/app.py#L21-L35)<br>[Assemble each cabinet](src/adc/app.py#L38-L50)<br>[Seed or keep saved stock](src/adc/storage.py#L141-L159)<br>[Restore faults](src/adc/controller.py#L57-L74) · [Run self-test](src/adc/controller.py#L157-L166) |
| **3. How does the badge create a session?** | The GUI calls the workflow, which delegates to `OperatorSession`. The authorization service checks the ID and role against the local JSON list. A successful `AUTHENTICATION` event is saved before the session stores the user ID. Protected actions recheck that user's permission. | [Sign-in button callback](src/adc/ui.py#L143-L145)<br>[Workflow login](src/adc/workflow.py#L81-L82)<br>[Badge list](src/adc/authorization_users.json) · [Role rules](src/adc/authorization.py#L51-L72)<br>[Save sign-in before setting the user](src/adc/authorization.py#L104-L119) · [Recheck permission](src/adc/authorization.py#L129-L142) |
| **4. What does the ADC check when I request two units?** | The UI passes entry text to the workflow, which converts it to a whole number and calls `Dispensing.begin()`. The service requires a positive count, permission, Normal mode, and a closed and locked drawer. SQLite checks for an existing active or unresolved request, available stock, and the dispense limit. | [Request button callback](src/adc/ui.py#L151-L154)<br>[Parse quantity and submit request](src/adc/workflow.py#L94-L117)<br>[Service checks](src/adc/controller.py#L497-L522) · [Drawer preconditions](src/adc/controller.py#L226-L232)<br>[Open-request and stock checks](src/adc/storage.py#L287-L293) |
| **5. Where is the order of saving and unlocking enforced?** | `begin_access()` saves the `ACTIVE` request and `REQUEST_AUTHORIZED` event together. The service then persists `access_possible = 1` before asking the controller to unlock. That flag tells the ADC how to handle a restart if it cannot know whether access occurred. Stock stays the same at this stage. | [Save request and authorization event](src/adc/storage.py#L294-L301)<br>[Set access marker, then request release](src/adc/controller.py#L525-L528) · [Persist the marker](src/adc/storage.py#L303-L307)<br>[Validate active request ID and issue unlock](src/adc/controller.py#L234-L246) |
| **6. What do opening and closing prove?** | The workflow records `DRAWER_OPENED` and `DRAWER_CLOSED`. The simulator tracks whether the drawer opened during the current request and whether it is now closed and locked. The demo's **Units actually removed** field supplies the count that a physical sensor would verify. | [Drawer actions and audit events](src/adc/workflow.py#L119-L129)<br>[Controller commands](src/adc/controller.py#L210-L224)<br>[Observed opening and lock feedback](src/adc/hardware.py#L62-L85) · [Count field and sensor note](src/adc/ui.py#L86-L92) |
| **7. What happens when I confirm removal?** | `confirm()` checks that the request belongs to this cabinet, medication, and operator. It requires the active transaction, a matching count, and feedback showing that the drawer opened and is now closed and locked. If the lock is still responding, confirmation asks the operator to retry. | [Confirm button callback](src/adc/ui.py#L162-L163) → [Workflow confirmation](src/adc/workflow.py#L131-L137)<br>[Request, actor, and count checks](src/adc/controller.py#L548-L575)<br>[Require observed opening, closure, and lock](src/adc/controller.py#L248-L258) |
| **8. Exactly where does stock change?** | `change_quantity()` starts a SQLite write transaction, checks the original stock, then deducts stock, inserts the movement record, and marks the request `COMPLETED` in the same commit. A retry with the same transaction ID and matching details returns the saved result. The receipt shows the actor, transaction ID, and stock before and after. | [Check for a completed retry](src/adc/storage.py#L195-L205) · [Check original stock](src/adc/storage.py#L206-L220)<br>[Deduct stock, insert movement, complete request](src/adc/storage.py#L225-L237)<br>[Render the receipt](src/adc/ui.py#L211-L215) |
| **9. Can the nurse dispense again or switch medications?** | Yes. After the current request finishes or is cancelled, the workflow lets the same operator start another request or select another cabinet. Switching clears the previous receipt and routes future audit events to the new cabinet. Sign-out clears the operator's identity. | [Enable selector when there is no active request](src/adc/ui.py#L185-L205)<br>[Switch cabinet and clear request and receipt](src/adc/workflow.py#L71-L79)<br>[Keep operator, change audit cabinet](src/adc/authorization.py#L93-L98) · [Clear operator on sign-out](src/adc/authorization.py#L121-L127) |

## Follow the fault and delivery paths

| If someone asks… | Say this | Open this code |
| --- | --- | --- |
| **What if the count differs?** | The mismatch reports an inventory fault before the stock write. The controller blocks dispensing and attempts to secure the drawer. The active request becomes `UNRESOLVED` when the medication outcome is uncertain, and recorded stock stays unchanged. | [Report count mismatch](src/adc/controller.py#L567-L575)<br>[Enter Fault and request securing before saving the outcome](src/adc/controller.py#L374-L401)<br>[Save the abort outcome](src/adc/controller.py#L607-L617) |
| **How are hardware faults detected?** | The GUI schedules a check every 100 ms and the workflow polls all cabinets. The controller checks for failed or contradictory feedback, unexpected unlocking, overdue lock commands, and a drawer left open. The workflow gathers active faults and the GUI displays them by severity. | [GUI timer](src/adc/ui.py#L248-L255) → [Poll every cabinet](src/adc/workflow.py#L144-L146)<br>[Feedback and command checks](src/adc/controller.py#L127-L143) · [Drawer timeout](src/adc/controller.py#L302-L307)<br>[Sort active faults by severity](src/adc/workflow.py#L148-L163) · [Render the alarm](src/adc/ui.py#L224-L246) |
| **What happens after cancellation or restart?** | Cancellation after possible access leaves the request unresolved. On restart, an interrupted request with the access marker is also unresolved. An interrupted request without the marker is cancelled. Startup never replays an unlock. | [Cancel a request](src/adc/controller.py#L588-L605)<br>[Recover interrupted requests at startup](src/adc/controller.py#L469-L477)<br>[Restart test](tests/test_adc.py#L174-L181) |
| **Who can restore the cabinet?** | An operator with stock-management permission records the physical count and a reason. The store saves the corrected stock and a reconciliation event. An authorized maintenance user then acknowledges recovery. The cabinet checks for unresolved work and runs a fresh self-test. | [Authorize reconciliation](src/adc/controller.py#L619-L635) → [Save count and event](src/adc/storage.py#L360-L377)<br>[Maintenance recovery](src/adc/controller.py#L292-L300) · [Verify records before recovery](src/adc/controller.py#L637-L650)<br>[Transaction guide](TRANSACTIONS.md) |
| **What if the HMS is offline?** | The ADC can dispense and save events locally. With `ADC_HMS_URL` set, a background worker sends faults, stock movements, and workflow events over the demo HTTP/JSON interface. It marks an event delivered only when the receiver returns an `ACK` with the matching ID. Missing or wrong acknowledgements leave events pending. | [Configure optional delivery](src/adc/app.py#L70-L74)<br>[Send JSON and parse the ACK](src/adc/communication.py#L64-L72) · [Match the ID](src/adc/communication.py#L95-L101)<br>[Delivery order and retry delay](src/adc/communication.py#L103-L124) · [Mock stores before acknowledging](src/adc/mock_hms.py#L33-L45) |

## If someone asks about the design

| If someone asks… | Say this | Open this code |
| --- | --- | --- |
| **Where is the information hiding?** | The UI renders a workflow snapshot. The controller owns the safety rules and drawer commands. The inventory store owns SQL and atomic writes. The delivery adapter owns HTTP and acknowledgements. | [Workflow snapshot](src/adc/workflow.py#L165-L178) · [UI refresh](src/adc/ui.py#L175-L199)<br>[Drawer release](src/adc/controller.py#L234-L246) · [SQLite commit](src/adc/storage.py#L225-L237) · [HTTP sender](src/adc/communication.py#L55-L72) |
| **What are the inputs and outputs?** | Operator inputs are badge ID, requested count, and the demo confirmation count. Hardware inputs are observed position and lock state. The controller issues lock commands. The ADC records stock and events and displays the receipt or fault. | [Badge and quantity inputs](src/adc/ui.py#L63-L90)<br>[Position and lock feedback](src/adc/controller.py#L201-L208)<br>[Stock write](src/adc/storage.py#L226-L235) · [Receipt and fault display](src/adc/ui.py#L211-L222) |
| **Where would a change go?** | A real count sensor would supply a reading through the hardware and controller interface. The workflow could then obtain the count there in place of reading a GUI field. A new HMS protocol would go in the communication adapter. The rules about when stock may change belong in the dispensing service. | [Current GUI count input](src/adc/ui.py#L86-L92) · [Workflow passes count](src/adc/workflow.py#L131-L137) · [Dispensing rules](src/adc/controller.py#L548-L578)<br>[Current transport adapter](src/adc/communication.py#L55-L75) |

## Run the tests

From the repository root in PowerShell.

```powershell
$env:PYTHONPATH = 'adc/src'
python -m unittest discover -s adc/tests -v
```

Good tests to open during the demo are [dispense and restart](tests/test_adc.py#L60-L79),
[save before unlock](tests/test_adc.py#L133-L147),
[wrong count and recovery](tests/test_adc.py#L159-L172), and
[HMS acknowledgement](tests/test_adc.py#L227-L243).

With the package installed or on `PYTHONPATH`, use `python -m adc` for console
monitoring or `python -m adc.fault_demo` with `unlock`, `sensor`, `startup`, or
`hazard` for standalone fault examples.
