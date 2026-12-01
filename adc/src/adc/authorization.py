"""Cached cabinet permissions and audited operator sign-in."""

import json
import logging
from copy import copy
from pathlib import Path

from .hms_config import ROLE_OPERATIONS, permits


class authorization:
    def __init__(self, logger):
        self.logger = logger
        self.store = None
        fixture = json.loads(Path(__file__).with_name('authorization_users.json').read_text(encoding='utf-8'))
        self.defaults = [
            {'user_id': user['user_id'], 'badge_id': user['user_id'],
             'role': 'MAINTENANCE_TECHNICIAN' if role == 'technician' else role.upper()}
            for role, users in fixture['users_by_role'].items() for user in users if user['authenticated'] is True
        ]

    def for_cabinet(self, store, cabinet_id):
        local = copy(self)
        local.store, local.cabinet_id = store, cabinet_id
        return local

    def _users(self):
        items = self.store.config_items(self.cabinet_id, 'AUTHORIZED_USERS') if self.store else None
        return self.defaults if items is None else items

    def badge_user(self, badge):
        """Resolve a unique operational account using this cabinet's current cache."""
        if not isinstance(badge, str) or not badge:
            return None
        matches = [user for user in self._users() if user['badge_id'] == badge]
        if len(matches) != 1 or not ROLE_OPERATIONS.get(matches[0]['role']):
            return None
        return matches[0]

    def resolve_badge(self, badge, operation=None):
        user = self.badge_user(badge)
        if user and (operation is None or operation in ROLE_OPERATIONS[user['role']]):
            return user['user_id']
        return None

    def check_cabinet_access(self, user_id: str, role: str) -> bool:
        if not isinstance(role, str):
            return False
        role = 'MAINTENANCE_TECHNICIAN' if role == 'technician' else role.upper()
        return bool(ROLE_OPERATIONS.get(role)) and any(
            user['user_id'] == user_id and user['role'] == role and user['badge_id'] is not None
            for user in self._users())

    def check_operation(self, user_id: str, operation: str) -> bool:
        allowed = permits(self._users(), user_id, operation)
        self.logger.log(logging.INFO if allowed else logging.WARNING,
                        '%s | staff=%s | operation=%s',
                        'AUTHORIZED' if allowed else 'DENIED', user_id, operation)
        return allowed


class OperatorSession:
    """Track the signed-in operator and audit sign-in, denial and sign-out.

    login() resolves the scanned badge to an operational staff account.
    Identity is established only after its audit event commits.
    require_user() rechecks the current cached permission before returning the ID
    for a controller request; the controller still owns mode/hardware/stock rules.

    Persistence errors propagate to the calling workflow. logout() clears identity
    even if its audit fails. Callers must finish/cancel active cabinet transactions
    before changing users. The session is kept in memory.
    """

    def __init__(self, authorization_service, audit_store, *, cabinet_id: str):
        self._authorization = authorization_service
        self._user_id: str | None = None
        self._badge_id = None
        self.select_cabinet(audit_store, cabinet_id=cabinet_id)

    def select_cabinet(self, audit_store, *, cabinet_id: str) -> None:
        """Changing cabinets revokes identity before routing subsequent audit events."""
        if not isinstance(cabinet_id, str) or not cabinet_id.strip():
            raise ValueError('cabinet_id must be a nonempty string')
        if hasattr(self, '_cabinet_id') and cabinet_id != self._cabinet_id:
            self.logout()
        # The dispensing service owns this cabinet's applied authorization snapshot.
        self._authorization = getattr(audit_store, 'authorization', self._authorization)
        self._audit = audit_store
        self._cabinet_id = cabinet_id

    @property
    def user_id(self) -> str | None:
        return self._user_id

    @property
    def role(self) -> str | None:
        user = self._authorization.badge_user(self._badge_id)
        return user['role'] if user and user['user_id'] == self._user_id else None

    @property
    def permissions(self) -> frozenset[str]:
        """Re-read the cache so role changes and revoked badges affect the GUI."""
        return frozenset(ROLE_OPERATIONS.get(self.role, ()))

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
        user_id = self._authorization.resolve_badge(badge_id)
        if user_id is None:
            self._audit.record_event('AUTHENTICATION', cabinet_id=self._cabinet_id,
                                     outcome='DENIED', user_id=None, attempted_id=badge_id,
                                     operation='SIGN_IN', reason='BADGE_NOT_PERMITTED')
            raise PermissionError('Badge is not permitted to operate this cabinet')
        self._audit.record_event('AUTHENTICATION', cabinet_id=self._cabinet_id,
                                 outcome='SUCCESS', user_id=user_id, operation='SIGN_IN')
        self._user_id = user_id
        self._badge_id = badge_id
        return user_id

    def logout(self) -> None:
        """Revoke the current identity and record its actor; repeated logout is a no-op."""
        actor = self._user_id
        self._user_id = None
        self._badge_id = None
        if actor is not None:
            self._audit.record_event('SIGN_OUT', cabinet_id=self._cabinet_id,
                                     outcome='SUCCESS', user_id=actor)

    def require_user(self, operation: str = 'DISPENSE') -> str:
        """Return the signed-in, currently permitted actor for a protected request."""
        if not isinstance(operation, str) or not operation.strip():
            raise ValueError('operation must be a nonempty string')
        if self._user_id is None:
            reason = 'NOT_SIGNED_IN'
        elif self._authorization.resolve_badge(self._badge_id, operation) != self._user_id:
            reason = 'PERMISSION_DENIED'
        else:
            return self._user_id
        self._audit.record_event('OPERATION_AUTHORIZATION', cabinet_id=self._cabinet_id,
                                 outcome='DENIED', user_id=self._user_id,
                                 operation=operation, reason=reason)
        raise PermissionError('Sign in with permission for the requested operation')
