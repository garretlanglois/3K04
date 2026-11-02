from adc.hardware import Drawer


def test_drawer_open_timeout_uses_elapsed_open_time(monkeypatch):
    now = [100.0]
    monkeypatch.setattr("adc.hardware.time.monotonic", lambda: now[0])
    drawer = Drawer()

    assert drawer.open_duration_seconds == 0.0
    assert not drawer.is_open_too_long

    drawer.open()
    now[0] = 159.9
    assert drawer.open_duration_seconds == 59.9
    assert not drawer.is_open_too_long

    now[0] = 160.0
    assert drawer.open_duration_seconds == 60.0
    assert drawer.is_open_too_long


def test_closing_drawer_resets_open_timeout(monkeypatch):
    now = [100.0]
    monkeypatch.setattr("adc.hardware.time.monotonic", lambda: now[0])
    drawer = Drawer()
    drawer.open()
    now[0] = 160.0

    assert drawer.is_open_too_long

    drawer.close()
    assert drawer.open_duration_seconds == 0.0
    assert not drawer.is_open_too_long

    now[0] = 200.0
    drawer.open()
    assert drawer.open_duration_seconds == 0.0
    assert not drawer.is_open_too_long
