"""Shared data types exchanged through ADC component interfaces.

TODO: Define users and permissions, medications, drawers, inventory records,
transactions, events, and operation results. Keep these types independent of
Tkinter widgets, database connections, and network-protocol implementation details.
"""

from dataclasses import dataclass, field
from datetime import datetime
from uuid import uuid4

from .states import FaultType


class InventoryDataError(ValueError):
    """Required stored inventory/configuration is missing or invalid."""


@dataclass(frozen=True)
class Fault:
    fault_type: FaultType
    cabinet_id: str
    detected_at: datetime
    event_id: str = field(default_factory=lambda: str(uuid4()))
    transaction_id: str | None = None


def positive_quantity(quantity: int) -> None:
    """Reject fractions, booleans, zero and negative stock movements."""
    if type(quantity) is not int or quantity <= 0:
        raise ValueError('Quantity must be a positive whole number')


@dataclass
class InventoryRecord:
    """A medication template and current stock snapshot; SQLite is authoritative.

    Subclasses can provide their own defaults by calling super().__init__().
    Editing this object alone never changes the database.
    """

    medication_id: str
    medication_name: str
    cabinet_id: str
    quantity: int
    max_dispense: int

    def validate(self) -> None:
        for value in (self.medication_id, self.medication_name, self.cabinet_id):
            if not isinstance(value, str) or not value.strip():
                raise ValueError('Medication ID, name and ADC ID must be nonempty strings')
        if type(self.quantity) is not int or self.quantity < 0:
            raise ValueError('Stock must be a nonnegative whole number')
        positive_quantity(self.max_dispense)

    def __post_init__(self):
        self.validate()


@dataclass(frozen=True)
class InventoryTransaction:
    """One confirmed stock movement, also retained until HMS acknowledges it."""

    transaction_id: str
    cabinet_id: str
    medication_id: str
    user_id: str
    operation: str
    quantity: int
    quantity_before: int
    quantity_after: int
    timestamp: datetime
