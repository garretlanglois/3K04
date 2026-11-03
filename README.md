# 3K04
Repository for code for the SFWRENG 3K04 course

## Project components

- [ADC](adc/README.md): Part A cabinet-control software (Python skeleton).
- [HMS](hms/README.md): Part B hospital monitoring application.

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

For a demo, the HMS runs on a separate database, `demo.db`, filled with ten
pre-made ADCs and 35 days of history: dispenses, restocks, alarms,
inventory, dose orders and configuration versions. The ADCs are in
different states: Online, Offline, Maintenance, Fault, a data error, and one
that was retired and replaced.

Start everything with one command, from the `hms` folder, before the demo
begins:

```bash
npm run demo
```

This works the same on Windows, macOS and Linux. It:

1. Rebuilds `demo.db`. All times are relative to when it's built, so the
   history always covers the last 35 days.
2. Starts the ZeroMQ proxy and the Next.js server on `demo.db`.
3. Sends heartbeats for the ADCs that should be Online. The dashboard only
   shows an ADC as Online if it sent a message in the last 30 seconds.

Open [http://localhost:3000](http://localhost:3000) and sign in with a demo
account listed on the login page. Unacknowledged critical alarms beep (after
your first click or key press, as browsers require); sign in as a nurse or
charge nurse and press **Acknowledge** on each to silence them. Each line of output is labelled `[proxy]`,
`[next]` or `[adcs]`, and Ctrl+C stops everything.

To keep the current `demo.db` instead of rebuilding it:

```bash
npm run demo -- --keep
```

### Dropped connections and faults

While the demo runs, type these into the same terminal and press Enter:

| Command | Effect |
|---|---|
| `drop ADC-ICU-01` | Stops that ADC's heartbeats. The dashboard shows it Offline after about 30 seconds. |
| `restore ADC-ICU-01` | Starts them again. It shows Online at the next dashboard refresh. |
| `fault ADC-ICU-01` | Sends a critical drawer-open alarm from that ADC. It appears on the dashboard within 5 seconds. |
| `list` | Shows which ADCs are sending. |

These work for any Online ADC: ADC-ICU-01, ADC-ICU-02, ADC-ED-01,
ADC-ED-02, ADC-4B-01, ADC-SURG-01 or ADC-ONC-02. `demo.db` is not committed
to git.

## Tests

Run the tests with `npm test`.

With the HMS and proxy running, two longer checks (from the `hms` folder):

- `npm run load-test` runs 10 simulated ADCs for an hour (HMS-NFR-002) and
  reports lost messages and the 95th-percentile ACK time (INT-NFR-003). Add
  `-- --minutes 5` for a shorter run.
- `npm run uptime` checks the HMS every 10 seconds and logs to `uptime.csv`,
  printing the uptime so far (HMS-NFR-001). List scheduled maintenance
  windows as `start,end` lines in `maintenance.csv` to leave them out.
