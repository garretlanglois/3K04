"""Configure ADC file logging once at application startup."""

import logging
import time
from datetime import datetime, timezone
from pathlib import Path


def configure_logging(log_directory: Path | None = None) -> logging.Logger:
    logger = logging.getLogger("adc")
    for handler in logger.handlers:
        if isinstance(handler, logging.FileHandler):
            return logger

    directory = Path(log_directory) if log_directory is not None else Path(__file__).parent / "logs"
    directory.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%d_%H-%M-%S_%fZ")
    path = directory / f"adc_{timestamp}.log"
    handler = logging.FileHandler(path, encoding="utf-8")
    formatter = logging.Formatter("%(asctime)s UTC | %(levelname)s | %(name)s | %(message)s")
    formatter.converter = time.gmtime
    handler.setFormatter(formatter)
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    return logger
