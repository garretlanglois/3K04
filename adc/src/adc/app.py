"""Wire up the ADC and start the operator window or console monitor."""
import argparse
import os
import sqlite3
import time
from pathlib import Path

from .adc_logging import configure_logging
from .controller import CabinetStateMachine, Dispensing
from .authorization import authorization
from .hardware import Drawer, SimulatedDrawers
from .models import InventoryRecord
from .states import FaultType, State
from .storage import FaultStore, InventoryStore
from .communication import DeliveryWorker, HttpSender
from .hms_link import cabinet_link


T_TELEM = 10  # Seconds between status updates, from the requirements constants.


class Acetaminophen(InventoryRecord):
    """Synthetic demonstration stock; counts/limits are example configuration."""

    def __init__(self, quantity=40, *, cabinet_id='CAB1'):
        super().__init__('DEMO-ACET', 'Acetaminophen', cabinet_id, quantity, max_dispense=5)


class Ibuprofen(InventoryRecord):
    def __init__(self, quantity=30, *, cabinet_id='CAB1'):
        super().__init__('DEMO-IBU', 'Ibuprofen', cabinet_id, quantity, max_dispense=4)


class VitaminC(InventoryRecord):
    def __init__(self, quantity=25, *, cabinet_id='CAB1'):
        super().__init__('DEMO-VITC', 'Vitamin C', cabinet_id, quantity, max_dispense=10)


def create_cabinets(logger, fault_store, inventory_store, authorization_service):
    """Create three independent ADCs, each stocked with all demo medications."""
    cabinets = []
    for cabinet_id in ('CAB1', 'CAB2', 'CAB3'):
        medications = [kind(cabinet_id=cabinet_id) for kind in (Acetaminophen, Ibuprofen, VitaminC)]
        hardware = SimulatedDrawers(logger)
        hardware.add_drawer(Drawer())
        cabinet = CabinetStateMachine(hardware, logger,
                                      cabinet_id=cabinet_id, store=fault_store)
        cabinet.dispensing = Dispensing(medications, inventory_store, cabinet, authorization_service)
        if cabinet.state is State.SELF_TEST:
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
        fault_path = directory / 'faults.sqlite3'
        inventory_path = directory / 'inventory.sqlite3'
        store = FaultStore(fault_path)
        inventory_store = InventoryStore(inventory_path)
        authorization_service = authorization(logger)
        cabinets = create_cabinets(logger, store, inventory_store, authorization_service)
        url = os.environ.get('ADC_HMS_URL')
        if url:
            delivery = DeliveryWorker(fault_path, inventory_path,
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
        with cabinet_link((c.cabinet_id for c in cabinets), fault_path, inventory_path, logger) as hms_status:
            if options.gui:
                from .ui import run_ui
                run_ui(cabinets, authorization_service, delivery, hms_status)
            else:
                _monitor(cabinets, delivery, logger, hms_status)
    except KeyboardInterrupt:
        print("ADC stopped.")
        logger.info("ADC stopped.")
    finally:
        if delivery is not None:
            delivery.close()
        store.close()
        inventory_store.close()


def _monitor(cabinets, delivery, logger, hms_status=None) -> None:
    """Poll hardware continuously and print periodic console status."""
    next_status = time.monotonic()
    while True:
        for cabinet in cabinets:
            cabinet.check_hardware()
        current_status = time.monotonic()
        if current_status >= next_status:
            for cabinet in cabinets:
                try:
                    inventories = cabinet.dispensing.inventory_snapshot()
                except (sqlite3.Error, OSError, ValueError) as exc:
                    cabinet.report_fault(FaultType.STORAGE_FAULT, f'Unable to read inventory: {exc}')
                    continue
                for inventory in inventories:
                    print(f'ADC state: {cabinet.state.name} | ADC={cabinet.cabinet_id} | '
                          f'{inventory.medication_name}: {inventory.quantity} units'
                          f'{" (UNVERIFIED; quantity confirmation/reconciliation required)" if cabinet.dispensing.inventory_uncertain else ""}',
                          flush=True)
                    logger.info('ADC %s state: %s | medication=%s | stock=%s',
                                cabinet.cabinet_id, cabinet.state.name,
                                inventory.medication_id, inventory.quantity)
            if hms_status:
                for cabinet, status in hms_status.items():
                    print(f'{cabinet}: {status}', flush=True)
            else:
                print('Event delivery: ' + ('online' if delivery and delivery.online else 'offline; events retained'), flush=True)
            next_status = current_status + T_TELEM
        time.sleep(0.1)
