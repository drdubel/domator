from time import time

from turbacz.connection_manager import connection_manager
from turbacz.ha.bridge import ha_bridge
from turbacz.websocket import ws_manager

# How long a node's parent changes count towards the RCM mesh warning.
PARENT_CHANGE_WINDOW = 3600

class StateManager:
    def __init__(self):
        self._states: dict[int, dict[str, int]] = {}
        self._device_roles: dict[int, dict] = {}
        self._online_relays: dict[int, int] = {}
        self._online_switches: dict[int, int] = {}
        self._devices_rssi: dict[int, int] = {}
        self._firmware_versions: dict[int, int] = {}
        self._up_to_date_devices: dict[int, bool] = {}
        self._up_to_date_firmware_versions: dict[str, int] = {}
        self._ping_times: dict[int, list[int]] = {}
        self._presence: dict[int, dict] = {}
        self._announced_relays: list[int] | None = None
        # The last report of every mesh device, kept while it is offline so
        # that RCM can show it where it was. Lost when Turbacz restarts.
        self._mesh: dict[int, dict] = {}

    async def update_state(self, relay_id: int, output_id: str, state: int):
        if self.get_state(relay_id, output_id) == state:
            # Opening a page requests every relay output again. Existing web
            # clients already have these values; HA may still need a replay
            # after a broker reconnect or a discovery change.
            await ha_bridge.on_relay_state(relay_id, output_id, state)
            return
        if relay_id not in self._states:
            self._states[relay_id] = {}

        self._states[relay_id][output_id] = state
        await ws_manager.broadcast(
            {
                "type": "light_state",
                "relay_id": relay_id,
                "output_id": output_id,
                "state": state,
            },
            "/rcm/ws/",
        )
        await ws_manager.broadcast(
            {
                "type": "light_state",
                "relay_id": relay_id,
                "output_id": output_id,
                "state": state,
            },
            "/lights/ws/",
        )
        await ws_manager.broadcast(
            {
                "type": "light_state",
                "relay_id": relay_id,
                "output_id": output_id,
                "state": state,
            },
            "/blinds/ws/",
        )
        await ha_bridge.on_relay_state(relay_id, output_id, state)

    async def send_online_status(self, websocket=None):
        if websocket is None and not any(
            "/rcm/ws/" in connection.url.path for connection in ws_manager.active_connections
        ):
            return
        message = {
            "type": "online_status",
            "online_relays": list(self._online_relays.keys()),
            "online_switches": list(self._online_switches.keys()),
            "up_to_date_devices": self._up_to_date_devices,
            "devices_rssi": self._devices_rssi,
            "root_id": connection_manager.rootId,
            "device_roles": self._device_roles,
            "ping_times": self.get_all_device_pings(),
            "presence_states": self._presence,
            "mesh": self.mesh_snapshot(),
        }

        if websocket:
            await ws_manager.send_personal_message(message, websocket)

        else:
            await ws_manager.broadcast(message, "/rcm/ws/")

    def set_device_role(self, device_id: int, data: dict):
        self._device_roles[device_id] = {
            "type": data["type"],
            "gateway": data.get("gateway") is True,
            "gateway_mac": data.get("gatewayMac", ""),
            "channel": data.get("radioChannel"),
        }

    def get_device_role(self, device_id: int) -> dict:
        return self._device_roles.get(device_id, {})

    def update_mesh(self, device_id: int, data: dict) -> bool:
        """Remember where a reporting device sits in the mesh and how it is doing.

        Returns whether the topology changed (a new device, another parent or
        another root), which RCM should hear about at once.
        """
        now = time()
        old = self._mesh.get(device_id)
        parent = data["parentId"] or None  # 0: a remote that does not know its gateway
        root = data.get("isRoot") == 1
        changes = [at for at in old["changes"] if at > now - PARENT_CHANGE_WINDOW] if old else []
        previous = old["previous_parent"] if old else None
        if old and old["parent"] and parent and old["parent"] != parent:
            changes.append(now)
            previous = old["parent"]
        self._mesh[device_id] = {
            "parent": parent,
            "root": root,
            "layer": data.get("meshLayer"),
            "channel": data.get("radioChannel"),
            "rssi": data["rssi"],
            "heap": data["freeHeap"],
            "uptime": data["uptime"],
            "clicks": data["clicks"],
            "firmware": data["firmware"],
            "disconnects": data.get("disconnects"),
            "low_heap": data.get("lowHeap"),
            "peers": data.get("peerCount"),
            "seen": now,
            "changes": changes,
            "previous_parent": previous,
        }
        return old is None or old["parent"] != parent or old["root"] != root

    def _remote_gateway(self) -> int | None:
        """The gateway a remote must be using, when only one can be."""
        gateways = [device_id for device_id, role in self._device_roles.items() if role.get("gateway")]
        if len(gateways) > 1:
            gateways = [device_id for device_id in gateways if self.is_switch_online(device_id)]
        return gateways[0] if len(gateways) == 1 else None

    def mesh_snapshot(self) -> dict:
        """Every device's place in the mesh, as RCM draws it.

        A remote's parent is its gateway. Older roots do not say which one
        forwarded its report; then the only enabled gateway is assumed.
        """
        now = time()
        gateway = self._remote_gateway()
        nodes = {}
        for device_id, entry in self._mesh.items():
            node = {key: value for key, value in entry.items() if key != "changes"}
            node["inferred"] = False
            if node["parent"] is None and gateway and self.get_device_role(device_id).get("type") == "remote":
                node["parent"], node["inferred"] = gateway, True
            node["parent_changes"] = sum(at > now - PARENT_CHANGE_WINDOW for at in entry["changes"])
            node["moved"] = entry["changes"][-1] if entry["changes"] else None
            node["online"] = self.is_switch_online(device_id)
            nodes[device_id] = node
        return {"now": now, "nodes": nodes}

    def update_presence(self, device_id: int, **fields):
        """Latest occupancy, distance (cm) and radar health of a presence sensor."""
        self._presence.setdefault(device_id, {}).update(fields)

    def get_presence(self, device_id: int) -> dict:
        return self._presence.get(device_id, {})

    def set_device_rssi(self, device_id: int, rssi: int):
        self._devices_rssi[device_id] = rssi

    def update_device_ping(self, device_id: int, ping_time: int):
        if device_id not in self._ping_times:
            self._ping_times[device_id] = []
        self._ping_times[device_id].append(ping_time)
        self._ping_times[device_id] = self._ping_times[device_id][-5:]

    def get_device_ping(self, device_id: int) -> float | None:
        if device_id in self._ping_times and self._ping_times[device_id]:
            return sum(self._ping_times[device_id]) / len(self._ping_times[device_id])
        return None

    def get_all_device_pings(self) -> dict[int, float | None]:
        return {device_id: self.get_device_ping(device_id) for device_id in self._ping_times}

    def get_device_rssi(self, device_id: int) -> int | None:
        return self._devices_rssi.get(device_id)

    def set_firmware_version(self, device_id: int, device_type: str, version: int):
        self._firmware_versions[device_id] = version

        if version > self._up_to_date_firmware_versions.get(device_type, 0):
            self._up_to_date_firmware_versions[device_type] = version
            for id in self._up_to_date_devices.keys():
                self._up_to_date_devices[id] = False
            self._up_to_date_devices[device_id] = True
        elif version == self._up_to_date_firmware_versions.get(device_type, 0):
            self._up_to_date_devices[device_id] = True
        else:
            self._up_to_date_devices[device_id] = False

    def mark_switch_offline(self, switch_id: str):
        if switch_id in self._online_switches:
            del self._online_switches[switch_id]

    def mark_relay_offline(self, relay_id: int):
        if relay_id in self._online_relays:
            del self._online_relays[relay_id]

    def mark_switch_online(self, switch_id: int, timestamp: int):
        self._online_switches[switch_id] = timestamp

    def mark_relay_online(self, relay_id: int, timestamp: int):
        self._online_relays[relay_id] = timestamp

    def is_switch_online(self, switch_id: int) -> bool:
        timeout = 150 if self.get_device_role(switch_id).get("type") == "remote" else 30
        return self._online_switches.get(switch_id, 0) + timeout >= time()

    def is_relay_online(self, relay_id: int) -> bool:
        return relay_id in self._online_relays

    def online_relays(self) -> list[int]:
        return sorted(self._online_relays)

    async def send_relay_status(self):
        """Tell lights pages which relays respond, whenever that changes."""
        online = self.online_relays()
        if online == self._announced_relays:
            return
        self._announced_relays = online
        await ws_manager.broadcast({"type": "relay_status", "online_relays": online}, "/lights/ws/")

    async def check_relays_if_online(self):
        to_remove = []

        for id, timestamp in self._online_relays.items():
            if timestamp + 30 < time():
                to_remove.append(id)

        for id in to_remove:
            self.mark_relay_offline(id)

    async def check_switches_if_online(self):
        to_remove = []

        for id, timestamp in self._online_switches.items():
            timeout = 150 if self.get_device_role(id).get("type") == "remote" else 30
            if timestamp + timeout < time():
                to_remove.append(id)

        for id in to_remove:
            self.mark_switch_offline(id)

    def get_state(self, relay_id: int, output_id: str) -> int | None:
        return self._states.get(relay_id, {}).get(output_id)

    def get_all(self) -> dict[int, dict[str, int]]:
        return self._states.copy()


# Singleton instance
state_manager = StateManager()
