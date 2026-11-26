"""Alarm presentation without a display server or production database."""

import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from adc.states import FaultType
from adc.ui import DispensingWindow, SEVERITY_COLOURS
from adc.workflow import DispenseWorkflow


class AlertTests(unittest.TestCase):
    def setUp(self):
        self.flow = DispenseWorkflow.__new__(DispenseWorkflow)
        self.flow.cabinet_id = 'CAB1'
        self.flow.cabinets = {
            key: SimpleNamespace(cabinet_id=key, active_faults=[])
            for key in ('CAB1', 'CAB2')
        }
        self.window = DispensingWindow.__new__(DispensingWindow)
        self.window.workflow = self.flow
        for name in ('alarm', 'alarm_label', 'fault_status', 'fault_label'):
            setattr(self.window, name, Mock())

    def fault(self, cabinet, kind):
        self.flow.cabinets[cabinet].active_faults.append(SimpleNamespace(fault_type=kind))

    def test_all_fault_types_have_supported_severity(self):
        for kind in FaultType:
            self.assertIn(kind.severity(), ('warning', 'error', 'critical'))

    def test_other_cabinet_alarm_remains_visible_and_selected_severity_is_separate(self):
        self.fault('CAB1', FaultType.DRAWER_OPEN_TIMEOUT)
        self.fault('CAB2', FaultType.CRITICAL_HAZARD)
        self.window._refresh_alerts()
        self.assertIn('ALARM ACTIVE | CRITICAL', self.window.alarm.set.call_args.args[0])
        self.assertIn('DRAWER_OPEN_TIMEOUT [WARNING]', self.window.fault_status.set.call_args.args[0])
        self.window.fault_label.configure.assert_called_with(
            bg=SEVERITY_COLOURS['warning'][0], fg=SEVERITY_COLOURS['warning'][1])
        self.flow.cabinet_id = 'CAB2'
        self.window._refresh_alerts()
        self.assertIn('CRITICAL_HAZARD [CRITICAL]', self.window.fault_status.set.call_args.args[0])

    def test_alarm_clears_only_when_all_active_faults_clear(self):
        self.fault('CAB2', FaultType.STORAGE_FAULT)
        self.window._refresh_alerts()
        self.assertIn('ERROR', self.window.alarm.set.call_args.args[0])
        self.flow.cabinets['CAB2'].active_faults.clear()
        self.window._refresh_alerts()
        self.window.alarm.set.assert_called_with('ALARM CLEAR | No active cabinet faults')

    def test_unavailable_records_never_show_clear_or_warning_only(self):
        for kind in (None, FaultType.DRAWER_OPEN_TIMEOUT, FaultType.CRITICAL_HAZARD):
            self.flow.cabinets['CAB1'].active_faults.clear()
            if kind:
                self.fault('CAB1', kind)
            self.window._refresh_alerts(unavailable=True)
            self.assertIn('ALARM STATUS UNAVAILABLE', self.window.alarm.set.call_args.args[0])
            severity = 'critical' if kind is FaultType.CRITICAL_HAZARD else 'error'
            self.window.alarm_label.configure.assert_called_with(
                bg=SEVERITY_COLOURS[severity][0], fg=SEVERITY_COLOURS[severity][1])
