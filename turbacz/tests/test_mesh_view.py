"""The RCM mesh view: report fields, where each device sits and when RCM hears of it."""

import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from turbacz.mqtt_validation import validate_payload

from .test_security import application as application

ROOT, RELAY, SWITCH, GATEWAY, OTHER_GATEWAY, REMOTE = 100, 200, 300, 400, 500, 600


def report(device_id, parent, **changes):
    return {
        "deviceId": device_id, "parentId": parent, "type": "relay8", "firmware": 7, "rssi": -60,
        "uptime": 4000, "clicks": 2, "freeHeap": 90000, "radioChannel": 6, "meshLayer": 2,
        "disconnects": 1, "lowHeap": 0, **changes,
    }


def root_report(**changes):
    return report(ROOT, ROOT, isRoot=1, meshLayer=1, peerCount=4, rssi=-48, **changes)


@pytest.fixture
def state():
    connection = MagicMock()
    cursor = connection.cursor.return_value.__enter__.return_value
    cursor.execute.return_value = cursor
    cursor.fetchall.return_value = []
    cursor.fetchone.return_value = [1]
    with patch("psycopg.connect", return_value=connection):
        from turbacz.state_manager import StateManager
    return StateManager()


def seen(state, device_id, data, at):
    """A report as the broker records it."""
    with patch("turbacz.state_manager.time", return_value=at):
        state.set_device_role(device_id, data)
        state.mark_switch_online(device_id, at)
        return state.update_mesh(device_id, data)


def snapshot(state, at):
    with patch("turbacz.state_manager.time", return_value=at):
        return state.mesh_snapshot()


@pytest.mark.parametrize("fields", [
    {}, {"meshLayer": 0}, {"meshLayer": 25}, {"peerCount": -1}, {"peerCount": 65535},
    {"disconnects": 0, "lowHeap": 2**32 - 1},
])
def test_mesh_fields_within_bounds_are_accepted(fields):
    validate_payload("/switch/state/root", json.dumps(report(RELAY, ROOT, **fields)))


@pytest.mark.parametrize("fields", [
    {"meshLayer": 26}, {"meshLayer": -1}, {"meshLayer": 1.5}, {"meshLayer": "2"}, {"meshLayer": True},
    {"peerCount": -2}, {"peerCount": 65536}, {"disconnects": -1}, {"disconnects": 2**32},
    {"lowHeap": False}, {"lowHeap": None},
])
def test_mesh_fields_out_of_bounds_reject_the_report(fields):
    with pytest.raises((ValueError, TypeError)):
        validate_payload("/switch/state/root", json.dumps(report(RELAY, ROOT, **fields)))


def test_reports_record_the_place_and_health_of_each_node(state):
    assert seen(state, ROOT, root_report(), 1000)
    assert seen(state, RELAY, report(RELAY, ROOT), 1000)
    nodes = snapshot(state, 1005)["nodes"]
    assert nodes[ROOT] == {
        "parent": ROOT, "root": True, "layer": 1, "channel": 6, "rssi": -48, "heap": 90000, "uptime": 4000,
        "clicks": 2, "firmware": 7, "disconnects": 1, "low_heap": 0, "peers": 4, "seen": 1000,
        "previous_parent": None, "inferred": False, "parent_changes": 0, "moved": None, "online": True,
    }
    assert nodes[RELAY]["parent"] == ROOT and not nodes[RELAY]["root"]
    assert nodes[RELAY]["peers"] is None
    # Fields older firmware leaves out stay unknown.
    seen(state, SWITCH, {key: value for key, value in report(SWITCH, RELAY, type="switch").items()
                         if key not in {"meshLayer", "disconnects", "lowHeap", "radioChannel"}}, 1000)
    node = snapshot(state, 1005)["nodes"][SWITCH]
    assert (node["layer"], node["disconnects"], node["low_heap"], node["channel"]) == (None, None, None, None)


def test_only_a_new_node_parent_or_root_is_a_topology_change(state):
    assert seen(state, RELAY, report(RELAY, ROOT), 1000)
    assert not seen(state, RELAY, report(RELAY, ROOT, rssi=-80, uptime=4015), 1015)
    assert seen(state, RELAY, report(RELAY, SWITCH), 1030)
    # Taking over as root changes its parent and its role.
    assert seen(state, RELAY, report(RELAY, RELAY, isRoot=1), 1045)
    assert not seen(state, RELAY, report(RELAY, RELAY, isRoot=1), 1060)
    assert seen(state, RELAY, report(RELAY, ROOT), 1075)


def test_parent_changes_are_counted_for_an_hour(state):
    seen(state, RELAY, report(RELAY, ROOT), 1000)
    seen(state, RELAY, report(RELAY, SWITCH), 1100)
    seen(state, RELAY, report(RELAY, ROOT), 2000)
    node = snapshot(state, 2005)["nodes"][RELAY]
    assert (node["parent_changes"], node["previous_parent"], node["moved"]) == (2, SWITCH, 2000)
    assert snapshot(state, 4701)["nodes"][RELAY]["parent_changes"] == 1
    assert snapshot(state, 5601)["nodes"][RELAY]["parent_changes"] == 0
    assert snapshot(state, 5601)["nodes"][RELAY]["moved"] == 2000
    # A remote whose gateway is unknown has not moved.
    seen(state, REMOTE, report(REMOTE, 0, type="remote"), 1000)
    seen(state, REMOTE, report(REMOTE, GATEWAY, type="remote"), 1060)
    seen(state, REMOTE, report(REMOTE, 0, type="remote"), 1120)
    assert snapshot(state, 1130)["nodes"][REMOTE]["parent_changes"] == 0


def test_offline_nodes_keep_their_last_place(state):
    seen(state, RELAY, report(RELAY, ROOT), 1000)
    seen(state, REMOTE, report(REMOTE, GATEWAY, type="remote"), 1000)
    nodes = snapshot(state, 1100)["nodes"]
    assert not nodes[RELAY]["online"]
    assert nodes[RELAY]["parent"] == ROOT and nodes[RELAY]["seen"] == 1000
    # Remotes report once a minute and stay online for longer.
    assert nodes[REMOTE]["online"]


def test_a_remote_without_a_reported_gateway_hangs_from_the_only_one(state):
    gateway = report(GATEWAY, ROOT, type="switch", gateway=True, gatewayMac="02:00:00:00:00:01")
    seen(state, GATEWAY, gateway, 1000)
    seen(state, SWITCH, report(SWITCH, ROOT, type="switch", gateway=False), 1000)
    seen(state, REMOTE, report(REMOTE, 0, type="remote"), 1000)
    node = snapshot(state, 1005)["nodes"][REMOTE]
    assert (node["parent"], node["inferred"]) == (GATEWAY, True)
    # Of two gateways, the one still online must have forwarded it.
    seen(state, OTHER_GATEWAY, {**gateway, "deviceId": OTHER_GATEWAY}, 900)
    node = snapshot(state, 1005)["nodes"][REMOTE]
    assert (node["parent"], node["inferred"]) == (GATEWAY, True)
    seen(state, OTHER_GATEWAY, {**gateway, "deviceId": OTHER_GATEWAY}, 1000)
    node = snapshot(state, 1005)["nodes"][REMOTE]
    assert (node["parent"], node["inferred"]) == (None, False)
    # A root that names the gateway settles it.
    seen(state, REMOTE, report(REMOTE, OTHER_GATEWAY, type="remote"), 1010)
    node = snapshot(state, 1015)["nodes"][REMOTE]
    assert (node["parent"], node["inferred"]) == (OTHER_GATEWAY, False)
    # Only remotes get a guessed parent.
    seen(state, SWITCH, report(SWITCH, 0, type="switch"), 1010)
    assert snapshot(state, 1015)["nodes"][SWITCH]["parent"] is None


async def test_online_status_carries_the_mesh(state, monkeypatch):
    from turbacz import state_manager as module

    send = AsyncMock()
    monkeypatch.setattr(module.ws_manager, "send_personal_message", send)
    seen(state, ROOT, root_report(), 1000)
    with patch("turbacz.state_manager.time", return_value=1003):
        await state.send_online_status(websocket=object())
    message = json.loads(json.dumps(send.await_args.args[0]))
    assert message["type"] == "online_status"
    assert message["mesh"]["now"] == 1003
    assert message["mesh"]["nodes"][str(ROOT)]["peers"] == 4


@pytest.fixture
def broker_with_state(application, monkeypatch, state):
    from turbacz import broker

    manager = MagicMock()
    manager.get_relays.return_value = {RELAY: ("Kitchen", 8)}
    manager.get_switches.return_value = {RELAY: ("Kitchen", 8), SWITCH: ("Hall", 3)}
    monkeypatch.setattr(broker, "connection_manager", manager)
    monkeypatch.setattr(broker, "state_manager", state)
    monkeypatch.setattr(broker, "ha_bridge", MagicMock())
    monkeypatch.setattr(broker, "record_node_metrics", MagicMock())
    monkeypatch.setattr(broker.ws_manager, "broadcast", AsyncMock())
    monkeypatch.setattr(broker.mqtt, "client", MagicMock())
    monkeypatch.setattr(state, "send_online_status", AsyncMock())
    return broker


async def test_rcm_hears_of_topology_changes_at_once(broker_with_state, state):
    broker = broker_with_state
    await broker.handle_root_state(json.dumps(report(RELAY, ROOT)))
    assert state.send_online_status.await_count == 1
    assert state.mesh_snapshot()["nodes"][RELAY]["parent"] == ROOT
    # Ordinary reports wait for the periodic status.
    await broker.handle_root_state(json.dumps(report(RELAY, ROOT, rssi=-70)))
    assert state.send_online_status.await_count == 1
    await broker.handle_root_state(json.dumps(report(RELAY, SWITCH)))
    assert state.send_online_status.await_count == 2
    # Rejected telemetry changes nothing.
    await broker.message(None, "/switch/state/root", json.dumps(report(RELAY, ROOT, meshLayer=99)).encode(), 0, None)
    assert state.mesh_snapshot()["nodes"][RELAY]["parent"] == SWITCH
