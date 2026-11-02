"""Local credential checks, role permissions, sessions, and emergency permission.

TODO: Define authorization operations and results for protected cabinet actions.
Use cached authorization data through the storage interface. Keep the ordinary
role permissions distinct from explicitly granted emergency-override permission.
"""

import json
import logging
from pathlib import Path


class authorization():
    def __init__(self, logger):
        self.logger = logger
        self.json_path = (
            Path(__file__).resolve().parents[2]
            / "tests"
            / "fixtures"
            / "authorization_users.json"
        )
        with self.json_path.open("r", encoding="utf-8") as f:
            self.authorization_data = json.load(f)
        self.nurse_permissions = {
            user["user_id"]: user["authenticated"]
            for user in self.authorization_data["users_by_role"]["nurse"]
        }
        self.pharmacist_permissions = {
            user["user_id"]: user["authenticated"]
            for user in self.authorization_data["users_by_role"]["pharmacist"]
        }
        self.technician_permissions = {
            user["user_id"]: user["authenticated"]
            for user in self.authorization_data["users_by_role"]["technician"]
        }

    def check_cabinet_access(self, user_id: str, role: str) -> bool:
        """Check if the user has access to the specified cabinet."""
        if role == "nurse":
            permissions = self.nurse_permissions
        elif role == "pharmacist":
            permissions = self.pharmacist_permissions
        elif role == "technician":
            permissions = self.technician_permissions
        else:
            self.logger.warning(f"User {user_id} has an unknown role: {role}.")
            return False

        if user_id not in permissions:
            self.logger.warning(f"User {user_id} with role {role} is not in the database of authorized users for cabinet access.")
            return False
        elif permissions[user_id] is not True:
            self.logger.info(f"User {user_id} with role {role} is not authorized for cabinet access.")
            return False
        else:
            self.logger.info(f"User {user_id} with role {role} is authorized for cabinet access.")
            return True

    def check_operation(self, user_id: str, operation: str) -> bool:
        """Look up the cached role rather than accepting a role from the caller.

        The legacy 'technician' fixture means maintenance technician. Pharmacy
        technicians must be represented separately as 'pharmacy_technician'.
        """
        permissions = {
            'nurse': {'DISPENSE'},
            'charge_nurse': {'DISPENSE'},
            'pharmacist': {'DISPENSE', 'RESTOCK'},
            'pharmacy_technician': {'RESTOCK'},
            'technician': {'MAINTENANCE'},
            'maintenance_technician': {'MAINTENANCE'},
        }
        matches = [(role, user) for role, users in self.authorization_data['users_by_role'].items()
                   for user in users if user.get('user_id') == user_id]
        allowed = (len(matches) == 1 and matches[0][1].get('authenticated') is True
                   and operation in permissions.get(matches[0][0], set()))
        self.logger.log(logging.INFO if allowed else logging.WARNING,
                        '%s | staff=%s | operation=%s',
                        'AUTHORIZED' if allowed else 'DENIED', user_id, operation)
        return allowed
