"""Cabinet access checks using the synthetic authorization JSON fixture."""

import logging
import unittest
from unittest.mock import Mock

from adc.authorization import authorization


class AuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.logger = Mock(spec=logging.Logger)
        self.auth = authorization(self.logger)

    def test_authenticated_users_are_allowed(self):
        users = [
            ("TEST-NURSE-001", "nurse"),
            ("TEST-NURSE-002", "nurse"),
            ("TEST-PHARMACIST-001", "pharmacist"),
            ("TEST-TECHNICIAN-001", "technician"),
        ]
        for user_id, role in users:
            with self.subTest(user_id=user_id, role=role):
                self.assertIs(self.auth.check_cabinet_access(user_id, role), True)

    def test_unauthenticated_users_are_denied(self):
        users = [
            ("TEST-NURSE-003", "nurse"),
            ("TEST-PHARMACIST-002", "pharmacist"),
            ("TEST-TECHNICIAN-002", "technician"),
        ]
        for user_id, role in users:
            with self.subTest(user_id=user_id, role=role):
                self.assertIs(self.auth.check_cabinet_access(user_id, role), False)

    def test_unknown_and_empty_user_ids_are_denied(self):
        for role in ("nurse", "pharmacist", "technician"):
            for user_id in ("TEST-UNKNOWN-999", ""):
                with self.subTest(user_id=user_id, role=role):
                    self.assertIs(self.auth.check_cabinet_access(user_id, role), False)

    def test_authenticated_users_cannot_use_another_role(self):
        users = [
            ("TEST-NURSE-001", "nurse"),
            ("TEST-PHARMACIST-001", "pharmacist"),
            ("TEST-TECHNICIAN-001", "technician"),
        ]
        for user_id, actual_role in users:
            for role in ("nurse", "pharmacist", "technician"):
                if role != actual_role:
                    with self.subTest(user_id=user_id, role=role):
                        self.assertIs(self.auth.check_cabinet_access(user_id, role), False)

    def test_unknown_and_empty_roles_are_denied(self):
        for role in ("administrator", "", "Nurse"):
            with self.subTest(role=role):
                self.assertIs(
                    self.auth.check_cabinet_access("TEST-NURSE-001", role), False
                )

    def test_access_decisions_are_logged(self):
        cases = [
            ("TEST-NURSE-001", "nurse", "info", "authorized for cabinet access"),
            ("TEST-NURSE-003", "nurse", "info", "not authorized"),
            ("TEST-UNKNOWN-999", "nurse", "warning", "not in the database"),
            ("TEST-NURSE-001", "unknown", "warning", "unknown role"),
        ]
        for user_id, role, level, message in cases:
            with self.subTest(user_id=user_id, role=role):
                self.logger.reset_mock()
                self.auth.check_cabinet_access(user_id, role)
                log_method = getattr(self.logger, level)
                log_method.assert_called_once()
                self.assertIn(user_id, log_method.call_args.args[0])
                self.assertIn(message, log_method.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
