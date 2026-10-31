# 3K04
Repository for code for the SFWRENG 3K04 course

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

The dashboard opens at [http://localhost:3000](http://localhost:3000). ADCs
connect to the proxy at `tcp://localhost:5555`. Ctrl+C stops both, and each
line of output is labelled `[proxy]` or `[next]`.

To run only one of them:

```bash
npm run proxy   # the ZeroMQ proxy
npm run dev     # the Next.js server
```

Run the tests with `npm test`.
