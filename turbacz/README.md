# Turbacz

Stable version of project **Domator**.

### Installation

1. Install uv with ```pip install uv```

2. Then copy this repository with ```git clone https://github.com/drdubel/domator```

3. Enter ```turbacz``` directory and run ```uv sync```

On FreeBSD, install the PostgreSQL client package providing system `libpq`
before running `uv sync`. Turbacz uses pure Python Psycopg there because
`psycopg-binary` does not provide FreeBSD wheels. Linux, macOS and Windows
use the binary extra. See [Psycopg installation](https://www.psycopg.org/psycopg3/docs/basic/install.html#pure-python-installation).

Check the PostgreSQL adapter without connecting to the database:

```sh
uv run --frozen python -c "import psycopg; print(psycopg.pq.__impl__)"
```

On FreeBSD this should print `python`; if `libpq` cannot be found, check that
the PostgreSQL client library is installed and discoverable by the system loader.

### Run MQTT Server

1. Install mosquitto:  
On Ubuntu:
```sudo apt install mosquitto mosquitto-clients```

2. Run ```sudo mosquitto_passwd -c /etc/mosquitto/passwd turbacz``` and insert new password for mqtt user ```turbacz```

3. Open ```/etc/mosquitto/mosquitto.conf``` and add

~~~
password_file /etc/mosquitto/passwd
allow_anonymous false
~~~

4. Run mqtt server with ```mosquitto -c /etc/mosquitto/mosquitto.conf```

### Run Webapp

1. Get Client ID and Client Secret following instructions from https://support.google.com/cloud/answer/6158849?hl=en

2. Create ```turbacz.toml``` file in the ```turbacz``` directory (you can copy ```turbacz.toml.example```) with:

```toml
authorized = ["YOUR_AUTHORIZED_EMAIL"]
jwt_secret = "YOUR_JWT_SECRET"
session_secret = "YOUR_SESSION_SECRET"

[mqtt]
password = "YOUR_MQTT_PASSWORD"

[oidc]
client_id = "YOUR_CLIENT_ID"
client_secret = "YOUR_CLIENT_SECRET"
allow_insecure_http = false
redirect_uri = "http://127.0.0.1:8000/auth"
token_endpoint_auth_method = "client_secret_post"

[psql]
dbname = "turbacz"
user = "turbacz"
password = "turbacz"
host = "127.0.0.1"
port = 5432
```

3. Run Webapp with ```uv run turbacz``` from ```turbacz``` directory

4. Open Turbacz on http://127.0.0.1:8000
#### It should work!

> If you need to run OIDC login over plain HTTP in local development, set:
> ```toml
> [oidc]
> allow_insecure_http = true
> ```
> Keep this `false` in production.
>
> If your app runs behind a reverse proxy/tunnel and you see `invalid_state` or
> `redirect_uri_mismatch`, set `[oidc].redirect_uri` to the exact callback URL
> registered in Google OAuth (same scheme/host/port/path, usually `/auth`).
>
> If you see `invalid_client`, verify `client_id` and `client_secret` are from
> the same OAuth app. Some providers also require
> `token_endpoint_auth_method = "client_secret_post"` (others use
> `client_secret_basic`).

### Zigbee2MQTT devices in RCM

Turbacz subscribes to `zigbee2mqtt/#` on its MQTT broker. Zigbee2MQTT must use
that same broker. Each device gets its own RCM card when Turbacz receives its
state or availability, or discovers it in `zigbee2mqtt/bridge/devices`.
Nothing is created on startup without device data. Previously created
placeholder knob cards are hidden until an actual device is discovered.

Cards use the device's friendly name, including names such as
`kitchen/sensor`. Bridge status/logging and `/set`, `/get`, and `/action`
endpoints are not additional devices. Sensor cards have no action buttons
unless the device advertises or sends actions. Retained messages can discover
real devices but never replay a physical action. See the
[Zigbee2MQTT topic reference](https://www.zigbee2mqtt.io/guide/usage/mqtt_topics_and_messages.html).

Advertised and observed actions become labeled buttons (up to 24 per device).
Connect those buttons to relay outputs using RCM's usual connection lines,
then choose **Light: Toggle / On / Off** or **Blind: Up / Down / Stop** from
each action's dropdown. For a blind, connect either output of an existing
blind pair; Turbacz controls the whole pair. Multiple targets are supported.
Like a momentary mesh button, Toggle switches its lights together: all off
when any of them is on, all on when they are all off.
Each device has independent connections and command choices, stored in
PostgreSQL and preserved across restarts. Unconnected actions do nothing.

Tuya knobs work under any friendly name, including `tyua_knob`. Event and
command mode aliases share the corresponding action button. Click defaults
to Toggle; Rotate left/right default to Off/On. For a blind, choose Stop,
Up and Down instead. Mesh firmware updates and ping/RSSI status do not apply
to Zigbee cards.

Optional integration settings (action assignments remain in RCM):

```toml
[zigbee]
enabled = true
base_topic = "zigbee2mqtt"
```

### RCM mesh view

**Mesh** in the RCM header, or `/rcm#mesh`, shows how the devices hang
together: the router, the root and the ESP-MESH tree below it, with each
battery remote under the gateway that hears it. The view only reads. It pans
and zooms like the connections view, and each view keeps its own position.

- Turbacz sends the tree with every `online_status`, built from the status
  each device reports every 15 seconds (remotes every minute). A new device,
  parent or root is sent at once. A line has the colour of the child's signal,
  in the same steps as the cards' signal bars. ESP-NOW lines are dashed,
  guessed ones dotted, and offline devices' lines grey.
- **Tree** or **Radial** arranges the cards and follows every change. A card
  dragged aside stays there until the tree next changes. **Fit** shows
  everything.
- Selecting a device lights its way to the router and everything below it. It
  also draws the way its button presses go: up to the root, then down to each
  relay. **Details** has a summary, the warnings, the selected device and a
  sortable list of all devices.
- Warnings: a split mesh (more than one root), nodes on another channel than
  the root, links weaker than -80 dBm, parents that send no reports, fewer
  nodes reporting than the root counts, offline devices, layer 5 or deeper,
  three or more parent changes in an hour, less than 40 kB free memory, a
  restart in the last hour, and older firmware.
- Offline devices stay where they were for as long as they are in RCM.
  Turbacz keeps the tree only in memory: after a restart, each device appears
  again with its next report.
- A remote's parent is its gateway, which the root names in the remote's
  status. Roots with older firmware send `parentId` 0 instead. Turbacz then
  assumes the gateway, if only one is enabled or only one of the enabled
  gateways is online.

### Lights page

`/lights` shows every named relay output, grouped by section. Outputs that
form a blind pair are left out and the lights socket refuses to switch them:
switching one of them alone can reverse a running motor, so blinds are driven
from `/blinds`.

- Viewers see the lights, operators also switch them, including **All off**
  for one section or the whole house.
- Admins arrange the page with **Edit**: drag lights, or select one for move
  buttons, and add, rename, reorder or delete sections. A deleted section's
  lights move to the default section (id 1), which new outputs join and which
  cannot be deleted. Section names are unique, ignoring case.
- A light pulses until its relay confirms the change and reports an error after
  five seconds without an answer. **Offline** marks lights whose relay stopped
  reporting, **No status** lights whose state is not known yet.
- Collapsed sections are remembered per browser. The section order is shared
  and stored in PostgreSQL; turbapka keeps its own order on the phone.

A rejected lights command is answered with `{"type": "error", "message": ...}`
and, for layout changes, the current configuration. The socket stays open,
unlike the other pages' sockets, which close on a rejected command.

### PostgreSQL setup (local)

On Ubuntu:

1. Install PostgreSQL:
```bash
sudo apt install postgresql postgresql-contrib
```
2. Create user and database:
```bash
sudo -u postgres psql -c "CREATE USER turbacz WITH PASSWORD 'turbacz';"
sudo -u postgres psql -c "CREATE DATABASE turbacz OWNER turbacz;"
```
3. Ensure your `turbacz.toml` `[psql]` section points to this database.

Multiple Turbacz instances can point to the same PostgreSQL database. Database
calls finish their transactions, including reads, so an idle instance does not
hold table locks that block another instance's startup migrations. When upgrading
from a version that left read transactions open, restart all instances.

The database regression test can use a disposable PostgreSQL database:
```bash
TURBACZ_TEST_POSTGRES_DSN='dbname=turbacz_test' uv run pytest tests/test_database.py
```
It creates and removes a uniquely named schema within that database.

### Firmware / OTA

Uploaded OTA images are **not** public files. They embed the WiFi password and
the MQTT credentials that are compiled into the firmware, so serving them from
`static/` would publish those credentials to anyone who guessed the URL.

- Upload: `POST /upload/{switch,relay}`, logged-in session only. The image must
  start with the ESP application magic byte (`0xE9`); anything else is rejected.
- Download: `GET /firmware/{switch,relay}.bin`, which requires either a
  logged-in session or the `X-Firmware-Token` header matching
  `[firmware].token`.
- Images live in `[firmware].directory` (default `firmware/`, a Docker volume),
  never under `static/`. On startup the app moves any image left behind by an
  older version out of `static/data/` automatically.

Set `[firmware].token` in `turbacz.toml` and the same value as
`CONFIG_OTA_TOKEN` in `uc/buttonsMeshIDF` (`idf.py menuconfig` → Domator Mesh).
`setup.sh` generates the token and prints it. An empty token blocks device
downloads entirely rather than allowing all of them.

> Because these credentials are compiled into the image, anyone who obtains a
> firmware binary obtains the WiFi and MQTT passwords. Treat a leaked image as
> a full credential compromise: rotate the WiFi password, the mesh AP password
> and the broker passwords, then reflash.

### Required components checklist

- [ ] Python 3.14+
- [ ] uv
- [ ] `turbacz.toml` with filled `authorized`, `jwt_secret`, `session_secret`
- [ ] Valid Google OIDC `client_id` and `client_secret`
- [ ] `[firmware].token` set, matching `CONFIG_OTA_TOKEN` in the firmware
- [ ] PostgreSQL database reachable from `[psql]`
- [ ] MQTT broker reachable from `[mqtt]`

Quick checks:

```bash
python3 --version
uv --version
psql --version
mosquitto -h
```

### Docker setup (app + PostgreSQL + MQTT + Grafana + VictoriaMetrics)

For `uv sync` DNS failures during image builds on Armbian / Orange Pi, see the
[Docker troubleshooting guide](README-docker.md#troubleshooting-dependency-downloads-on-armbian--orange-pi).

The recommended way to run the entire system is through the unified Docker setup:

1. Run the project setup script:
   ```bash
   cd ..
   ./setup.sh
   ```

2. Follow the prompts to enter your authorized email

3. Start stack:
   ```bash
   docker compose up --build
   ```

Alternatively, from `turbacz` directory (deprecated approach):
1. Copy sample config:
```bash
cp turbacz.toml.example turbacz.toml
```
2. Update `authorized`, `jwt_secret`, `session_secret`, and OIDC values in `turbacz.toml`.
   Keep `[monitoring].metrics = "http://victoriametrics:8428"` for Docker setup.
3. Start stack:
```bash
docker compose up --build
```

This starts:
- `turbacz` web app on `http://127.0.0.1:8000`
- `postgres` database (`turbacz` / `turbacz`)
- `mosquitto` MQTT broker on port `1883`
- `grafana` on `http://127.0.0.1:3000` (default login: `admin` / `admin`)
- `victoriametrics` on `http://127.0.0.1:8428`
- `homeassistant` on `http://127.0.0.1:8123`

#### Host performance monitoring

Turbacz exports CPU utilization and time, load averages, memory and swap,
filesystem usage, disk and network throughput, uptime, optional hardware
temperatures, and its own process usage in Prometheus format at `/metrics`.
It uses the cross-platform `psutil` APIs and requires no root privileges. The
collector is enabled by default; disable it with:

```toml
[monitoring]
collect_host_metrics = false
```

The Docker stack configures VictoriaMetrics to scrape Turbacz every 15 seconds
and provisions Grafana with the **Domator / Host performance** dashboard. Open
`http://127.0.0.1:3000` after starting the stack. The first useful rate graphs
appear after two scrapes (about 30 seconds).

Grafana is pinned to a tested patch release instead of the moving `latest`
tag. Its embedded SQLite database uses write-ahead logging and lock retries so
Grafana 13's concurrent background services cannot turn a brief database lock
into an HTTP-server shutdown. The named `grafana_data` volume is retained
across container recreation.

There is an important scope distinction:

- A native `uv run turbacz` process reports the actual FreeBSD, Linux/Armbian,
  macOS, or Windows host as an unprivileged user. The default
  `host_metrics_scope = "auto"` resolves to `host` outside common containers;
  set it explicitly if the service sandbox hides container markers.
- A containerized process reports what its container namespace exposes. The
  supplied Docker configuration labels this as `scope="container"`; disk and
  process values in particular must not be interpreted as whole-host values.
  For accurate physical-host metrics without privileged containers, run
  Turbacz natively on that host and point the scraper at its port.

Temperature sensors are best-effort because many operating systems and boards
do not expose them to an unprivileged user. Their panel remains empty when the
API is unavailable; all other dashboard panels continue to work.

To scrape a native Turbacz instance from a separate VictoriaMetrics install,
copy `monitoring/prometheus.yml` and replace `turbacz:8000` with the machine's
reachable address. The same endpoint works with Prometheus or any other
Prometheus-compatible collector.

> The Docker MQTT broker (`mosquitto.conf`) requires authentication. `setup.sh` generates
> `mosquitto.passwd` from the credentials your firmware already uses; the broker will not
> start without it, so run `./setup.sh` before `docker compose up`.
> Per-user topic permissions live in `mosquitto.acl`.

### Home Assistant

Home Assistant ships with the Docker stack. Turbacz publishes lights, blinds, the heating loop
and wall-button events to it over MQTT Discovery, so entities appear automatically -- no custom
component, no YAML.

Enable it with `[ha] enabled = true` in `turbacz.toml` (or answer yes in `setup.sh`), run
`docker compose up -d --build turbacz homeassistant`, then add the MQTT integration in Home
Assistant with broker `mosquitto` port `1883`. See
[docs/home_assistant.md](../docs/home_assistant.md).

For the October security fixes, read the
[issue review and existing-installation migration steps](../docs/issue-fixes-2026-10-05.md)
before deployment. Existing users need explicit role assignments, and Compose requires
database/Grafana secrets. `/metrics` is public by operator request;
`/api/temperatures` still requires authentication.
`setup.sh` is for new installations and refuses to overwrite existing secrets.
