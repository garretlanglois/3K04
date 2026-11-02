"""Run a small hardware example: python -m adc.fault_demo unlock|sensor|startup|hazard."""

import argparse

from .adc_logging import configure_logging
from .controller import CabinetStateMachine
from .hardware import Drawer, SimulatedDrawers


#python -m adc.fault_demo unlock
#python -m adc.fault_demo sensor
#python -m adc.fault_demo startup
#python -m adc.fault_demo hazard

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('scenario', choices=['unlock', 'sensor', 'startup', 'hazard'])
    scenario = parser.parse_args().scenario
    logger = configure_logging()
    drawer = Drawer()
    hardware = SimulatedDrawers(logger)
    hardware.add_drawer(drawer)
    drawer.startup_error = scenario == 'startup'
    # Standalone examples use a fresh controller and file log, without SQLite.
    cabinet = CabinetStateMachine(hardware, logger, cabinet_id='DEMO')
    cabinet.run_self_test()
    if scenario == 'unlock':
        drawer.simulate_unlock_failure()
        cabinet.start_simulated_dispense(authorized=True)
    elif scenario in ('sensor', 'hazard'):
        cabinet.start_simulated_dispense(authorized=True)
        if scenario == 'sensor':
            drawer.open()
            drawer.sensor_failed = True
        else:
            drawer.critical_hazard = True
        cabinet.check_hardware()
    print(f'State: {cabinet.state.name}; operation: {cabinet.dispense_status}; '
          f'open: {drawer.isOpen}; lock feedback: {drawer.locked}')


if __name__ == '__main__':
    main()
