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
| `drop ADC-ICU-01` | Dropped connection. The dashboard shows **Offline** about 30 seconds after the last message. |
| `restore ADC-ICU-01` | Recovery. A heartbeat brings the cabinet back **Online** on the dashboard. |
| `fault ADC-ICU-01` | Drawer fault. A critical `DRAWER_OPEN_TIMEOUT` appears under **Alarms**. A Nurse or Charge Nurse can acknowledge it. |
| `blackout` | Network outage. Every cabinet stops sending. About 30 seconds later, each ward whose cabinets all went silent together (ICU and Emergency) shows one critical `NETWORK_OUTAGE` under **Alarms** instead of separate `ADC_OFFLINE` alarms. |
| `restore all` | Network recovery. Every cabinet sends a heartbeat, comes back **Online**, and the outage alarms clear. |

Type `list` for cabinet IDs and their heartbeat status, `help` for commands, or press `Ctrl+C` to stop.

## Tests

Run the tests with `npm test`.

With the HMS and proxy running, two longer checks (from the `hms` folder):

- `npm run load-test` runs 10 simulated ADCs for an hour (HMS-NFR-002) and
  reports lost messages and the 95th-percentile ACK time (INT-NFR-003). Add
  `-- --minutes 5` for a shorter run.
- `npm run uptime` checks the HMS every 10 seconds and logs to `uptime.csv`,
  printing the uptime so far (HMS-NFR-001). List scheduled maintenance
  windows as `start,end` lines in `maintenance.csv` to leave them out.
