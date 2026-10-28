# High-level ADC and Monitoring System class diagram

The revised model is one page with nine principal classes. It keeps the eight concepts from the supplied image and adds the Monitoring System. Only selected attributes and essential relationships are shown.

`ADC_HMS_UML.drawio` is the editable one-page diagram. `01-core-class-diagram.svg` and its PNG are the current image exports. `D:\SFWRENG_3K04\output\pdf\ADC_HMS_UML.pdf` is the current single-page A4 landscape PDF. The older files numbered 02 and 03 contain supporting views from the earlier detailed version and are not part of this simplified model.

The sources remain the three supplied PDFs, requirements tracker, reference image, and repository context. Authentication caches, synchronization mechanisms, configuration delivery, medication schedules, and detailed lifecycle states are abstracted out of this high-level view.

`MedicationTransaction` replaces Medication status because it represents dispensing and replenishment events. The performing user, affected medication, and target inventory location are shown as associations. The location's owning ADC determines which cabinet the transaction concerns.

The ADC handles local dispensing and safety checks; the Monitoring System provides central supervision and reporting. Reports may summarize inventory, transactions, maintenance, and alarms. The alarm summary association is shown as one representative relationship rather than connecting Report to every record class.

Multiplicity assumptions: one Monitoring System supervises multiple ADCs; one ADC contains one or more inventory locations; each location stores at most one medication kind; one medication can appear in many locations and transactions. The diagram uses string status attributes to keep this view conceptual.

A dispense event is not proof of administration. Historical records must remain available after a cabinet or user account is deactivated. Detailed safety, authorization, and offline behavior still belong in the requirements and behavior models.
