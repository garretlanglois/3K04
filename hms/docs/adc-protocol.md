# ADC ↔ HMS message protocol

How ADCs and the HMS talk to each other. The HMS side is in `lib/adc/`
(`adcProtocol.ts` defines and checks every message). Protocol version: **2**
(version 1 is still accepted).

## Connecting

- Transport: ZeroMQ. Each ADC opens a **DEALER** socket to the proxy's
  ROUTER at `tcp://<hms-host>:5555`, with its **routing ID set to its
  cabinet ID** before connecting.
- Encryption (INT-NFR-002): the proxy is a **CurveZMQ server**. ADCs connect
  as CURVE clients: set the server key to `serverPublicKey` from
  `zmq/curve-keys.json` and use any client key pair. Unencrypted connections
  are refused. (The key pair in the repo is a demo key; generate a new one for
  real use.)
- Every message is one frame of UTF-8 JSON.

## Header (INT-FR-001)

Every message, in both directions, starts with:

| Field              | Type    | Notes                                                                                                                                                                                    |
| ------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message_id`       | string  | Unique per sender. Resends reuse it (INT-FR-003).                                                                                                                                        |
| `message_type`     | string  | One of the types below.                                                                                                                                                                  |
| `protocol_version` | integer | 2 (current) or 1 (previous).                                                                                                                                                             |
| `occurred_at`      | integer | Unix seconds when it happened. At most 60 s ahead of the receiver's clock.                                                                                                               |
| `cabinet_id`       | string  | The ADC's cabinet ID. Required in version 2; optional in version 1. HMS messages always carry the destination ADC's ID (INT-FR-004).                                                     |
| `credential`       | string  | The sender's key (INT-NFR-001). An ADC sends the key the HMS gave it when it was registered; the HMS sends its own key (`HMS_CREDENTIAL`). Not needed on messages inside a `SYNC_BATCH`. |
| `payload`          | object  | Depends on the type.                                                                                                                                                                     |

A message with a missing or malformed header is answered with `NACK` and
`MALFORMED`, and nothing else happens.

## ADC → HMS

| Type             | Payload                                                                                                                                                   | HMS reply                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `HEARTBEAT`      | none                                                                                                                                                      | none. Send every 10 s (T_HB); 30 s of silence marks the ADC Offline. |
| `STATUS`         | `{ mode, health?, maintenance? }`                                                                                                                         | none                                                                 |
| `EVENT`          | `{ records: [{ event_type, occurred_at?, user_id?, medication_id?, order_id?, quantity?, details? }] }`                                                   | `ACK`                                                                |
| `INVENTORY`      | `{ drawers: [{ drawer_id, medication_id, quantity }] }`                                                                                                   | `ACK`                                                                |
| `ALARM`          | `{ alarm_id, type, severity: INFO\|WARNING\|CRITICAL, medication_id?, order_id?, raised_at?, cleared_at? }`. Send again with `cleared_at` when it clears. | `ACK`                                                                |
| `SYNC_BATCH`     | `{ batch_id, messages: [ ...messages above ] }`: everything buffered while offline, stored all or nothing                                                 | `ACK` or `NACK`, with `batch_id`                                     |
| `CONFIG_REQUEST` | `{ config_type: AUTHORIZED_USERS\|MEDICATIONS, version }` (0 for none)                                                                                    | `CONFIG_UPDATE` if newer, else `ACK`                                 |
| `ACK`            | `{ reply_to }`: the HMS message being confirmed                                                                                                           | none                                                                 |

Messages must not contain patient information (HMS-NFR-009). An ADC keeps
each message until it gets an `ACK` and resends it after 10 s (T_ACK); the
HMS stores a resent message once and acknowledges it again (INT-FR-002,
INT-FR-003). A batch reply must name both the original message ID and its
`batch_id`. After a restart the ADC resends the saved envelope. A rejected
batch is retried as individual records with their original IDs.

## HMS → ADC

| Type             | Payload                                                                                                                                                       | ADC reply                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `ACK`            | `{ reply_to, batch_id? }`                                                                                                                                     | none                                                         |
| `NACK`           | `{ reply_to, error_code, error, batch_id? }`                                                                                                                  | none                                                         |
| `STATUS_REQUEST` | `{}`: sent every 10 s while the ADC is Offline, and when it reconnects                                                                                        | `STATUS`                                                     |
| `CONFIG_UPDATE`  | `{ config_type, version, items }`: the full user list (`user_id`, `badge_id`, `role`) or medication list (`medication_id`, `name`, `par_min`, `max_dispense`) | `ACK` with `reply_to`. Resent every 10 s until acknowledged. |

An ADC ignores (and answers `NACK` + `WRONG_CABINET` to) a message whose
`cabinet_id` isn't its own.

Each cabinet requests both configuration types when it connects. A version of
zero means it has no HMS snapshot for that type. The ADC commits a newer full
snapshot and its version together before sending `ACK`. Replaying the current
snapshot returns another `ACK`. Invalid snapshots, older versions, and changes
to an already-applied version receive `NACK`.

## Error codes

| Code            | Meaning                                                                                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MALFORMED`     | Not JSON, missing or bad header fields, unknown type, or an unsupported protocol version.                                                                                                                                                  |
| `WRONG_CABINET` | The message names a different cabinet than the one that sent it.                                                                                                                                                                           |
| `DATA_ERROR`    | Unregistered cabinet, wrong or missing credentials, a time more than 60 s ahead, an unknown medication/user/order ID, patient information, or a batch ID reused by a different message. Logged as `DATA_ERROR` and shown on the dashboard. |

## Versions (INT-NFR-004)

Each side accepts the current version and the one before it. Version 2 made
`cabinet_id` required in the header; version 1 may leave it out.
