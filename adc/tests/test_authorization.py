"""Cached access checks and audited demo sign-in using synthetic staff IDs."""

import logging
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from adc.authorization import DemoSignIn, authorization
from adc.storage import InventoryStore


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


class DemoSignInTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'sign-in.sqlite3'
        self.store = InventoryStore(self.path)
        self.addCleanup(self.store.close)
        self.auth = authorization(Mock(spec=logging.Logger))
        self.sign_in = DemoSignIn(self.auth, self.store, cabinet_id='CAB1')

    def test_permitted_cached_badge_establishes_identity_after_durable_audit(self):
        original_record = self.store.record_event

        def observe_identity(*args, **kwargs):
            self.assertIsNone(self.sign_in.user_id)
            return original_record(*args, **kwargs)

        with patch.object(self.store, 'record_event', side_effect=observe_identity):
            result = self.sign_in.login(' TEST-NURSE-001 ')
        self.assertEqual(result, 'TEST-NURSE-001')
        self.assertEqual(self.sign_in.user_id, result)
        observer = InventoryStore(self.path)
        self.addCleanup(observer.close)
        event, = observer.pending_events()
        self.assertEqual((event['event_type'], event['outcome']), ('AUTHENTICATION', 'SUCCESS'))
        self.assertEqual((event['cabinet_id'], event['user_id']), ('CAB1', result))
        self.assertEqual(event['operation'], 'DISPENSE')
        self.assertEqual(observer.pending_transactions(), ())
        self.assertEqual(observer.open_requests('CAB1'), ())

    def test_unknown_disabled_and_non_dispensing_badges_are_denied_and_audited(self):
        for badge in ('UNKNOWN', 'TEST-NURSE-003', 'TEST-TECHNICIAN-001', ''):
            with self.subTest(badge=badge), self.assertRaises(PermissionError):
                self.sign_in.login(badge)
            self.assertIsNone(self.sign_in.user_id)
        events = self.store.pending_events()
        self.assertEqual(len(events), 4)
        for event, badge in zip(events, ('UNKNOWN', 'TEST-NURSE-003', 'TEST-TECHNICIAN-001', '')):
            self.assertEqual((event['event_type'], event['outcome']), ('AUTHENTICATION', 'DENIED'))
            self.assertIsNone(event['user_id'])
            self.assertEqual(event['attempted_id'], badge)
            self.assertEqual(event['reason'], 'BADGE_NOT_PERMITTED')
        self.assertEqual(self.store.open_requests('CAB1'), ())

    def test_pharmacist_can_sign_in_and_cached_role_controls_operations(self):
        self.sign_in.login('TEST-PHARMACIST-001')
        self.assertEqual(self.sign_in.require_user('DISPENSE'), 'TEST-PHARMACIST-001')
        self.assertEqual(self.sign_in.require_user('RESTOCK'), 'TEST-PHARMACIST-001')
        with self.assertRaises(PermissionError):
            self.sign_in.require_user('MAINTENANCE')
        self.assertEqual(self.sign_in.user_id, 'TEST-PHARMACIST-001')

    def test_sign_out_clears_identity_and_saves_actor(self):
        self.sign_in.login('TEST-NURSE-001')
        self.sign_in.logout()
        self.assertIsNone(self.sign_in.user_id)
        event = self.store.pending_events()[-1]
        self.assertEqual((event['event_type'], event['outcome']), ('SIGN_OUT', 'SUCCESS'))
        self.assertEqual(event['user_id'], 'TEST-NURSE-001')
        self.sign_in.logout()
        self.assertEqual(len(self.store.pending_events()), 2)

    def test_signed_out_operation_is_denied_and_recorded(self):
        with self.assertRaises(PermissionError):
            self.sign_in.require_user('DISPENSE')
        event, = self.store.pending_events()
        self.assertEqual((event['event_type'], event['outcome']), ('OPERATION_AUTHORIZATION', 'DENIED'))
        self.assertIsNone(event['user_id'])
        self.assertEqual(event['reason'], 'NOT_SIGNED_IN')
        self.assertEqual(self.store.open_requests('CAB1'), ())

    def test_nurse_cannot_gain_restock_permission_through_sign_in(self):
        self.sign_in.login('TEST-NURSE-001')
        with self.assertRaises(PermissionError):
            self.sign_in.require_user('RESTOCK')
        event = self.store.pending_events()[-1]
        self.assertEqual((event['user_id'], event['operation']), ('TEST-NURSE-001', 'RESTOCK'))
        self.assertEqual(event['reason'], 'PERMISSION_DENIED')
        self.assertEqual(self.sign_in.require_user('DISPENSE'), 'TEST-NURSE-001')

    def test_permission_is_rechecked_against_the_current_cached_data(self):
        self.sign_in.login('TEST-NURSE-001')
        self.auth.authorization_data['users_by_role']['nurse'][0]['authenticated'] = False
        with self.assertRaises(PermissionError):
            self.sign_in.require_user('DISPENSE')
        self.assertEqual(self.store.pending_events()[-1]['outcome'], 'DENIED')

    def test_identity_cannot_be_replaced_without_explicit_sign_out(self):
        self.sign_in.login('TEST-NURSE-001')
        for badge in ('TEST-NURSE-002', 'UNKNOWN'):
            with self.subTest(badge=badge), self.assertRaises(RuntimeError):
                self.sign_in.login(badge)
        self.assertEqual(self.sign_in.user_id, 'TEST-NURSE-001')
        self.assertEqual(len(self.store.pending_events()), 1)

    def test_failed_success_audit_does_not_establish_identity(self):
        with patch.object(self.store, 'record_event', side_effect=sqlite3.OperationalError('Audit unavailable')):
            with self.assertRaises(sqlite3.OperationalError):
                self.sign_in.login('TEST-NURSE-001')
        self.assertIsNone(self.sign_in.user_id)
        self.assertEqual(self.store.pending_events(), ())

    def test_failed_denial_audit_propagates_without_establishing_identity(self):
        with patch.object(self.store, 'record_event', side_effect=sqlite3.OperationalError('Audit unavailable')):
            with self.assertRaises(sqlite3.OperationalError):
                self.sign_in.login('UNKNOWN')
        self.assertIsNone(self.sign_in.user_id)

    def test_sign_out_still_revokes_identity_if_audit_saving_fails(self):
        self.sign_in.login('TEST-NURSE-001')
        with patch.object(self.store, 'record_event', side_effect=sqlite3.OperationalError('Audit unavailable')):
            with self.assertRaises(sqlite3.OperationalError):
                self.sign_in.logout()
        self.assertIsNone(self.sign_in.user_id)
        self.assertEqual(len(self.store.pending_events()), 1)
        with self.assertRaises(PermissionError):
            self.sign_in.require_user('DISPENSE')

    def test_restart_preserves_audit_but_requires_a_fresh_sign_in(self):
        self.sign_in.login('TEST-NURSE-001')
        original = self.store.pending_events()
        self.store.close()
        reopened = InventoryStore(self.path)
        self.addCleanup(reopened.close)
        restarted = DemoSignIn(self.auth, reopened, cabinet_id='CAB1')
        self.assertIsNone(restarted.user_id)
        self.assertEqual(reopened.pending_events(), original)

    def test_invalid_api_arguments_are_rejected_before_recording(self):
        for badge in (None, 1, True):
            with self.subTest(badge=badge), self.assertRaises(ValueError):
                self.sign_in.login(badge)
        for cabinet_id in ('', '   ', None):
            with self.subTest(cabinet_id=cabinet_id), self.assertRaises(ValueError):
                DemoSignIn(self.auth, self.store, cabinet_id=cabinet_id)
        for operation in ('', '   ', None, 1):
            with self.subTest(operation=operation), self.assertRaises(ValueError):
                self.sign_in.require_user(operation)
        self.assertEqual(self.store.pending_events(), ())


if __name__ == "__main__":
    unittest.main()
