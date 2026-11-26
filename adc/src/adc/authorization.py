"""Cached role checks and audited sign-in for the cabinet.

The existing synthetic staff-ID cache simulates badge input. Managed cache
updates, inactivity expiry, and emergency authorization remain separate work.
"""

import json
import logging
from pathlib import Path


class authorization:
    def __init__(self, logger):
        self.logger = logger
        self.json_path = Path(__file__).with_name('authorization_users.json')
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
        allowed = permissions[user_id] is True
        status = 'authorized' if allowed else 'not authorized'
        self.logger.info(f"User {user_id} with role {role} is {status} for cabinet access.")
        return allowed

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


class OperatorSession:
    """Track the signed-in operator and audit sign-in, denial and sign-out.

    login() accepts a non-secret synthetic staff ID and requires cached DISPENSE
    permission. Identity is established only after its audit event commits.
    require_user() rechecks the current cached permission before returning the ID
    for a controller request; the controller still owns mode/hardware/stock rules.

    Persistence errors propagate to the calling workflow. logout() clears identity
    even if its audit fails. Callers must finish/cancel active cabinet transactions
    before changing users. The session is kept in memory.
    """

    def __init__(self, authorization_service, audit_store, *, cabinet_id: str):
        self._authorization = authorization_service
        self._user_id: str | None = None
        self.select_cabinet(audit_store, cabinet_id=cabinet_id)

    def select_cabinet(self, audit_store, *, cabinet_id: str) -> None:
        """Changing cabinets revokes identity before routing subsequent audit events."""
        if not isinstance(cabinet_id, str) or not cabinet_id.strip():
            raise ValueError('cabinet_id must be a nonempty string')
        if hasattr(self, '_cabinet_id') and cabinet_id != self._cabinet_id:
            self.logout()
        self._audit = audit_store
        self._cabinet_id = cabinet_id

    @property
    def user_id(self) -> str | None:
        return self._user_id

    def login(self, badge_id: str) -> str:
        """Return the permitted staff ID, or deny without establishing identity."""
        if self._user_id is not None:
            self._audit.record_event('AUTHENTICATION', cabinet_id=self._cabinet_id,
                                     outcome='REJECTED', user_id=self._user_id,
                                     reason='ALREADY_SIGNED_IN')
            raise RuntimeError('Sign out before signing in as another user')
        if not isinstance(badge_id, str):
            self._audit.record_event('AUTHENTICATION', cabinet_id=self._cabinet_id,
                                     outcome='REJECTED', reason='INVALID_BADGE_INPUT')
            raise ValueError('Demo badge ID must be a string')
        badge_id = badge_id.strip()
        if not self._authorization.check_operation(badge_id, 'DISPENSE'):
            self._audit.record_event('AUTHENTICATION', cabinet_id=self._cabinet_id,
                                     outcome='DENIED', user_id=None, attempted_id=badge_id,
                                     operation='DISPENSE', reason='BADGE_NOT_PERMITTED')
            raise PermissionError('Badge is not permitted to dispense')
        self._audit.record_event('AUTHENTICATION', cabinet_id=self._cabinet_id,
                                 outcome='SUCCESS', user_id=badge_id, operation='DISPENSE')
        self._user_id = badge_id
        return badge_id

    def logout(self) -> None:
        """Revoke the current identity and record its actor; repeated logout is a no-op."""
        actor = self._user_id
        self._user_id = None
        if actor is not None:
            self._audit.record_event('SIGN_OUT', cabinet_id=self._cabinet_id,
                                     outcome='SUCCESS', user_id=actor)

    def require_user(self, operation: str = 'DISPENSE') -> str:
        """Return the signed-in, currently permitted actor for a protected request."""
        if not isinstance(operation, str) or not operation.strip():
            raise ValueError('operation must be a nonempty string')
        if self._user_id is None:
            reason = 'NOT_SIGNED_IN'
        elif not self._authorization.check_operation(self._user_id, operation):
            reason = 'PERMISSION_DENIED'
        else:
            return self._user_id
        self._audit.record_event('OPERATION_AUTHORIZATION', cabinet_id=self._cabinet_id,
                                 outcome='DENIED', user_id=self._user_id,
                                 operation=operation, reason=reason)
        raise PermissionError('Sign in with permission for the requested operation')
