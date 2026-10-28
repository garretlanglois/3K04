# ADC and HMS use case diagrams

Prepared for Section 6.2 of Requirements Document - SFWRENG 3K04 Team 20.pdf, supplied on October 7, 2026. The source PDF is preserved without edits.

The two diagrams show separate system boundaries. The HMS is an external actor in the ADC view; the ADC units are an external actor in the HMS view. Cabinet hardware is external to ADC software. Solid associations show participation, not process order. Dashed open arrows show UML include or extend relationships.

## Files

- ADC_HMS_Use_Cases.svg and .png: combined one-page diagram.

- ADC_HMS_Use_Cases.drawio: editable one-page source with both system views and attached connectors.
- 01-adc-use-cases.svg and .png: ADC diagram for insertion into Section 6.2.
- 02-hms-use-cases.svg and .png: HMS diagram for insertion into Section 6.2.
- D:/SFWRENG_3K04/output/pdf/ADC_HMS_Use_Cases.pdf: one-page A3 portrait vector PDF containing both system views.

## Main capability traceability

| Source requirement | Diagram use case |
| --- | --- |
| ADC-FR-001 | Verify cached credentials and action permission |
| ADC-FR-002 | Dispense medication; Restock medication; Validate quantity and update inventory |
| ADC-FR-003 | Record operational event |
| ADC-FR-004 | Record operational event |
| ADC-FR-005 | Detect and report faults |
| ADC-FR-006 | Change operating mode |
| ADC-FR-007 | Exchange operational information with HMS |
| ADC-FR-008 | Queue events for later upload; Synchronize buffered events |
| HMS-FR-001 | Generate inventory report |
| HMS-FR-002 | Receive ADC operational data; View cabinet dashboard |
| HMS-FR-003 | Receive ADC operational data; Store operational records; View cabinet dashboard |
| HMS-FR-004 | Display prioritized alarms |
| HMS-FR-005 | Retrieve historical records |
| HMS-FR-006 | Monitor cabinet health and flag offline units |
| HMS-FR-007 | Reconnect and diagnose ADC |
| HMS-FR-008 | Manage accounts and permissions; Verify HMS access permission |
| HMS-FR-009 | Maintain medication schedules; Track medication schedules; Raise missed-dose alert |

ADC-NFR-002 constrains the timing of authorization/unlocking, rather than introducing a separate use case. ADC-NFR-001 concerns extensibility; HMS-NFR-001 and HMS-NFR-002 constrain availability and capacity. These remain non-functional requirements. They are not represented as user goals. The communication capabilities are shown without inventing a detailed interface contract that Section 2.3 does not specify.

## Include relationships

The ADC includes credential/action authorization in dispensing, restocking and manual mode changes. Medication transactions include quantity validation and inventory maintenance; inventory changes occur only for valid, completed transactions. Authentication, inventory activity, manual mode changes and detected faults include operational logging. Drawer events and cancelled/incomplete operations also require logging as described by ADC-FR-004 and US-ADC-03; the diagram does not expand every internal logging trigger into another oval.

The HMS includes permission checking in report generation and historical retrieval, and includes storing records in receipt of ADC operational information. All human HMS interactions require authorized access under HMS-FR-008, including schedule and account management. Only representative include arrows are drawn; omission of an arrow is not permission to bypass access control.

## Conditional extensions

| Extension -> base use case | Condition and source |
| --- | --- |
| Queue events for later upload -> Record operational event | HMS unavailable; ADC-FR-008 and US-ADC-06 |
| Synchronize buffered events -> Exchange operational information with HMS | Reconnected and events queued; ADC-FR-008 |
| Display prioritized alarms -> Receive ADC operational data | Payload contains an alarm; HMS-FR-004 and US-HMS-02 |
| Mark report data as stale -> Generate inventory report | One or more ADCs offline; US-HMS-03 |
| Raise missed-dose alert -> Track medication schedules | Active schedule overdue and no matching dispense evidence after required offline reconciliation; HMS-FR-009 and US-HMS-08 |
| Reconnect and diagnose ADC -> Monitor cabinet health and flag offline units | Cabinet offline or faulty; HMS-FR-007 |
| Synchronize buffered logs -> Reconnect and diagnose ADC | Connection restored and buffered records exist; US-HMS-06 |

These arrows describe conditional additions to a base use case, not the chronological ordering of workflow steps. The exact extension points and error handling can be described in textual use cases or activity diagrams.

## Actor and scope decisions

- The source explicitly gives nurses medication access, dashboards, alerts and schedule tracking; pharmacy technicians restock; maintenance technicians monitor faults and change operating modes; pharmacists retrieve historical records and generate inventory reports; administrators manage permissions, while hospital IT staff monitor connectivity and recovery.
- Administrator / IT Admin groups related administrative and IT responsibilities for diagram readability. It does not imply that each member has every permission; the final role matrix must separate these rights.
- Assumption A-07 says hospital staff supply medication schedules but does not identify the exact authorized role. The diagram provisionally assigns schedule maintenance to a nurse. This assignment should be confirmed in the requirements; it does not introduce medication prescribing or decision making.
- Charge Nurse may inherit nurse functions if the team specifies that role hierarchy. No separate direct interaction is currently specified for Hospital Manager, Patient or Regulatory body; their stakeholder status alone does not make them diagram actors. Reports can support oversight without granting regulators or patients application access.
- The ADC's local-cache authorization applies during communication loss, subject to the project's safe-operation rules. Cache expiry, revocation and emergency access policy are not resolved by these diagrams.
- Medication schedule tracking uses dispensing evidence as required by the acceptance criteria. A dispense record is not proof that a medication was administered. The source requirement's administration wording and patient-information scope need clarification; these diagrams do not invent an administration-recording function or hospital-record integration.
- Self-Test appears in the source scope and fault-related stories. Its automatic diagnostic behaviour is summarized under Detect and report faults; the operational state machine remains the appropriate detailed model for Normal, Self-Test, Maintenance and Fault transitions.

Source locations: functional requirements on PDF pages 7-14, user stories on pages 18-25, Section 6.2 on page 27, and assumptions on page 31. Page references are physical PDF pages.
