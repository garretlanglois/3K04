# High-level architecture

This one-page diagram follows the supplied Part A and Part B project descriptions, requirements tracker, and the repository's Initial System Design.png. It shows cabinet software, existing hardware, local persistence, the central application, its data store, the users, and directional data exchanges.

The Python/Tkinter/SQLite cabinet stack and React/Django/SQLite monitoring stack come from the team's original sketch. The planned ZeroMQ communication is shown as one network link; routing/proxy and socket details are abstracted out. The browser connection is also shown conceptually without committing to a final HTTP/WebSocket contract.

The cabinet-side group is repeated for each ADC. Its existing hardware is shown as an external dependency of the cabinet software, rather than a new mechanical design. The central monitoring application coordinates schedules, configuration, authorization information and responses; the ADC performs the final local authorization and safety checks before accessing hardware.

Local storage retains inventory, cached access information and pending events so the ADC can operate safely during communication loss and synchronize after recovery. The diagram does not define the maximum offline credential age, synchronization acknowledgement protocol, or detailed message payloads; these remain interface and requirements decisions. Authentication and permissions also apply at the monitoring application.

SQLite is the team's proposed storage choice, not a claim that availability or concurrency targets are already satisfied. Patient systems and medication decision processes are outside the project scope. Telemetry includes maintenance and fault events. Dispensing evidence does not establish administration.
