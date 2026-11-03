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
connect to the proxy at `tcp://localhost:5555`. Ctrl+C stops both, and each
line of output is labelled `[proxy]` or `[next]`.

To run only one of them:

```bash
npm run proxy   # the ZeroMQ proxy
npm run dev     # the Next.js server
```

## Running the demo

For a demo, the HMS can run on a separate database, `demo.db`, filled with
ten pre-made ADCs and 35 days of history: dispenses, restocks, alarms,
inventory, dose orders and configuration versions. The ADCs are in
different states: Online, Offline, Maintenance, Fault, a data error, and one
that was retired and replaced.

All times are relative to when the file is built, so build it shortly before
the demo (from the `hms` folder). `--force` replaces an existing `demo.db`:

```bash
npm run seed-demo -- --force
```

Start the proxy and the server on it:

```bash
DB_FILE=demo.db npm run dev:all
```

The dashboard only shows an ADC as Online if it sent a message in the last
30 seconds. In a second terminal, send heartbeats for the ADCs that should be
Online:

```bash
npm run demo-heartbeats
```

Stop it with Ctrl+C to watch those ADCs go Offline. Sign in with the demo
accounts listed on the login page. `demo.db` is not committed to git; build
it again whenever you need fresh dates.

## Tests

Run the tests with `npm test`.
