"""Run the ADC with a test console that drives its live cabinet controllers."""

import json
import sys
from contextlib import closing, nullcontext, redirect_stdout
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import zmq

from adc import app
from adc.states import FaultType
from adc.storage import FaultStore
from adc.workflow import DispenseWorkflow


def perform(action, workflow, faults):
    if action == "check-configuration":
        try:
            workflow.login("TEST-NURSE-001")
        except PermissionError:
            revoked = True
        else:
            revoked = False
            workflow.logout()
        actor = workflow.login("RELIEF-BADGE")
        workflow.select_medication("DEMO-ACET")
        current = workflow.snapshot()
        try:
            workflow.begin(2)
        except ValueError:
            over_limit_denied = True
        else:
            over_limit_denied = False
            workflow.cancel()
        workflow.logout()
        return {"actor": actor, "revoked": revoked, "overLimitDenied": over_limit_denied,
                "medication": current["medication"], "limit": current["limit"], "stock": current["stock"]}
    if action == "offline-dispense":
        workflow.login("RELIEF-BADGE")
        workflow.select_medication("DEMO-ACET")
        workflow.begin(1)
        workflow.open_drawer()
        workflow.close_drawer()
        receipt = workflow.confirm(1)
        workflow.logout()
        return {"transactionId": receipt.transaction_id, "at": int(receipt.timestamp.timestamp())}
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
    # Simulate losing the HMS response after it commits the batch. All sends,
    # database writes and retry decisions still go through the production ADC.
    receive = zmq.Socket.recv_json

    def lose_batch_ack(socket, *args, **kwargs):
        incoming = receive(socket, *args, **kwargs)
        if incoming.get("message_type") == "ACK" and "batch_id" in incoming["payload"]:
            raise zmq.Again()
        return incoming

    loss = patch.object(zmq.Socket, "recv_json", lose_batch_ack) if "--lose-batch-acks" in sys.argv else nullcontext()
    with redirect_stdout(sys.stderr), patch.object(app, "_monitor", test_console), loss:
        app.main([])
