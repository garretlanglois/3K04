"""Boundary cases for translating stored records to the HMS protocol."""

import unittest

from adc.hms_messages import alarm_message, audit_messages
from adc.states import FaultType


class HmsMessageTests(unittest.TestCase):
    def test_alarm_severity_and_clearance(self):
        for fault, severity in ((FaultType.UNEXPECTED_UNLOCK, 'WARNING'),
                                (FaultType.LOCK_REQUEST_FAILED, 'CRITICAL'),
                                (FaultType.CRITICAL_HAZARD, 'CRITICAL')):
            with self.subTest(fault=fault):
                row = dict(event_id='original-occurrence', cabinet_id='CAB2', fault_type=fault.name,
                           detected_at='2026-01-01T00:00:00-05:00', cleared_at='2026-01-01T05:10:00Z')
                raised = alarm_message(row)
                clear = alarm_message(row, cleared=True)
                self.assertEqual(raised['payload'], dict(alarm_id=row['event_id'], type=fault.name,
                                                         severity=severity, raised_at=1767243600))
                self.assertEqual(clear['payload'], dict(raised['payload'], cleared_at=1767244200))
                self.assertEqual(clear['occurred_at'], clear['payload']['cleared_at'])
                self.assertNotEqual(raised['message_id'], clear['message_id'])
                self.assertEqual(clear, alarm_message(row, cleared=True))

    def test_failed_badge_only_exports_structured_audit_information(self):
        row = dict(event_id='denial', cabinet_id='CAB1', event_type='AUTHENTICATION',
                   timestamp='2026-01-01T00:00:00-05:00', outcome='DENIED', user_id=None,
                   attempted_id='unrecognized badge', reason='free text', patient_id='local only',
                   operation={'credential': 'local only'}, quantity=-1)
        event, = audit_messages(row)
        self.assertEqual(event['payload']['records'], [
            dict(event_type='AUTH_FAILED', occurred_at=1767243600, details={'outcome': 'DENIED'}),
        ])

    def test_reconciliation_reports_its_actor_and_the_verified_zero_count(self):
        row = dict(event_id='reconcile', cabinet_id='CAB3', event_type='STOCK_RECONCILED',
                   timestamp='2026-01-01T05:00:00Z', user_id='original-dispenser', actor_id='pharmacist',
                   medication_id='med', transaction_id='tx', previous_quantity=3, confirmed_count=0)
        event, inventory = audit_messages(row)
        record, = event['payload']['records']
        drawer, = inventory['payload']['drawers']
        self.assertEqual(record['user_id'], 'pharmacist')
        self.assertNotIn('order_id', record)
        self.assertEqual(drawer, dict(drawer_id=record['details']['drawer_id'], medication_id='med', quantity=0))
        self.assertEqual(inventory['occurred_at'], event['occurred_at'])
        self.assertNotEqual(inventory['message_id'], event['message_id'])
