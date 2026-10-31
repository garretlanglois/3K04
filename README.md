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
you to sign in. There is no account screen yet, so create accounts from the
command line (you'll be asked for the password, which needs at least 12
characters):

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

Run the tests with `npm test`.
