# Mesh channel and offline operation

All nodes of the mesh share one Wi-Fi channel, the one of the router (the
access point that the root connects to). Nodes find that channel by themselves,
follow the router when it changes, and keep working while there is none. There
is nothing to configure. The router should use one of the channels 1-11; its
SSID may be hidden.

## What happens

| Situation | Behaviour |
| --- | --- |
| Normal start | Nodes start on the channel where the mesh last worked with a router. |
| First start, also after the update to this firmware | The node first looks for the mesh on all channels, which takes about 20 seconds. If there is none, it looks once more and then starts one at the router. |
| That channel is empty | After 5 seconds a node looks for the mesh and the router on the other channels and goes there. |
| The router changes its channel | The root finds it within about half a minute, moves the whole mesh there and connects. Nodes that miss the move look for the mesh after 8 seconds. |
| The router is switched off | The root keeps the mesh going and looks for the router every 15 seconds, after 5 minutes every 30. Buttons switch their relays as usual. |
| Power returns without a router | The last root leads the mesh after about 15 seconds, or another node after 30-60 if that one is missing. It goes online once the router is back. |
| The router is there but refuses the mesh | The same as without a router, and another access point comes first if there is one. The root keeps trying to connect; other nodes that hear the router try at most every 10 minutes, later every 80. |
| The router lets the root in but leads nowhere: no IP address, or no MQTT broker | After 45 seconds the root goes on as without a router, but stays connected, so that the mesh is online as soon as the broker answers. It tells all nodes about that access point, and the mesh tries every other one first: the root if it hears one at -80 dBm or better, otherwise a node that does. In simulated meshes that took 4-5 minutes on average, at most 19. |
| The same, and the router drops the root after a while | That counts only for the node that was dropped, as it may just be too far away. Every node that tries the access point finds out by itself, which took 7 minutes on average in simulated meshes, at most 33. |
| The broker is away | 3 minutes after the root has lost the broker, the same; the MQTT client may take up to 2 more minutes to notice. With one access point the mesh stays where it is. With two it moves to the other one after half an hour, and back after another half hour. Every further failure in a row doubles the wait for that access point, up to 8 hours, so the moves become rarer. In simulated outages of 3 hours it changed its channel twice on average, at most 7 times, and was online within 6 seconds on average, at most 64, after the broker was back. |
| Two access points with the router's SSID | The mesh stays with the one it knows, even if that changes its channel. It goes to the other one when its own has been away for a minute, or has led nowhere. |
| The mesh has split anyway | The smaller part joins the larger one within a few minutes, if one of its nodes hears a node there with a free place (each takes 6). After attempts in vain it waits longer each time, up to 80 minutes. Until then buttons switch the relays of the other part through the broker, if both roots reach it. |

The times come from tests with a single board and from simulated meshes.

While the mesh is offline, Turbacz, Home Assistant and updates have no
connection to it. Relays report their states again when it is back.

## Why it is done this way

ESP-WIFI-MESH has two built-in modes, and neither is enough:

- With a fixed channel, a node that starts or has lost its mesh searches that
  channel for ever, even if the router has moved. Nor does the stack elect a root
  while no node hears the router. A root that loses the router searches all
  channels without a pause, so its nodes lose it too.
- With `channel = 0` or `allow_channel_switch`, every node picks an access point
  by itself. Two access points on different channels then make two meshes, and
  the stack [does not join meshes](https://docs.espressif.com/projects/esp-idf/en/v5.3.1/esp32c3/api-guides/esp-wifi-mesh.html#automatic-root-node-selection)
  whose roots use different access points.

So the stack always gets one channel, and these rules decide which:

1. A mesh comes before any access point, and the channel where the mesh last
   worked before any other.
2. Only the root follows the router. It announces the new channel, so that its
   nodes change along with it.
3. Without a router, one node leads the mesh. The last root goes first, then
   nodes that know the button routes. As that may be a node at one end of the
   house, the mesh may have 6 layers instead of 4.
4. A router counts only if the root reaches the MQTT broker through it, in an
   MQTT session that has begun after the root connected to it. The root ends a
   session that seems to go on from before and connects again at once. An
   access point that has failed comes after all others for 30 minutes, twice as
   long after every further failure in a row, up to 8 hours, or until it has
   worked again. At one that has failed before, the root keeps the mesh offline
   until the broker answers, so that no node takes it for a working one
   meanwhile; after 45 seconds without an answer it has failed once more.
   All nodes learn about one that has led nowhere: the root tells its nodes at
   once, half a minute later and then every 10 minutes, and a node that joins a
   mesh tells its root. Reports carry the time of the failure, so that old news
   does not count as new. That such an access point works again the root tells
   for half an hour; a node also concludes it after a minute in a mesh that is
   online through it. One that has refused or dropped the root counts only at
   that node, as a node closer to it may do better. The root remembers an
   access point as the mesh's home only after it has reached the broker through
   it.
5. Of two meshes, the smaller one gives way. Roots report their mesh on the MQTT
   topic `/switch/mesh/<mesh ID in hex>` every 15 seconds; one without a router
   listens for other meshes. A node leaves a working mesh only after it or
   another node of that mesh has heard the better one. If its nodes find no free
   place there, the other mesh comes over instead, provided that both are of
   similar size.

The rules are in [`mesh_agent.h`](src/mesh_agent.h), which does not depend on
ESP-IDF. [`mesh_channel.c`](src/mesh_channel.c) carries them out.

## Button routes

Turbacz sends the routes to the root. Every node keeps a copy in flash: it asks
the root when it joins and every 5 minutes. After a change in RCM it can
therefore take 5 minutes until all nodes have it. If the routes do not fit in a
copy, the root logs `Too many routes to keep a copy`.

### While the mesh is split

Each part of a split mesh has its own root, which knows only the relays of its
own part. For a relay that is not in its part, a root passes the command on to
the broker as `/relay/cmd/<relay ID>`, the form Turbacz uses, and the root that
has the relay runs it ([`relay_forward.h`](src/relay_forward.h)). A relay that
has left counts as not in it: a root keeps a node that has left in its list
until it restarts, so it checks the mesh's routing table before it sends.
Buttons and blinds therefore keep working across the split, as long as both
roots reach the broker; without the broker the root tries a relay it knows at
its old address, as before. A command is not retained: one that is lost is not
run later.

The other root does not report its relays to this one, so the root assumes the
state it has set. A button for several outputs there may need one more press
after they were switched in another way (the app, a button in the other part).
One output is toggled by its relay and is not affected. The root logs
`Passed button ... on to relay`.

## Battery remotes

A remote first uses the channel where its gateway last answered, at first
`remote_channel`. If the gateway's radio does not acknowledge a packet, the
remote tries the other channels and remembers the new one. That takes up to half
a second. Every press searches, but heartbeats do so only after 2, 4, 8, 16 and
then 32 minutes, to save the battery while a gateway is switched off.

## Updating an existing mesh

Both versions work in one mesh. Update one device first and wait for it to
appear in RCM. Then update the root and the other devices that already run a
build of this firmware, and only then those with older firmware, all while the
mesh is online:

- Firmware without this feature searches only channel 11 after a restart. While
  the mesh is on another channel, such a device is lost after any restart,
  including one after a failed update. The update itself connects to the router
  on any channel, and so does the button gesture (a short press, directly
  followed by one of more than 4 seconds), which starts the update by hand. A
  device without buttons then needs a cable.
- Only a root with the new firmware keeps the mesh going while the router is away
  and gives its nodes the routes.
- An old root cannot send commands to nodes beyond its fifth layer.
- Only a root with the new firmware passes button commands on to the relays of
  another mesh. Any node can become root, so update them all.

If all nodes restart at once and the access points are on different channels, two
meshes may form at first. They join within a few minutes.

Earlier builds of this firmware, without rule 4, take any access point that lets
the root in for a working one and may remember it as home. A mesh stuck at such
an access point (no reports, while the root stays connected) moves on when that
access point is switched off for a few minutes.

A device that hears the router but no other node of the mesh becomes the root of
a mesh of its own, connected to the same broker. Keep devices out of range of the
router while they are away from their places, or keep them switched off.

### If an update fails

A new image is on trial until the device has been in a working mesh for two
minutes (a battery remote: until its gateway has answered once). If it restarts
five times before that, or finds no mesh for 15 minutes, the device goes back to
the previous image by itself. This also works for images that the old firmware
has installed. A failed download changes nothing.

## Logs

`MESH_CHANNEL` logs every decision on the serial console, for example:

```text
No server through router aa:bb:cc:dd:ee:02: the mesh goes on without it
Telling all nodes that router aa:bb:cc:dd:ee:02 has led nowhere, 1 time in a row
Router aa:bb:cc:dd:ee:02 has failed before: the mesh stays offline until the server answers
Router aa:bb:cc:dd:ee:01 is on channel 1, -68 dBm
Taking the mesh from channel 11 to 1
The mesh is online again
Home is channel 1, access point aa:bb:cc:dd:ee:01, this node is root: ESP_OK
```

Status reports contain the channel as `radioChannel`.

## Tests

`tests/mesh_agent_test.c` runs networks of 14 nodes and two access points that
move, disappear, return, refuse connections or lead nowhere, with random
layouts. CI runs a few hundred of them;
for more, and for a trace of one seed:

```sh
clang -O2 -I src tests/mesh_agent_test.c -o /tmp/mesh-agent-test -lm
/tmp/mesh-agent-test 1000
/tmp/mesh-agent-test 1 42 -v
```
