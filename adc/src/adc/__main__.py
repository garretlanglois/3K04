"""Launch the ADC package with ``python -m adc``."""

from adc.app import main

"""Run the ADC with a simple periodic state check: python main.py."""

import time

from adc_logging import configure_logging
from demo import SimulatedDrawers
from state_machine import CabinetStateMachine


T_TELEM = 10  # Seconds between status updates, from the requirements constants.


def main():
    logger = configure_logging()
    cabinet = CabinetStateMachine(SimulatedDrawers(logger), logger)

    try:
        while True:
            state = cabinet.state.name
            print(f"ADC state: {state}")
            logger.info("ADC state: %s", state)
            time.sleep(T_TELEM)
    except KeyboardInterrupt:
        print("ADC stopped.")
        logger.info("ADC stopped.")


if __name__ == "__main__":
    main()