# Project context from course handouts

Reviewed: 2026-11-11. Scope: all seven PDFs directly in D:/SFWRENG_3K04, 30 pages total. This is a source-based working reference for later code cleanup, with emphasis on Part A and Deliverables 1-3. The original PDFs remain authoritative; the page references below refer to their printed page numbers.

## Current project state and this review's limits

- The user reports that Deliverable 2 is complete and is now correcting implementations that should not be present.
- The initial request was to read the documents and retain context before modifying code; that source review made no implementation changes. Subsequent implementation decisions are recorded below and in DECISIONS.md.
- Subsequent user instructions: keep three ADCs, give every ADC all three example medications, and contain each sign-in session to one ADC. Do not infer any other removal list from this document.
- Deliverable 2 completion is user-provided status, not a conclusion from a code or submission audit. Deliverable 3 completion/integration status has not been established.
- The actual Git repository is the nested 3K04/ directory; adc/ and hms/ are its main application directories. The seven course PDFs sit one directory above that repository.
- The repository README identifies adc/ as the ADC and hms/ as the Part B hospital monitoring application. The ADC README is a demo/navigation guide; its descriptions are not additional course requirements or independently verified implementation claims.
- management/DECISIONS.md currently contains a heading and an empty first decision. It does not supply an established design rationale for disputed features.
- The team's submitted requirements/design documents, detailed requirements IDs, and agreed integration contract have not been reviewed as part of this top-level PDF review. They must be checked before deciding that a team-specific behavior is unjustified.

## Source inventory

| Source | Pages | Purpose |
| --- | ---: | --- |
| [project-overview.pdf](../../project-overview.pdf) | 3 | Course structure, split-team responsibilities, grades, schedule, ReQuest |
| [part-a.pdf](../../part-a.pdf) | 6 | ADC scope, assumptions, capabilities, scenarios, integration responsibilities |
| [part-b.pdf](../../part-b.pdf) | 6 | Monitoring System scope and the other side of the integration boundary |
| [deliverable-1.pdf](../../deliverable-1.pdf) | 3 | Requirements, stories, architecture, UML, traceability |
| [deliverable-2.pdf](../../deliverable-2.pdf) | 3 | Precise specification, information hiding, interfaces, implementation |
| [deliverable-3.pdf](../../deliverable-3.pdf) | 5 | Per-part FMEA/testing, cross-system integration report, ethics |
| [best-practices.pdf](../../best-practices.pdf) | 4 | Development and integration recommendations; distinguish advice from requirements |

PDF text was extracted page by page, all 30 pages were rendered and visually reviewed, and the system diagrams/table formats were checked against the extraction. source-pdfs.json records page counts and SHA-256 hashes so a later review can detect changed source documents.

## Project structure and assessment

Source: project-overview.pdf pp. 1-3; deliverable handouts.

The project is a hospital medication-management solution with two independently developed software systems: an Automated Dispensing Cabinet (ADC, Part A) and a Hospital Monitoring System (HMS, Part B). It covers analysis, requirements, design, implementation, testing, safety, and integration.

Teams have 4-5 members in one lab section. For Deliverables 1 and 2, sub-teams work on the two parts and are assessed separately while coordinating decisions. Deliverable 3 is a full-team deliverable; every member contributes to and understands both parts and the integration.

The project accounts for 35% of the course: team contract 1%, ReQuest use 2%, Deliverable 1 10%, Deliverable 2 10%, Deliverable 3 12%. ReQuest must be used at least once during the semester. Each deliverable uses a 70% technical demonstration / 30% document split. Students must be ready to explain work beyond the pieces they personally wrote; TAs choose who answers and may introduce a change on the spot. Documents should be about 95% complete for the demo.

| Milestone | Demo | Submission stated in dedicated handout |
| --- | --- | --- |
| Deliverable 1 | Lab, week of October 5, 2026 | October 9, 2026, 11:59 PM |
| Deliverable 2 | Lab, week of November 2, 2026 | November 6, 2026, 11:59 PM |
| Deliverable 3 | Lab, week of November 30, 2026 | December 4, 2026, 11:59 PM |

**Unresolved source conflict:** project-overview.pdf p. 3 says Deliverable 3 is due Thursday, December 3 at 11:59 PM; deliverable-3.pdf pp. 1 and 5 says Friday, December 4 at 11:59 PM. Use the dedicated Deliverable 3 handout as the working reference, but the actual deadline needs confirmation from Avenue or the teaching team. Neither source has been silently corrected. These are dates in the provided course documents, not independently checked current course announcements.

## Part A: ADC responsibilities

Sources: part-a.pdf pp. 1-6; best-practices.pdf pp. 2-3.

The ADC is the software controller at the point of care. It manages medication access, cabinet operation, hardware conditions, inventory, and operational evidence. It is not the complete hospital application. Its local UI and credential input are legitimate parts of the ADC boundary.

### In scope

1. Access control: only permitted users perform protected actions; different roles can have different permissions.
2. Medication inventory: maintain information about stored medication and keep inventory accurate.
3. Dispensing: provide controlled medication access for authorized requests.
4. Local event logging: record important actions and faults so activity is traceable.
5. Fault detection: detect abnormal hardware and software conditions and respond appropriately.
6. Operational modes: support conditions such as normal, maintenance, and fault, with meaningful state transitions.
7. External communication: exchange operational information with the Monitoring System and handle temporary unavailability safely.

### Outside Part A's scope

- Mechanical cabinet design and detailed physical design of drawers, locks, and storage mechanisms.
- Hospital database systems and patient information systems.
- Internal design of the Monitoring System.
- Medication selection or medical decision processes.

These exclusions do not prohibit a local inventory/event store, a simulated hardware adapter, or an integration-facing interface. Figure 1 on p. 4 includes embedded software, sensors, actuators, and a local database within the ADC boxes. Do not read the exclusion of hospital database systems as a ban on all local persistence.

### Given assumptions and environment

The cabinet hardware already exists; sensors/actuators expose software interfaces; the hospital network is available as infrastructure; a credential-capture mechanism exists at the cabinet; and authorized personnel load medication. Network infrastructure availability is not a guarantee of an uninterrupted ADC-HMS link: temporary communication loss is explicitly a required scenario. Additional assumptions must be documented.

Typical local users are nurses, pharmacists, and technicians. Security, controlled access, traceability, fault detection, and reliable operation matter. The ADC interacts with electronic locks, drawers, sensors, actuators, and a local UI.

The handout identifies potential harms from wrong medication, wrong timing, multiple doses, an unavailable required dose, unauthorized access, hidden failures, or false claims that medication was dispensed/removed. These motivate requirements; they do not by themselves specify a complete dose-selection or clinical decision engine.

### Required scenario reference points

| Scenario | Behavior described in Part A p. 5 |
| --- | --- |
| Dispensing | A nurse authenticates and requests medication for a patient; the ADC checks authorization, permits access to the required location, updates inventory, and logs the action. |
| Replenishment | An authorized pharmacy technician adds stock; the ADC updates inventory and records it. |
| Hardware fault | A drawer does not close correctly; the ADC detects it and determines an appropriate response. |
| Communication loss | The ADC loses the monitor link, continues local operation, and manages information that cannot immediately be sent. |

The source does not prescribe exact inventory commit timing, count-sensor semantics, recovery steps, or an offline authorization policy. These need precise specifications and justified team decisions. Safe local behavior during link loss must remain possible; unrestricted offline access is not implied.

## Part B and the ownership boundary

Sources: part-b.pdf pp. 1-6; part-a.pdf pp. 1-3; both Figure 1 diagrams on p. 4.

The HMS supervises one or more ADCs, with support for multiple units and future growth. It manages users/roles, schedules and device configuration, incoming events, dashboards/alerts, authorization decisions or records, refill/maintenance coordination, and safety-relevant evidence at the application level. It is safety-critical even though it does not physically release medication.

Its main capabilities are ADC communication, inventory supervision, alarm management, historical data, reporting, operator dashboards, cabinet-health monitoring, responding to ADC requests, and distributing operational/configuration information.

The HMS does not directly control physical cabinet components and does not own the ADC's internal software design. The ADC owns final local safety checks and commands to locks, slots, sensors, dispensing actuators, and motor/carousel components if the team's cabinet design includes them. Hardware examples in Part B are not a requirement to implement every listed mechanism.

| Concern | ADC ownership | HMS ownership |
| --- | --- | --- |
| Access and authorization | Enforce protected local actions and safe access | Manage application users/roles and handle agreed authorization workflows |
| Dispense | Control cabinet access and final local safety decisions | Coordinate/authorize agreed workflows and display reported outcomes |
| Inventory | Maintain cabinet inventory and record local changes | Supervise inventory across cabinets using received data |
| Faults and health | Detect local faults, react safely, record/report status | Receive/manage alarms and detect/report unavailable cabinets |
| Evidence | Record local operations, including during outages | Preserve received events/history and support review/reporting |

Hospital patient-information systems, medication decision processes, and network infrastructure design are outside Part B scope. Typical HMS users include nurses, pharmacists, technicians, and administrators. Its assumptions include existing ADC interfaces, valid user accounts, hospital network infrastructure, and available ADC operational information.

HMS example scenarios (part-b.pdf p. 5): a pharmacist reviews inventory across cabinets; an ADC alarm is received, stored, and displayed; a silent cabinet is detected and its status updated; historical dispensing information is retrieved for review. Constraints include consistent received data, retained important events/history, controlled user access, communication-failure detection, and expandability.

## The ADC-HMS contract is team-defined

Sources: part-a.pdf pp. 5-6; part-b.pdf p. 6; deliverable-2.pdf p. 2; best-practices.pdf p. 4.

No exact communication interface is supplied. The teams must agree on what each side provides/requires, direction of information flow, message formats, responses, communication requirements, synchronization, and failure behavior. Exchanged information may include operational status, inventory, alarms, maintenance, and health.

The ADC team defines its provided/required information, communications, local handling of failures, and synchronization needs. The HMS team defines incoming/outgoing information, communications, storage/synchronization, and handling of unavailable ADCs.

Treat the interface as a contract. Validate received data and coordinate changes early. The source does not mandate HTTP, TCP, JSON, SQLite, acknowledgement formats, retry intervals, event identifiers, scheduling policies, or authentication mechanisms. Such details may still be justified by the team's documented design and tests. Do not mistake an existing implementation choice for a course mandate, or lack of a named technology for a prohibition.

## Deliverable 1: requirements foundation

Source: deliverable-1.pdf pp. 1-3.

Purpose: establish what the system does and for whom, then keep requirements, stories, architecture, and UML consistent.

The requirements document must include:

- Introduction, purpose, scope, and context.
- Functional requirements organized by capability, with unique IDs; each atomic, unambiguous, and verifiable. ADC coverage includes authentication, inventory, dispensing, events, faults, modes, and communication; HMS coverage includes its monitoring capabilities.
- Non-functional requirements for safety, security, reliability, availability, performance, traceability/auditability, and usability.
- Role/goal/benefit user stories, with testable acceptance criteria such as Given/When/Then; use INVEST qualities.
- A conceptual high-level architecture showing major components, actors, hardware, partner system, and labeled directional exchanges. Clearly mark the ADC-HMS boundary. Detailed module decomposition belongs in Deliverable 2.
- A conceptual domain/class model; use-case diagrams with appropriate include/extend relations; activity diagrams for at least four scenarios including normal and off-normal paths; state machines showing modes/lifecycles, triggers, and invalid/fault-event handling.
- Traceability: requirement ID -> user story -> architecture component -> stakeholder or source.
- Explicit assumptions/decisions, including accessibility, patient safety, privacy, authorized access, and accountability.

The demonstration checks consistency across all views, understanding by all members, verifiability, and the ability to reason about a new actor/story. Preserve the established IDs for later design and test traceability.

## Deliverable 2: completed baseline to preserve while fixing scope

Source: deliverable-2.pdf pp. 1-3.

Purpose: refine required behavior precisely, create a modular design with documented interfaces and information hiding, and demonstrate an interactive working implementation. A design document builds on Deliverable 1. Code is assessed live, not submitted as the document file.

Required design-document content:

1. Context and changes since Deliverable 1, referencing existing requirement/story IDs.
2. Precise specifications framed by the four-variable model: monitored/controlled variables, software inputs/outputs, and NAT/REQ relations. Safety-critical behavior needs precise preconditions, postconditions, and state invariants.
3. Parnas-style module decomposition: each module hides an anticipated change. State responsibilities and exported operations, inputs/outputs, assumptions, effects, and exceptions. Include the external ADC-HMS interface and other-side-unavailable behavior.
4. Implementation mapping from design modules and Deliverable 1 state/activity models to actual files/classes.
5. Extended traceability: requirement ID -> precise specification -> module -> code (file/class).
6. New assumptions/decisions and their rationale, continuing accessibility and ethical considerations.

Choose boundaries around changeable hardware interfaces, communication protocols, UI, and storage rather than merely splitting a workflow into steps. The implementation and its documented interfaces must agree.

The live solution must let TAs exercise key Deliverable 1 scenarios: for example ADC authenticate -> dispense -> log, or HMS receive alarm -> display, plus an off-normal path such as a hardware fault or lost communication. Every member must explain the modules, interfaces, design choices, and the impact of a revised requirement.

The later cleanup should retain this demonstrable modular baseline and update affected documents/traceability when behavior or interfaces change.

## Deliverable 3: upcoming safety, testing, and integration evidence

Source: deliverable-3.pdf pp. 1-5.

One full-team PDF with six sections is required. FMEA and test plans are separate for ADC and Monitoring System and clearly labeled. Everyone must understand both parts and their boundary.

### 1. Introduction/context

Describe both systems, earlier ownership and current work allocation, and a one-paragraph integration outcome: what works end to end, what does not, and why.

### 2. FMEA: one for each part

- At least five failure modes per part, each with a unique ID such as F-ADC-01 or F-MON-01.
- Required columns: ID; component; failure mode; causal factors; immediate effect; system effect (hazard/harm).
- The system-effect column must identify the possible hazard/harm, not just repeat the component failure.
- Derive three to five uniquely identified safety requirements per part, explicitly linking each to the FMEA rows it mitigates.

### 3. Testing plan: one for each part independently

- Choose statement, branch, condition, or MC/DC coverage and justify the choice in a sentence. Exhaustive coverage is not required.
- At least six unit test cases per part for key modules, including at least one off-normal or boundary case.
- Required columns: ID; test inputs; expected result; traces to requirement/specification/safety requirement; observed result; pass/fail.
- Run the tests and fill in observed results and pass/fail by submission. Honestly reported failing tests are acceptable evidence; fabricated success is not.
- Explain in one or two sentences how the part's own modules are integrated/tested along the USES relation (top-down or bottom-up), and what stubs/drivers are needed.
- These plans must not depend on the real ADC-HMS integration. Replace the other system with a stub/driver where needed.

### 4. Integration report: approximately one page

State the agreed boundary contract/data/directions, order/approach, what was stubbed, responsibilities, and actual or planned combined testing. Identify three integration problems and root causes; if fewer occurred, discuss planning/attempt risks or near misses instead. Describe three design/interface/process changes that would have made integration smoother.

### 5. Ethics reflection: approximately half a page

One short system-specific paragraph on conflicting stakeholder interests and the design tradeoff, justified with an ethical framework/code; another on equitable safe use for people with differing needs. Examples include fast access versus safeguards, detailed accountability versus staff privacy, readable text, clear errors, and alarms that do not depend on color or sound alone. This section is assessed in the document only, not the demo.

### 6. Assumptions and decisions

Document new assumptions and resulting decisions.

### Integration grading distinction

The base grade comes from safety analysis, testing plans, integration planning/reporting, and ethics; it does not require flawless or successful ADC-HMS integration. A real integration demonstrated live can recover up to 10 lost demo marks, with the demo capped at 70 and the deliverable capped at 100. Partial genuine integration can earn partial bonus.

For the bonus, run both systems together and show at least one scenario crossing the boundary, such as a dispense appearing on the dashboard or an ADC alarm being received/displayed. An off-normal link-loss case strengthens it. Explain what is and is not integrated. This grading distinction does not erase the requirement to plan/attempt integration and report honestly.

## Best-practice guidance relevant to removing unnecessary implementation

Source: best-practices.pdf pp. 1-4. These are recommendations complementing the handouts, not a new detailed specification.

- Understand the problem, scope, stakeholders, responsibilities, and assumptions before implementing.
- Prefer a well-structured incremental solution over implementation size. Keep modules cohesive, simple, maintainable, and named clearly; avoid unnecessary hard-coded values.
- For the ADC, emphasize correct behavior, state management, valid transitions, safety/security checks, abnormal paths, and event recording. Treat sensors/actuators as software interfaces; realistic hardware simulation is not the main objective.
- For HMS, organize around operational workflows; support multiple ADCs without a fixed-count assumption; separate user management, communications, reporting, and data; validate requests; handle incomplete/unavailable data; keep evidence consistent and traceable.
- Avoid unnecessary complexity such as elaborate databases or advanced dashboards. This is not a blanket ban on persistence or on the required operator dashboard capability.
- Verify modules, normal and failure paths, and integrated scenarios incrementally. Reserve time for debugging and validation.
- Document important decisions, coordinate interface changes, use version control, and integrate regularly.

## How to use this context in the next cleanup

The following is an interpretation/work aid derived from the documents, not an additional course requirement or an approved removal list.

For a disputed implementation, identify the behavior and its owner (ADC, HMS, hardware adapter, or integration contract), then trace it to a course capability, team requirement/acceptance criterion, precise specification, or documented assumption. Check the team's actual submitted documents and contract before classifying it as unnecessary. Features may be required, justified team choices, conflicting with a boundary, or unsupported complexity; those are different reasons for action.

In particular:

- Check whether code is implementing excluded mechanical/clinical/hospital-system responsibilities or duplicating the other system's internals.
- Preserve cabinet-side authorization enforcement, accurate stock/accounting evidence, fault detection, explicit state handling, logging, and safe local behavior during communication loss.
- Do not remove a local UI, persistence mechanism, simulated hardware interface, or failure-recovery behavior merely because the high-level source does not dictate its exact implementation.
- Simplify excessive simulation and infrastructure only after checking which documented observable behaviors depend on them.
- Keep required behavior separate from chosen mechanisms (transport, storage engine, timings, UI layout, retry protocol, role policy).
- When changing a behavior/interface, update the affected specification, module interface, traceability, diagrams, assumptions, and meaningful tests as applicable.

Open points before specific implementation changes: which behaviors the user wants corrected; the team's actual Deliverable 1/2 baseline and requirement IDs; the agreed ADC-HMS contract; any TA/ReQuest clarifications; current integration status; and confirmation of the contradictory Deliverable 3 deadline.

## User-requested implementation corrections (2026-11-11)

Each of CAB1, CAB2, and CAB3 now holds acetaminophen, ibuprofen, and vitamin C, with stock and dispense limits tracked by cabinet and medication. Existing saved stock is preserved; previously missing medication entries are seeded. Cabinet and medication selection are separate. A session can dispense multiple medications within its ADC; switching ADC signs out of the original cabinet and requires fresh authentication. Active requests prevent either selection from changing. The existing shared simulated drawer remains one per ADC, and unresolved access blocks the whole ADC until reconciliation/recovery. See adc/TRANSACTIONS.md for the current interface and management/DECISIONS.md for the rationale.
