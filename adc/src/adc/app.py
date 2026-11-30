"""Wire up the ADC and start the operator window or console monitor."""
import argparse
import json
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
CATALOG = json.loads(Path(__file__).with_name('simulator_catalog.json').read_text(encoding='utf-8'))
_MEDICATIONS_BY_ID = {med['medication_id']: med for med in CATALOG['medications']}
_DEFAULT_QUANTITY = object()


class _CatalogMedication(InventoryRecord):
    """Construct a named simulator medication, with an optional starting count."""

    def __init__(self, quantity=_DEFAULT_QUANTITY, *, cabinet_id=CATALOG['cabinet_ids'][0]):
        fields = self.template.copy()
        if quantity is not _DEFAULT_QUANTITY:
            fields['quantity'] = quantity
        super().__init__(cabinet_id=cabinet_id, **fields)


class Acetaminophen(_CatalogMedication):
    template = _MEDICATIONS_BY_ID['DEMO-ACET']


class Ibuprofen(_CatalogMedication):
    template = _MEDICATIONS_BY_ID['DEMO-IBU']


class VitaminC(_CatalogMedication):
    template = _MEDICATIONS_BY_ID['DEMO-VITC']


def create_cabinets(logger, fault_store, inventory_store, authorization_service):
    """Create three independent ADCs, each stocked with all demo medications."""
    cabinets = []
    for cabinet_id in CATALOG['cabinet_ids']:
        medications = [InventoryRecord(cabinet_id=cabinet_id, **med) for med in CATALOG['medications']]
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
        print(f'ADC: STORAGE_FAULT — startup blocked; records unavailable: {exc}', flush=True)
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
