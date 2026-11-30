"""Run the ADC with a test console that drives its live cabinet controllers."""

import json
import sys
from contextlib import closing, redirect_stdout
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from adc import app
from adc.states import FaultType
from adc.storage import FaultStore
from adc.workflow import DispenseWorkflow


def perform(action, workflow, faults):
    if action == "dispense-and-raise":
        workflow.login("TEST-NURSE-001")
        workflow.begin(2)
        workflow.open_drawer()
        workflow.close_drawer()
        receipt = workflow.confirm(2)
        workflow.cabinet.report_fault(FaultType.DRAWER_OPEN_TIMEOUT, "Drawer test")
        fault, = workflow.cabinet.active_faults
        return {"dispensedAt": int(receipt.timestamp.timestamp()),
                "raisedAt": int(fault.detected_at.timestamp()), "alarmId": fault.event_id}
    if action == "clear":
        workflow.cabinet.recover("TEST-TECHNICIAN-001")
        row, = faults.fault_history("CAB1")
        return {"clearedAt": int(datetime.fromisoformat(row["cleared_at"]).timestamp())}
    raise ValueError(action)


def test_console(cabinets, delivery, logger, hms_status):
    workflow = DispenseWorkflow(cabinets, cabinets[0].dispensing.authorization)
    with closing(FaultStore(Path(sys.argv[1]) / "faults.sqlite3")) as faults:
        for command in sys.stdin:
            result = perform(command.strip(), workflow, faults)
            print(json.dumps(result), file=sys.__stdout__, flush=True)


if __name__ == "__main__":
    with redirect_stdout(sys.stderr), patch.object(app, "_monitor", test_console):
        app.main([])
