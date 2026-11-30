"""Perform operator actions against the temporary ADC stores used by the HMS test."""

import json
import logging
import sys
from contextlib import closing, redirect_stdout
from datetime import datetime
from pathlib import Path

from adc.app import create_cabinets
from adc.authorization import authorization
from adc.states import FaultType
from adc.storage import FaultStore, InventoryStore
from adc.workflow import DispenseWorkflow


def perform(action, directory):
    logger = logging.getLogger("adc-test")
    users = authorization(logger)
    with closing(FaultStore(directory / "faults.sqlite3")) as faults, \
         closing(InventoryStore(directory / "inventory.sqlite3")) as inventory:
        workflow = DispenseWorkflow(create_cabinets(logger, faults, inventory, users), users)
        if action == "dispense-and-raise":
            workflow.login("TEST-NURSE-001")
            workflow.begin(2)
            workflow.open_drawer()
            workflow.close_drawer()
            receipt = workflow.confirm(2)
            workflow.cabinet.report_fault(FaultType.DRAWER_OPEN_TIMEOUT, "Drawer test")
            fault, = faults.active("CAB1")
            return {"dispensedAt": int(receipt.timestamp.timestamp()),
                    "raisedAt": int(fault.detected_at.timestamp()), "alarmId": fault.event_id}
        if action == "clear":
            workflow.cabinet.recover("TEST-TECHNICIAN-001")
            row, = faults.fault_history("CAB1")
            return {"clearedAt": int(datetime.fromisoformat(row["cleared_at"]).timestamp())}
        raise ValueError(action)


if __name__ == "__main__":
    with redirect_stdout(sys.stderr):
        result = perform(sys.argv[1], Path(sys.argv[2]))
    print(json.dumps(result))
