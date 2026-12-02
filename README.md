# 3K04
Repository for code for the SFWRENG 3K04 course

## Project components

- [ADC demo cheat sheet](adc/README.md) follows a dispense from startup through confirmation and fault handling.
- [HMS](hms/README.md): Part B hospital monitoring application.

## Running the HMS and ADC together

On macOS or Linux, run these commands from the repository root with Python
3.11 or later and Tkinter. The first three commands install the dependencies once.

```bash
npm --prefix hms ci
python3 -m venv adc/.venv
adc/.venv/bin/python -m pip install -e './adc[hms]'
./start.sh
```

This starts the HMS at [http://localhost:3000](http://localhost:3000), its ZeroMQ
proxy, and the ADC operator window. Output is labelled `[proxy]`, `[next]`, and
`[adc]`. Press Ctrl+C to stop everything; closing the ADC window or exiting any
one process also stops the others. To select a different Python installation,
run `ADC_PYTHON=/path/to/python ./start.sh`.

The launcher loads the simulator’s medication and staff IDs into the HMS.
To see the cabinets online, sign in as an IT Admin and register
`CAB1`, `CAB2`, and `CAB3` using the ID suggestions on the **Cabinets** page. Copy each cabinet's issued
key into its matching variable and restart the launcher in that shell:

```bash
export ADC_CAB1_CREDENTIAL='<key issued for CAB1>'
export ADC_CAB2_CREDENTIAL='<key issued for CAB2>'
export ADC_CAB3_CREDENTIAL='<key issued for CAB3>'
./start.sh
```

Each configured cabinet sends a heartbeat and its current mode over its encrypted
connection at startup and every 10 seconds. It also reports mode changes and
answers an HMS `STATUS_REQUEST` with a fresh `STATUS` for that cabinet. Modes are
`NORMAL`, `SELF_TEST`, `FAULT`, and `MAINTENANCE`.

The HMS receives cabinet activity in **Reports & History**, stock
counts in inventory, and fault raises and clearances in **Alarms**. Messages
carry the original observation time in Unix seconds. The simulator uses one
drawer (`DRAWER-1`) per cabinet and reports quantities separately by medication.
ADC warnings become HMS warnings. Errors and critical faults become HMS critical
alarms. Recovery clears the original alarm using its original ID.

The launcher supplies the demo proxy's public key. For a different proxy, set
`ADC_ZMQ_ENDPOINT` and `ADC_ZMQ_SERVER_KEY`. If the HMS uses a custom
`HMS_CREDENTIAL`, supply the same value to the ADC so it can verify replies.

The simulator and HMS read cabinet IDs and medication definitions from the
[same catalog](adc/src/adc/simulator_catalog.json). The
[staff list](adc/src/adc/authorization_users.json) supplies the badge ID, role,
and initial active status for each simulator user. On later starts the HMS adds
missing references and keeps existing account settings and medication limits.
For example, both systems recognize medication `DEMO-ACET` and staff member
`TEST-NURSE-001`. The HMS rejects unknown references with `DATA_ERROR`, and the ADC retains
the records for retry. Cabinets without a key run locally.

Each cabinet saves outgoing records and its active delivery in SQLite before
sending. After an outage or restart it resends the same message and batch IDs.
The HMS stores each record once. If a batch is rejected, the cabinet retries
its members individually so unrelated records can still arrive.

On connection, each cabinet requests the latest authorized-user and medication
lists using its saved versions. It acknowledges a new version after the full
list commits. Badge permissions, medication choices, and dispense limits then
apply locally, including while offline. Updates preserve on-hand quantities.

If you start the two applications in separate terminals, set
`HMS_SIMULATOR_CATALOG_DIR` to the absolute path of `adc/src/adc` before
starting the HMS to enable the same import.

## Resetting the HMS and ADC

Stop all running HMS, proxy, ADC, and demo processes with Ctrl+C before resetting.
**This deletes accounts, cabinet registrations, history, alarms, inventory changes,
and pending transactions.** Code and installed dependencies remain.

From the repository root, run these commands in Bash or Zsh:

```bash
rm -f hms/{hms,demo}.db{,-wal,-shm,-journal}
rm -f adc/data/{faults,inventory,mock_hms}.sqlite3{,-wal,-shm,-journal}
unset ADC_CAB1_CREDENTIAL ADC_CAB2_CREDENTIAL ADC_CAB3_CREDENTIAL
./start.sh
```

These commands reset the default database locations, including the separate demo
and mock HMS databases if present. If you configured `DB_FILE` or
`ADC_MOCK_HMS_DB`, remove that database and its `-wal`, `-shm`, and `-journal`
sidecar files too while the software is stopped.

Startup recreates the integration databases and default ADC inventory. Development
demo accounts are recreated unless `HMS_DEMO_ACCOUNTS=false` is set.
Open [http://localhost:3000](http://localhost:3000), sign in as an IT Admin, and
register `CAB1`, `CAB2`, and `CAB3` again on the **Cabinets** page.
Stop the launcher with Ctrl+C, then set the newly issued keys and restart in the
same terminal:

```bash
export ADC_CAB1_CREDENTIAL='<new key issued for CAB1>'
export ADC_CAB2_CREDENTIAL='<new key issued for CAB2>'
export ADC_CAB3_CREDENTIAL='<new key issued for CAB3>'
./start.sh
```

The old cabinet keys no longer work. Update any saved shell configuration that
exports those keys so later sessions use the new values.

## Running the HMS

The Hospital Management System (HMS) is in the `hms` folder. Install its
dependencies once:

```bash
cd hms
npm install
```

Then start the ZeroMQ proxy and the Next.js server together:

```bash
npm run dev:all
```

The dashboard opens at [http://localhost:3000](http://localhost:3000) and asks
you to sign in. IT Admins create accounts, change roles and passwords, and
disable accounts on the Administration page. To create the first account,
use the command line (you'll be asked for the password, which needs at least
12 characters):

```bash
npm run create-user -- --username jsmith --role IT_ADMIN
```

In development, the HMS also creates a demo account for each user type (IT
Admin, Pharmacist, Nurse, Charge Nurse, Hospital Manager) and lists their
usernames and passwords on the login page. They are off in production builds.
Set `HMS_DEMO_ACCOUNTS=false` to turn them off, or `true` to force them on.

Sessions lock after 5 minutes without keyboard or mouse input. ADCs
connect to the proxy at `tcp://localhost:5555`, encrypted with CurveZMQ, and
sign each message with the key the HMS gives them when they are registered.
The message format is in [hms/docs/adc-protocol.md](hms/docs/adc-protocol.md). Ctrl+C stops both, and each
line of output is labelled `[proxy]` or `[next]`.

To run only one of them:

```bash
npm run proxy   # the ZeroMQ proxy
npm run dev     # the Next.js server
```

## Running the demo

After installing the HMS dependencies, run this from the repository root.

```sh
cd hms
npm run demo -- --keep
```

The first run creates `demo.db` with ten cabinets and 35 days of history. Later runs keep your data. Use `npm run demo` for a fresh data set.

Open the [dashboard](http://localhost:3000) and sign in with a demo account from the login page. **Type one command at a time in the same terminal that is running the demo.**

| Terminal command | What to look for |
| --- | --- |
| `dispense ADC-ICU-01` | Normal dispense. As a Pharmacist, search today’s **Reports & History → History** for `DISPENSE_COMPLETED` from this cabinet. |
| `drop ADC-ICU-01` | Dropped connection. The dashboard shows **Offline** about 30 seconds after the last message, with a critical `ADC_OFFLINE` under **Alarms**. |
| `restore ADC-ICU-01` | Recovery. A heartbeat brings the cabinet back **Online** on the dashboard. |
| `fault ADC-ICU-01` | Drawer fault. A critical `DRAWER_OPEN_TIMEOUT` appears under **Alarms**. A Nurse or Charge Nurse can acknowledge it. |
| `doorajar ADC-ICU-01` | Door left open. A `DOOR_AJAR` warning appears under **Alarms**. |
| `tamper ADC-ICU-01` | Tampering. A critical `TAMPER` alarm appears under **Alarms**. |
| `badlogins ADC-ICU-01` | Failed badge scans. Three `AUTH_FAILED` events reach **History**, and a `REPEATED_FAILED_LOGIN` warning appears under **Alarms**. |
| `lowstock ADC-ICU-01` | Low stock. The cabinet reports one medication at half its PAR_MIN, so the HMS raises `LOW_STOCK`, and the cabinet appears on the Pharmacy Technician's restock list. |
| `restock ADC-ICU-01` | Restock. The cabinet's low drawers are refilled and their `LOW_STOCK` alarms clear. |
| `misseddose ADC-ICU-01` | Missed dose. Adds a dose order for this cabinet that was due over 30 minutes ago and never dispensed. Within a second the HMS marks it missed and raises `MISSED_DOSE`. |
| `clear ADC-ICU-01` | Alarm cleared. Every alarm sent from this cabinet by `fault`, `doorajar`, `tamper` or `badlogins` since the demo started is reported cleared. It leaves **Alarms** once it is also acknowledged. |
| `blackout` | Network outage. Every cabinet stops sending. About 30 seconds later, each ward whose cabinets all went silent together (ICU and Emergency) shows one critical `NETWORK_OUTAGE` under **Alarms** instead of separate `ADC_OFFLINE` alarms. |
| `restore all` | Network recovery. Every cabinet sends a heartbeat, comes back **Online**, and the outage alarms clear. |

Type `list` for cabinet IDs and their heartbeat status, `help` for commands, or press `Ctrl+C` to stop.

## Tests

Run the tests with `npm test` from the `hms` folder.

To run a single test file, start from the repository root:

```bash
cd hms
npm test -- --runInBand <test file here>
```

Replace `<test file here>` with the test file's path relative to `hms`, including
the `tests/` prefix, and omit the angle brackets.

With the HMS and proxy running, two longer checks (from the `hms` folder):

- `npm run load-test` runs 10 simulated ADCs for an hour (HMS-NFR-002) and
  reports lost messages and the 95th-percentile ACK time (INT-NFR-003). Add
  `-- --minutes 5` for a shorter run.
- `npm run uptime` checks the HMS every 10 seconds and logs to `uptime.csv`,
  printing the uptime so far (HMS-NFR-001). List scheduled maintenance
  windows as `start,end` lines in `maintenance.csv` to leave them out.

### Python ADC tests

Run these commands from the repository root using the Python environment installed
in **Running the HMS and ADC together**. If you are in `hms`, run `cd ..` first.

To run all Python tests:

```bash
adc/.venv/bin/python -m unittest discover -s adc/tests -v
```

To run the D3 Python tests:

```bash
adc/.venv/bin/python -m unittest discover -s adc/tests -p 'test_d3_plan.py' -v
```

To run a single Python test file:

```bash
adc/.venv/bin/python -m unittest discover -s adc/tests -p '<test file here>' -v
```

Replace `<test file here>` with the filename, such as `test_adc.py`, without the
`adc/tests/` prefix or angle brackets. Keep the quotes.

To narrow that file to a particular test, append `-k '<test name here>'`, replacing
the placeholder with the test method's name or a unique part of it.
