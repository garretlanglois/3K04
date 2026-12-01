"""Versioned HMS snapshots shared by the network worker and local cabinet operations."""

import json


CONFIG_TYPES = ('AUTHORIZED_USERS', 'MEDICATIONS')
ROLE_OPERATIONS = {
    'NURSE': {'DISPENSE'}, 'CHARGE_NURSE': {'DISPENSE'},
    'PHARMACIST': {'DISPENSE', 'RESTOCK'}, 'PHARMACY_TECHNICIAN': {'RESTOCK'},
    'MAINTENANCE_TECHNICIAN': {'MAINTENANCE'}, 'HOSPITAL_MANAGER': set(), 'IT_ADMIN': set(),
}
_SCHEMA = '''CREATE TABLE IF NOT EXISTS hms_config (
    cabinet_id TEXT NOT NULL, config_type TEXT NOT NULL, version INTEGER NOT NULL, items TEXT NOT NULL,
    PRIMARY KEY (cabinet_id, config_type))'''


def create_config_table(db):
    db.execute(_SCHEMA)


def config_version(db, cabinet, kind):
    row = db.execute('SELECT version FROM hms_config WHERE cabinet_id=? AND config_type=?',
                     (cabinet, kind)).fetchone()
    return row[0] if row else 0


def config_items(db, cabinet, kind):
    row = db.execute('SELECT items FROM hms_config WHERE cabinet_id=? AND config_type=?',
                     (cabinet, kind)).fetchone()
    return json.loads(row[0]) if row else None


def _text(value):
    return isinstance(value, str) and value.strip() == value and bool(value)


def _integer(value, minimum):
    # HMS encodes these integers in JSON using JavaScript numbers.
    return type(value) is int and minimum <= value <= 2**53 - 1


def apply_config(db, cabinet, payload):
    """Commit a full snapshot and its operational settings before the link sends ACK."""
    if not isinstance(payload, dict):
        raise ValueError('Invalid configuration payload')
    kind, version, items = (payload.get(key) for key in ('config_type', 'version', 'items'))
    if kind not in CONFIG_TYPES or not _integer(version, 1) or not isinstance(items, list):
        raise ValueError('Invalid configuration type, version or items')
    users = kind == 'AUTHORIZED_USERS'
    key = 'user_id' if users else 'medication_id'
    ids, badges = set(), set()
    for item in items:
        if not isinstance(item, dict) or not _text(item.get(key)) or item[key] in ids:
            raise ValueError('Invalid or repeated configuration ID')
        ids.add(item[key])
        if users:
            badge = item.get('badge_id')
            if (set(item) != {'user_id', 'badge_id', 'role'} or not _text(item['role'])
                    or item['role'] not in ROLE_OPERATIONS
                    or badge is not None and (not _text(badge) or badge in badges)):
                raise ValueError('Invalid authorized user or repeated badge')
            badges.add(badge)
        elif (set(item) != {'medication_id', 'name', 'max_dispense', 'par_min'}
              or not _text(item['name']) or not _integer(item['par_min'], 0)
              or not _integer(item['max_dispense'], 1)):
            raise ValueError('Invalid medication settings')

    snapshot = json.dumps(sorted(items, key=lambda item: item[key]), sort_keys=True)
    with db:
        db.execute('BEGIN IMMEDIATE')
        prior = db.execute('SELECT version, items FROM hms_config WHERE cabinet_id=? AND config_type=?',
                           (cabinet, kind)).fetchone()
        if prior and version <= prior[0]:
            if version == prior[0] and snapshot == prior[1]:
                return
            raise ValueError('Stale or conflicting configuration version')
        if not users:
            db.executemany('''INSERT INTO inventory
                (cabinet_id, medication_id, medication_name, quantity, max_dispense, par_min)
                VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT(cabinet_id, medication_id) DO UPDATE SET
                medication_name=excluded.medication_name, max_dispense=excluded.max_dispense,
                par_min=excluded.par_min''', ((cabinet, m[key], m['name'], m['max_dispense'], m['par_min'])
                                             for m in items))
        db.execute('''INSERT INTO hms_config VALUES (?, ?, ?, ?)
            ON CONFLICT(cabinet_id, config_type) DO UPDATE SET version=excluded.version, items=excluded.items''',
                   (cabinet, kind, version, snapshot))


def permits(users, user_id, operation):
    return any(user['user_id'] == user_id and user['badge_id'] is not None
               and operation in ROLE_OPERATIONS[user['role']] for user in users)


def check_configured_access(db, cabinet, medication, actor, operation):
    """Recheck current HMS permissions and availability inside the stock transaction."""
    users = config_items(db, cabinet, 'AUTHORIZED_USERS')
    if users is not None and not permits(users, actor, operation):
        raise PermissionError('Operation is not authorized')
    meds = config_items(db, cabinet, 'MEDICATIONS')
    if meds is not None and not any(m['medication_id'] == medication for m in meds):
        raise ValueError('Medication is no longer configured for this ADC')
