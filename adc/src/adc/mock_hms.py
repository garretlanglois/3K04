"""Local demo receiver: python -m adc.mock_hms. Not the production HMS."""

import json
import os
import sqlite3
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


def main():
    path = Path(os.environ.get('ADC_MOCK_HMS_DB', str(Path(__file__).resolve().parents[2] / 'data' / 'mock_hms.sqlite3')))
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path)
    db.execute('CREATE TABLE IF NOT EXISTS inbox (event_id TEXT PRIMARY KEY, payload TEXT NOT NULL)')
    token = os.environ.get('ADC_HMS_TOKEN', 'demo-token')

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != '/events':
                self.send_error(404)
                return
            if self.headers.get('Authorization') != 'Bearer ' + token:
                self.send_error(401)
                return
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 65536:
                    raise ValueError('Invalid size')
                payload = json.loads(self.rfile.read(length))
                event_id = payload['event_id']
                if not isinstance(event_id, str) or not event_id:
                    raise ValueError('Missing event ID')
                encoded = json.dumps(payload, sort_keys=True)
                with db:
                    old = db.execute('SELECT payload FROM inbox WHERE event_id = ?', (event_id,)).fetchone()
                    if old and old[0] != encoded:
                        self.send_error(409, 'Event ID reused with changed data')
                        return
                    db.execute('INSERT OR IGNORE INTO inbox VALUES (?, ?)', (event_id, encoded))
                body = json.dumps({'status': 'ACK', 'event_id': event_id}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                print(f'Received {payload.get("event_type")} {event_id}', flush=True)
            except (ValueError, KeyError, TypeError):
                self.send_error(400)
            except sqlite3.Error:
                self.send_error(503, 'Event was not committed')

    port = int(os.environ.get('ADC_MOCK_HMS_PORT', '8765'))
    server = HTTPServer(('127.0.0.1', port), Receiver)
    server.timeout = 1
    print(f'Mock HMS listening at http://127.0.0.1:{server.server_port}/events', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        db.close()


if __name__ == '__main__':
    main()
