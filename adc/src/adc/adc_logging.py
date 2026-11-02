import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path


EST = timezone(timedelta(hours=-5), "EST")


# Logging Levels
# DEBUG: Detailed information, typically of interest only when diagnosing problems.
# INFO: Confirmation that things are working as expected.
# WARNING: An indication that something unexpected happened, or indicative of some problem in the near future
# ERROR: Due to a more serious problem, the software has not been able to perform some function.
# CRITICAL: A serious error, indicating that the program itself may be unable to continue running.  

def configure_logging(log_directory: Path | None = None) -> logging.Logger:
    logger = logging.getLogger("adc")
    for handler in logger.handlers:
        if isinstance(handler, logging.FileHandler):
            return logger

    directory = Path(log_directory) if log_directory is not None else Path(__file__).parent / "logs"
    directory.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(EST).strftime("%Y-%m-%d_%H-%M-%S_%f%z")
    path = directory / f"adc_{timestamp}.log"
    handler = logging.FileHandler(path, encoding="utf-8")
    formatter = logging.Formatter("%(asctime)s EST | %(levelname)s | %(name)s | %(message)s")
    formatter.converter = lambda seconds: datetime.fromtimestamp(seconds, EST).timetuple()
    handler.setFormatter(formatter)
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    return logger
