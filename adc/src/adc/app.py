"""Application composition: create and connect the ADC components at startup.

TODO: Load configuration, construct adapters and the controller, perform startup
checks, and start the local interface. Keep component construction in this module
instead of coupling the controller to concrete storage, hardware, or UI classes.
"""
import argparse
import time
from pathlib import Path
import sqlite3
import os
from datetime import datetime

from .adc_logging import configure_logging
from .controller import CabinetStateMachine, Dispensing, EST
from .authorization import authorization
from .hardware import Drawer, SimulatedDrawers
from .models import Fault, InventoryRecord
from .states import Event, FaultType
from .storage import FaultStore, InventoryStore
from .communication import DeliveryWorker, HttpSender


T_TELEM = 10  # Seconds between status updates, from the requirements constants.


class Acetaminophen(InventoryRecord):
    """Synthetic demonstration stock; counts/limits are example configuration."""

    def __init__(self, quantity=40):
        super().__init__('DEMO-ACET', 'Acetaminophen', 'CAB1', quantity, max_dispense=5)


class Ibuprofen(InventoryRecord):
    def __init__(self, quantity=30):
        super().__init__('DEMO-IBU', 'Ibuprofen', 'CAB2', quantity, max_dispense=4)


class VitaminC(InventoryRecord):
    def __init__(self, quantity=25):
        super().__init__('DEMO-VITC', 'Vitamin C', 'CAB3', quantity, max_dispense=10)


def create_cabinets(logger, fault_store, inventory_store, authorization_service):
    """Create the demo medication instances, each in its own ADC/drawer."""
    cabinets = []
    for medication in (Acetaminophen(), Ibuprofen(), VitaminC()):
        hardware = SimulatedDrawers(logger)
        hardware.add_drawer(Drawer())
        cabinet = CabinetStateMachine(hardware, logger,
                                      cabinet_id=medication.cabinet_id, store=fault_store)
        cabinet.dispensing = Dispensing(medication, inventory_store, cabinet, authorization_service)
        if cabinet.state.name == 'SELF_TEST':
            cabinet.run_self_test()
        cabinets.append(cabinet)
    return cabinets


def main(argv=None) -> None:
    """Start console monitoring or the interactive local dispensing window."""
    parser = argparse.ArgumentParser(description='ADC simulator')
    parser.add_argument('--gui', action='store_true', help='Open the interactive dispensing interface')
    options = parser.parse_args(argv)
    logger = configure_logging()
    store = None
    inventory_store = None
    delivery = None
    try:
        directory = Path(__file__).resolve().parents[2] / 'data'
        store = FaultStore(directory / 'faults.sqlite3')
        inventory_store = InventoryStore(directory / 'inventory.sqlite3')
        authorization_service = authorization(logger)
        cabinets = create_cabinets(logger, store, inventory_store, authorization_service)
        url = os.environ.get('ADC_HMS_URL')
        if url:
            delivery = DeliveryWorker(directory / 'faults.sqlite3', directory / 'inventory.sqlite3',
                                      HttpSender(url, os.environ.get('ADC_HMS_TOKEN', 'demo-token')), logger)
            delivery.start()
    except (sqlite3.Error, OSError, ValueError, KeyError) as exc:
        if store is not None:
            store.close()
        if inventory_store is not None:
            inventory_store.close()
        print(f'ADC CAB1: STORAGE_FAULT — startup blocked; records unavailable: {exc}', flush=True)
        return

    try:
        if options.gui:
            from .ui import run_ui
            run_ui(cabinets, authorization_service, delivery)
            return
        next_status = time.monotonic()
        while True:
            for cabinet in cabinets:
                cabinet.check_hardware()
            current_status = time.monotonic()
            if current_status >= next_status:
                for cabinet in cabinets:
                    try:
                        inventory = cabinet.dispensing.refresh()
                    except (sqlite3.Error, OSError, ValueError) as exc:
                        cabinet.handle(Event.CRITICAL_FAULT,
                                       detail=f'Unable to read inventory: {exc}',
                                       fault=Fault(FaultType.STORAGE_FAULT, cabinet.cabinet_id, datetime.now(EST)))
                        continue
                    print(f'ADC state: {cabinet.state.name} | ADC={cabinet.cabinet_id} | '
                          f'{inventory.medication_name}: {inventory.quantity} units'
                          f'{" (UNVERIFIED; quantity confirmation/reconciliation required)" if cabinet.dispensing.inventory_uncertain else ""}',
                          flush=True)
                    logger.info('ADC %s state: %s | medication=%s | stock=%s',
                                cabinet.cabinet_id, cabinet.state.name,
                                inventory.medication_id, inventory.quantity)
                print('HMS: ' + ('online' if delivery and delivery.online else 'offline; events retained'), flush=True)
                next_status = current_status + T_TELEM
            time.sleep(0.1)
    except KeyboardInterrupt:
        print("ADC stopped.")
        logger.info("ADC stopped.")
    finally:
        if delivery is not None:
            delivery.close()
        store.close()
        inventory_store.close()
