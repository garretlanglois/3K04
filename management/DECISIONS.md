# Project Descisions

This file shall serve to document the different design decisions undertaken by our team.


### Decision 1. Multiple medications and cabinet-specific sessions (2026-11-11)

The user requested that each example ADC contain all three example medications
and that sign-in at one ADC never authorize dispensing at another ADC.

- Keep CAB1, CAB2, and CAB3; stock acetaminophen, ibuprofen, and vitamin C in each.
  Inventory continues to use the existing (cabinet_id, medication_id) key. Seed
  new entries without resetting previously saved stock or changing history.
- Keep one shared simulated drawer and one mode/dispensing service per ADC.
  Medication selection chooses the stock record; it does not create another ADC.
  Each ADC still allows only one active/unresolved access request at a time.
- Separate cabinet and medication selection in the operator UI. Changing
  medication within an ADC retains sign-in. Changing ADC revokes the current
  identity, audits sign-out against the original ADC, and requires fresh sign-in
  at the destination, including on return to an ADC used earlier.
- Reject cabinet or medication changes while a request is active. An unresolved
  request blocks the entire ADC. Recovery validates all configured medication
  records, not just the selected medication.
- Keep confirmed dispensing, stock limits, fault handling, offline evidence,
  and saved inventory behavior covered by regression tests. Use temporary
  stores for tests so validation does not alter demo inventory.


