"""Run: python demo.py"""

from adc_logging import configure_logging
from state_machine import CabinetStateMachine, Event, TransitionRejected


class SimulatedDrawers:
    def __init__(self, logger):
        self.logger = logger

    def lock_all(self):
        self.logger.info("Hardware: all simulated drawers locked")


def main():
    logger = configure_logging()
    drawers = SimulatedDrawers(logger)
    cabinet = CabinetStateMachine(drawers, logger)
    print("Startup:", cabinet.state.value)

    cabinet.handle(Event.SELF_TEST_PASSED)
    print("Self-test passed:", cabinet.state.value)
    print("Dispensing allowed by mode:", cabinet.dispensing_allowed)

    try:
        cabinet.handle(Event.REQUEST_MAINTENANCE)
    except TransitionRejected as exc:
        print("Unauthorized request rejected:", exc)

    cabinet.handle(Event.CRITICAL_FAULT, detail="Simulated electrical hazard")
    print("Critical fault:", cabinet.state.value)
    print("Dispensing allowed by mode:", cabinet.dispensing_allowed)

    cabinet.handle(Event.REQUEST_MAINTENANCE, maintenance_authorized=True)
    print("Technician begins repair:", cabinet.state.value)
    cabinet.handle(Event.MAINTENANCE_COMPLETED, maintenance_authorized=True)
    print("Repair completed; recheck required:", cabinet.state.value)
    cabinet.handle(Event.SELF_TEST_PASSED)
    print("Self-test passed again:", cabinet.state.value)

    print("\nAudit trail:")
    for entry in cabinet.audit:
        print(f"  {entry.event}: {entry.previous.value} -> {entry.current.value} "
              f"(accepted={entry.accepted}) {entry.detail}")


if __name__ == "__main__":
    main()
