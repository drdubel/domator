/**
 * @file mesh_channel.c
 * @brief Keeps the mesh on the router's channel, wherever that goes, and keeps
 *        it working while there is no router.
 *
 * One task carries out what mesh_agent.h decides. Only that task starts, stops
 * and scans with the mesh stack; mesh events, reports of other roots and hints
 * from other nodes reach it through a queue. See mesh-channel.md.
 */

#include "cJSON.h"
#include "domator_mesh.h"
#include "esp_mesh_internal.h"
#include "nvs.h"

static const char* TAG = "MESH_CHANNEL";

#define PROBE_DWELL_MS 60    // an access point answers a probe within 20 ms
#define LISTEN_DWELL_MS 1300  // nodes of a settled mesh send a beacon a second
#define HOME_DWELL_MS 150    // between channels, for the nodes of this root
#define MOVE_BEACONS 15      // announce a new channel this often, for all layers
#define MOVE_TIMEOUT_MS 20000
#define LINK_TIMEOUT_MS 15000  // longer than it takes to change the parent
#define STOP_PAUSE_MS 200     // then the idle task has freed the stacks
#define START_RETRY_MS 2000
#define START_ATTEMPTS 5
#define EVENTS 16

#define HOME_KEY "mesh_home"
#define HOME_VERSION 1

typedef struct {
    uint8_t version;
    uint8_t was_root;
    mesh_home_t home;
} stored_home_t;

typedef enum {
    LINK_UP,     // connected to a parent or the router: .channel, .addr router
    LINK_DOWN,   // lost the parent or, as root, the router
    LINK_FOUND,  // the stack found a mesh or the router on its channel
    LINK_MOVED,  // the mesh changed to .channel
    LINK_ROOT,   // .addr is the root of this mesh
    LINK_RIVAL,  // root .addr has a mesh of .nodes nodes on .channel
    LINK_HINT,   // there is a better mesh on .channel, .flag: it has a router
    LINK_FAILED, // access point .addr has led a root nowhere .count times in a row, .age s ago
} link_event_type_t;

typedef struct {
    link_event_type_t type;
    bool flag;  // LINK_UP, LINK_DOWN: this node is the root
    uint8_t channel;
    uint8_t addr[6];
    uint16_t nodes;
    uint8_t count;
    uint16_t age;
} link_event_t;

static mesh_agent_t agent;
static uint8_t root_addr[6];
static uint32_t sessions;  // root: MQTT sessions before it connected to the router
static QueueHandle_t events;
static SemaphoreHandle_t control;  // held while the task uses the mesh stack
static char report_topic[32];

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

// ====================
// Where the mesh last worked
// ====================

static void home_load(void) {
    nvs_handle_t h;
    stored_home_t stored = {0};
    size_t size = sizeof(stored);
    if (nvs_open("domator", NVS_READONLY, &h) != ESP_OK) return;
    if (nvs_get_blob(h, HOME_KEY, &stored, &size) == ESP_OK && size == sizeof(stored) &&
        stored.version == HOME_VERSION) {
        agent.home = stored.home;
        agent.was_root = stored.was_root;
    }
    nvs_close(h);
}

static void home_save(void) {
    nvs_handle_t h;
    stored_home_t stored = {.version = HOME_VERSION, .was_root = agent.was_root, .home = agent.home};
    esp_err_t err = nvs_open("domator", NVS_READWRITE, &h);
    if (err == ESP_OK) {
        err = nvs_set_blob(h, HOME_KEY, &stored, sizeof(stored));
        if (err == ESP_OK) err = nvs_commit(h);
        nvs_close(h);
    }
    ESP_LOGI(TAG, "Home is channel %d, access point " MACSTR "%s: %s", agent.home.channel,
             MAC2STR(agent.home.bssid), agent.was_root ? ", this node is root" : "", esp_err_to_name(err));
}

// ====================
// Surveys
// ====================

static void survey_read(void) {
    const domator_credentials_t* creds = credentials_get();
    mesh_addr_t parent = {0};
    if (agent.role == ROLE_MEMBER) esp_mesh_get_parent_bssid(&parent);
    uint16_t count = 0;
    esp_wifi_scan_get_ap_num(&count);
    while (count--) {
        int ie_len = 0;
        wifi_ap_record_t ap;
        mesh_assoc_t mesh = {0};
        esp_mesh_scan_get_ap_ie_len(&ie_len);
        if (esp_mesh_scan_get_ap_record(&ap, &mesh) != ESP_OK) break;
        if (ie_len == sizeof(mesh)) {
            // The stack keeps this element only for nodes with our mesh ID.
            if (memcmp(mesh.mesh_id, creds->mesh_id, DOMATOR_MESH_ID_LEN)) continue;
            // Not connected, or a branch that has lost its root.
            if (mesh.mesh_type == MESH_IDLE || !mesh.layer || !mesh_addr_set(mesh.rc_addr) ||
                mesh.flag & (MESH_ASSOC_FLAG_NETWORK_FREE | MESH_ASSOC_FLAG_VOTE_IN_PROGRESS)) continue;
            bool online = !(mesh.flag & MESH_ASSOC_FLAG_ROOT_FIXED);
            bool open = mesh.layer_cap && mesh.assoc < mesh.assoc_cap;
            ESP_LOGD(TAG, "Heard layer %d of " MACSTR " on channel %d, %d dBm, %d nodes, %s, %d/%d children", mesh.layer,
                     MAC2STR(mesh.rc_addr), ap.primary, ap.rssi, mesh.root_cap, online ? "online" : "offline",
                     mesh.assoc, mesh.assoc_cap);
            survey_add_mesh(&agent.survey, mesh.rc_addr, ap.primary, open ? ap.rssi : MESH_FULL_RSSI, mesh.root_cap,
                            online);
            // The parent may have joined another mesh, along with this node.
            if (!memcmp(ap.bssid, parent.addr, 6)) mesh_agent_root(&agent, mesh.rc_addr);
        } else if (!strcmp((const char*)ap.ssid, creds->router_ssid) ||
                   (mesh_addr_set(agent.home.bssid) && !memcmp(ap.bssid, agent.home.bssid, 6))) {
            // With a hidden SSID only the answer to a probe has the name, but
            // beacons still show the address.
            survey_add_router(&agent.survey, ap.bssid, ap.primary, ap.rssi);
        }
    }
    esp_mesh_flush_scan_result();
}

/** @brief Scan while the stack does not; main loop switches it on again. */
static void survey_scan(wifi_scan_config_t* scan) {
    if (esp_mesh_get_self_organized()) esp_mesh_set_self_organized(false, false);
    esp_wifi_scan_stop();
    for (int attempt = 0; attempt < 2; attempt++) {
        esp_err_t err = esp_wifi_scan_start(scan, true);
        if (err == ESP_OK) {
            survey_read();
            return;
        }
        ESP_LOGW(TAG, "Scan failed: %s", esp_err_to_name(err));
        vTaskDelay(pdMS_TO_TICKS(500));  // e.g. still connecting
    }
}

static void survey_probe(void) {
    // Probe by name, since the SSID may be hidden. Every third probe or so gets
    // lost, even close to the access point.
    for (int pass = 0; pass < 2 && (!agent.survey.router_count || !agent.known); pass++) {
        wifi_scan_config_t scan = {
            .ssid = (uint8_t*)credentials_get()->router_ssid,
            .show_hidden = true,
            .scan_type = WIFI_SCAN_TYPE_ACTIVE,
            .scan_time.active = {.min = PROBE_DWELL_MS, .max = PROBE_DWELL_MS},
            .home_chan_dwell_time = agent.role == ROLE_SEEK ? 30 : HOME_DWELL_MS,
            .channel_bitmap.ghz_2_channels = (1u << (MESH_CHANNELS + 1)) - 2,
        };
        survey_scan(&scan);
    }
    for (int i = 0; i < agent.survey.router_count; i++) {
        const router_seen_t* r = &agent.survey.routers[i];
        ESP_LOGI(TAG, "Router " MACSTR " is on channel %d, %d dBm", MAC2STR(r->bssid), r->channel, r->rssi);
    }
    if (!agent.survey.router_count) ESP_LOGI(TAG, "No router on any channel");
}

static void survey_listen(uint8_t channel) {
    wifi_scan_config_t scan = {
        .channel = channel,
        .show_hidden = true,
        .scan_type = WIFI_SCAN_TYPE_PASSIVE,
        .scan_time.passive = LISTEN_DWELL_MS,
    };
    survey_scan(&scan);
    for (int i = 0; i < agent.survey.mesh_count; i++) {
        const mesh_seen_t* m = &agent.survey.meshes[i];
        if (m->channel != channel) continue;
        ESP_LOGI(TAG, "Mesh of " MACSTR " is on channel %d, %d dBm, %d nodes, %s router", MAC2STR(m->root),
                 channel, m->rssi, m->nodes, m->online ? "has a" : "no");
    }
}

// ====================
// Tasks of the agent
// ====================

/** @brief Lead the mesh without a router. The stack reports no connection, so
 *         do here what that event does. */
static void act_as_root(void) {
    node_root_start();  // before the RX task handles messages as root
    g_is_root = true;
    g_mesh_layer = MESH_ROOT_LAYER;
    g_mesh_connected = true;
}

static void start_stack(const mesh_task_t* t) {
    static const char* const modes[] = {"join or elect a root", "join a mesh without a router",
                                        "lead without a router", "listen"};
    ESP_LOGW(TAG, "Starting the mesh on channel %d: %s", t->channel, modes[t->mode]);
    if (g_is_root) node_root_stop();
    g_mesh_connected = false;
    if (g_mesh_started) {
        esp_mesh_stop();  // takes 2 s
        vTaskDelay(pdMS_TO_TICKS(STOP_PAUSE_MS));
    }

    // The stack needs 18 KB in one piece, which may take a few attempts while
    // others use the memory.
    for (int attempt = 1;; attempt++) {
        esp_err_t err = mesh_stack_start(t->channel, t->bssid, t->mode, t->rssi);
        if (err == ESP_OK) break;
        ESP_LOGE(TAG, "Cannot start the mesh: %s, largest free block is %u bytes", esp_err_to_name(err),
                 (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
        if (attempt == START_ATTEMPTS) esp_restart();  // the last resort
        vTaskDelay(pdMS_TO_TICKS(START_RETRY_MS));
    }
    if (t->mode != MESH_LEAD) return;
    act_as_root();
    mesh_announce_self();
}

static uint8_t current_channel(void) {
    uint8_t channel = 0;
    wifi_second_chan_t second;
    esp_wifi_get_channel(&channel, &second);
    return channel;
}

static void move_mesh(const mesh_task_t* t) {
    ESP_LOGW(TAG, "Taking the mesh from channel %d to %d", current_channel(), t->channel);
    esp_err_t err = esp_mesh_switch_channel(t->bssid, t->channel, MOVE_BEACONS);
    if (err != ESP_OK) ESP_LOGE(TAG, "Channel switch failed: %s", esp_err_to_name(err));
    int64_t deadline = now_ms() + MOVE_TIMEOUT_MS;
    while (current_channel() != t->channel && now_ms() < deadline) vTaskDelay(pdMS_TO_TICKS(100));
}

static void connect_router(const mesh_task_t* t) {
    ESP_LOGW(TAG, "Connecting to router " MACSTR " on channel %d", MAC2STR(t->bssid), t->channel);
    mesh_router_t router;
    mesh_router_config(&router, t->bssid);
    wifi_config_t parent = {.sta = {.channel = t->channel, .bssid_set = true}};
    memcpy(parent.sta.ssid, router.ssid, sizeof(parent.sta.ssid));
    memcpy(parent.sta.password, router.password, sizeof(parent.sta.password));
    memcpy(parent.sta.bssid, t->bssid, sizeof(parent.sta.bssid));
    esp_err_t err = esp_mesh_set_router(&router);
    if (err == ESP_OK) err = esp_mesh_set_parent(&parent, NULL, MESH_ROOT, MESH_ROOT_LAYER);
    if (err != ESP_OK) ESP_LOGE(TAG, "Cannot connect to the router: %s", esp_err_to_name(err));
}

static void send_to_all(mesh_app_msg_t* msg) {
    static mesh_addr_t nodes[MAX_NODES];
    int count = 0;
    uint8_t self[6];
    esp_wifi_get_mac(WIFI_IF_STA, self);
    esp_mesh_get_routing_table(nodes, sizeof(nodes), &count);
    for (int i = 0; i < count; i++)
        if (memcmp(nodes[i].addr, self, 6)) mesh_queue_to_node(msg, TX_PRIO_NORMAL, &nodes[i]);
}

static void send_hint(const mesh_task_t* t) {
    mesh_app_msg_t msg = {
        .src_id = g_device_id,
        .msg_type = MSG_TYPE_CONFIG,
        .data_len = 3,
        .data = {CONFIG_CHANNEL_HINT, t->channel, t->online},
    };
    ESP_LOGI(TAG, "Telling %s about a better mesh on channel %d",
             agent.role == ROLE_MEMBER ? "the root" : "all nodes", t->channel);
    if (agent.role == ROLE_MEMBER) {
        mesh_queue_to_node(&msg, TX_PRIO_NORMAL, NULL);
        vTaskDelay(pdMS_TO_TICKS(300));  // this node may leave next
        return;
    }
    send_to_all(&msg);
}

/** @brief Tell the other nodes about access points that have led nowhere: a
 *         root all of its nodes, a member that joins its root. */
static void send_warning(void) {
    bool member = agent.role == ROLE_MEMBER;
    mesh_app_msg_t msg = {.src_id = g_device_id, .msg_type = MSG_TYPE_CONFIG, .data_len = 1};
    msg.data[0] = CONFIG_ROUTER_FAILED;
    int64_t now = now_ms();
    for (int i = 0; i < MESH_FAILED_MAX && i < ROUTER_REPORTS_MAX; i++) {
        const router_failed_t* f = &agent.failed[i];
        if (!f->nowhere || (member && !f->count)) continue;  // that one works only a root can tell
        int64_t age = now > f->at ? (now - f->at) / 1000 : 0;
        router_report_t report = {.count = f->count, .age = age < UINT16_MAX ? age : UINT16_MAX};
        memcpy(report.bssid, f->bssid, 6);
        memcpy(msg.data + msg.data_len, &report, sizeof(report));
        msg.data_len += sizeof(report);
        if (f->count)
            ESP_LOGW(TAG, "Telling %s that router " MACSTR " has led nowhere, %d time%s in a row",
                     member ? "the root" : "all nodes", MAC2STR(f->bssid), f->count, f->count == 1 ? "" : "s");
        else if (!member)
            ESP_LOGI(TAG, "Telling all nodes that router " MACSTR " works again", MAC2STR(f->bssid));
    }
    if (msg.data_len == 1) return;
    if (member) mesh_queue_to_node(&msg, TX_PRIO_NORMAL, NULL);
    else send_to_all(&msg);
}

static void execute(const mesh_task_t* t) {
    switch (t->act) {
        case MESH_DO_NOTHING: break;
        case MESH_DO_PROBE: survey_probe(); break;
        case MESH_DO_LISTEN: survey_listen(t->channel); break;
        case MESH_DO_SEARCH:
            ESP_LOGI(TAG, "Searching on channel %d", agent.channel);
            mesh_set_parent_limit(t->rssi);
            // Nodes take this over from their mesh; it rules out an election.
            esp_mesh_fix_root(agent.mode == MESH_FOLLOW);
            esp_mesh_set_self_organized(true, true);
            break;
        case MESH_DO_START: start_stack(t); break;
        case MESH_DO_TAKE_OVER:
            // The stack would now scan for the router without a pause, and its
            // nodes would lose it. As a fixed root it can also send meanwhile.
            if (agent.attached && agent.trial_until)
                ESP_LOGW(TAG, "Router " MACSTR " has failed before: the mesh stays offline until the server answers",
                         MAC2STR(agent.bssid));
            else if (agent.attached)
                ESP_LOGW(TAG, "No server through router " MACSTR ": the mesh goes on without it",
                         MAC2STR(agent.bssid));
            else
                ESP_LOGW(TAG, "No router: the mesh goes on without it");
            esp_mesh_set_self_organized(false, false);
            esp_mesh_fix_root(true);
            act_as_root();
            break;
        case MESH_DO_MOVE: move_mesh(t); break;
        case MESH_DO_CONNECT: connect_router(t); break;
        case MESH_DO_HAND_BACK:
            ESP_LOGW(TAG, "The mesh is online again");
            esp_mesh_fix_root(false);
            esp_mesh_set_self_organized(true, false);
            break;
        case MESH_DO_HINT: send_hint(t); break;
        case MESH_DO_SAVE: home_save(); break;
        case MESH_DO_WARN: send_warning(); break;
    }
}

static void handle_event(const link_event_t* ev) {
    int64_t now = now_ms();
    mesh_task_t task = {.act = MESH_DO_NOTHING};
    switch (ev->type) {
        case LINK_UP: {
            wifi_ap_record_t parent;
            if (esp_wifi_sta_get_ap_info(&parent) != ESP_OK) break;  // lost again, or the stack was restarted
            if (ev->flag) {
                // A session from before may seem to go on, through another
                // access point or none at all.
                sessions = g_mqtt_sessions;
                node_root_renew();
            }
            mesh_set_parent_limit(0);  // look for a good one if this one is lost
            task = mesh_agent_up(&agent, now, ev->channel, ev->flag ? NULL : root_addr, ev->addr);
            break;
        }
        case LINK_DOWN: task = mesh_agent_down(&agent, now, ev->flag); break;
        case LINK_FOUND: mesh_agent_found(&agent, now); break;
        case LINK_MOVED: mesh_agent_moved(&agent, now, ev->channel); break;
        case LINK_ROOT:
            memcpy(root_addr, ev->addr, 6);
            mesh_agent_root(&agent, root_addr);
            break;
        case LINK_RIVAL: {
            mesh_seen_t other = {.channel = ev->channel, .nodes = ev->nodes, .online = true};
            memcpy(other.root, ev->addr, 6);
            mesh_agent_rival(&agent, now, &other);
            break;
        }
        case LINK_HINT: mesh_agent_hint(&agent, now, ev->channel, ev->flag); break;
        case LINK_FAILED: mesh_agent_failed(&agent, now, ev->addr, ev->count, ev->age * 1000LL); break;
    }
    execute(&task);
}

/** @brief A node that misses the loss of its parent would never look for the
 *         mesh again, so do not rely on the event alone. */
static void check_link(void) {
    static int64_t lost_at;
    wifi_ap_record_t parent;
    if ((agent.role != ROLE_MEMBER && agent.role != ROLE_ROOT) || esp_wifi_sta_get_ap_info(&parent) == ESP_OK) {
        lost_at = 0;
    } else if (!lost_at) {
        lost_at = now_ms();
    } else if (now_ms() - lost_at > LINK_TIMEOUT_MS) {
        ESP_LOGW(TAG, "Not connected any more");
        const link_event_t ev = {.type = LINK_DOWN, .flag = esp_mesh_is_root()};
        lost_at = 0;
        handle_event(&ev);
    }
}

static void mesh_channel_task(void* arg) {
    link_event_t ev;
    bool busy = false;
    while (true) {
        bool event = xQueueReceive(events, &ev, busy ? 0 : pdMS_TO_TICKS(200)) == pdTRUE;
        xSemaphoreTake(control, portMAX_DELAY);
        if (event) {
            handle_event(&ev);
        } else {
            check_link();
            agent.has_routes = routes_available();
            if (agent.role == ROLE_MEMBER) {
                agent.mesh_is_offline = esp_mesh_is_root_fixed();
                uint8_t router[6] = {0};  // changes if the mesh moves to another one
                if (esp_mesh_get_router_bssid(router) == ESP_OK && mesh_addr_set(router)) memcpy(agent.bssid, router, 6);
            } else {
                agent.nodes = esp_mesh_get_total_node_num();
                // Not what the MQTT client believes after the router is gone,
                // nor a session from before the router connection.
                wifi_ap_record_t router;
                bool connected = esp_wifi_sta_get_ap_info(&router) == ESP_OK;
                agent.uplink = connected && g_mqtt_connected && g_mqtt_sessions != sessions;
                if (!connected) agent.attached = false;  // the event may have been missed
            }
            mesh_task_t task = mesh_agent_next(&agent, now_ms());
            execute(&task);
            busy = task.act != MESH_DO_NOTHING;
            // Back to normal after a survey in a working mesh.
            if (!busy && (agent.role == ROLE_MEMBER || agent.role == ROLE_ROOT) &&
                !esp_mesh_get_self_organized()) esp_mesh_set_self_organized(true, false);
        }
        xSemaphoreGive(control);
    }
}

// ====================
// Interface
// ====================

static void post(const link_event_t* ev) {
    if (!events) return;
    // Many nodes may send a hint or what they know about access points at
    // once; that must not displace what the stack reports. Both are repeated.
    if (ev->type >= LINK_RIVAL && uxQueueSpacesAvailable(events) <= EVENTS / 2) return;
    if (xQueueSend(events, ev, 0) != pdTRUE) ESP_LOGE(TAG, "Event queue is full");
}

void mesh_channel_event(int32_t id, const void* data) {
    link_event_t ev = {0};
    switch (id) {
        case MESH_EVENT_PARENT_CONNECTED: {
            const mesh_event_connected_t* c = data;
            ev.type = LINK_UP;
            ev.flag = esp_mesh_is_root();
            ev.channel = c->connected.channel;
            if (ev.flag) memcpy(ev.addr, c->connected.bssid, 6);
            else esp_mesh_get_router_bssid(ev.addr);
            break;
        }
        case MESH_EVENT_PARENT_DISCONNECTED: {
            // Reasons of the mesh itself mean that this root has to give way.
            int reason = ((const mesh_event_disconnected_t*)data)->reason;
            ev.type = LINK_DOWN;
            ev.flag = esp_mesh_is_root() && (reason < MESH_REASON_CYCLIC || reason >= WIFI_REASON_BEACON_TIMEOUT);
            break;
        }
        case MESH_EVENT_FIND_NETWORK: ev.type = LINK_FOUND; break;
        case MESH_EVENT_CHANNEL_SWITCH:
            ev.type = LINK_MOVED;
            ev.channel = ((const mesh_event_channel_switch_t*)data)->channel;
            ESP_LOGI(TAG, "The mesh moves to channel %d", ev.channel);
            break;
        case MESH_EVENT_ROOT_ADDRESS:
            ev.type = LINK_ROOT;
            memcpy(ev.addr, ((const mesh_event_root_address_t*)data)->addr, 6);
            break;
        default: return;
    }
    post(&ev);
}

void mesh_channel_hint(uint8_t channel, bool online) {
    link_event_t ev = {.type = LINK_HINT, .channel = channel, .flag = online};
    post(&ev);
}

void mesh_channel_failed(const char* data, size_t len) {
    for (size_t at = 1; at + sizeof(router_report_t) <= len; at += sizeof(router_report_t)) {
        router_report_t report;
        memcpy(&report, data + at, sizeof(report));
        link_event_t ev = {.type = LINK_FAILED, .count = report.count, .age = report.age};
        memcpy(ev.addr, report.bssid, 6);
        post(&ev);
    }
}

uint8_t mesh_channel_current(void) { return agent.channel; }

bool mesh_channel_working(void) {
    return agent.role == ROLE_MEMBER || agent.role == ROLE_ROOT || (agent.role == ROLE_OFFLINE && agent.nodes > 1);
}

const char* mesh_channel_topic(void) { return report_topic; }

void mesh_channel_report(void) {
    if (!g_mqtt_connected || agent.role != ROLE_ROOT) return;
    char report[96];
    snprintf(report, sizeof(report), "{\"root\":%" PRIu64 ",\"channel\":%d,\"weight\":%d}", g_device_id,
             agent.channel, mesh_agent_weight(&agent));
    esp_mqtt_client_publish(g_mqtt_client, report_topic, report, 0, 0, 0);
}

bool mesh_channel_rival(const char* topic, int topic_len, const char* data, int data_len) {
    if (topic_len != strlen(report_topic) || memcmp(topic, report_topic, topic_len)) return false;
    cJSON* json = cJSON_ParseWithLength(data, data_len);
    cJSON* root = cJSON_GetObjectItem(json, "root");
    cJSON* channel = cJSON_GetObjectItem(json, "channel");
    cJSON* weight = cJSON_GetObjectItem(json, "weight");
    if (cJSON_IsNumber(root) && cJSON_IsNumber(channel) && cJSON_IsNumber(weight) && root->valuedouble > 0 &&
        channel->valueint > 0 && channel->valueint <= MESH_CHANNELS && weight->valueint > 0 &&
        weight->valueint <= UINT16_MAX) {
        uint64_t id = root->valuedouble;
        link_event_t ev = {.type = LINK_RIVAL, .channel = channel->valueint, .nodes = weight->valueint};
        for (int i = 0; i < 6; i++) ev.addr[i] = id >> (40 - 8 * i);
        if (id != g_device_id) {
            ESP_LOGW(TAG, "Root %" PRIu64 " has another mesh on channel %d, weight %d, here %d", id, ev.channel,
                     ev.nodes, mesh_agent_weight(&agent));
            post(&ev);
        }
    }
    cJSON_Delete(json);
    return true;
}

void mesh_channel_start(void) {
    events = xQueueCreate(EVENTS, sizeof(link_event_t));
    control = xSemaphoreCreateMutex();
    configASSERT(events && control);

    // Roots recognise each other by the mesh ID, not by the broker they share.
    const uint8_t* id = (const uint8_t*)credentials_get()->mesh_id;
    snprintf(report_topic, sizeof(report_topic), "/switch/mesh/%02x%02x%02x%02x%02x%02x", id[0], id[1], id[2],
             id[3], id[4], id[5]);

    // The device ID is the softAP address, which is also the mesh's root address.
    for (int i = 0; i < 6; i++) agent.id[i] = g_device_id >> (40 - 8 * i);
    home_load();
    agent.has_routes = routes_available();
    mesh_task_t task = mesh_agent_boot(&agent, now_ms());
    execute(&task);
    configASSERT(xTaskCreate(mesh_channel_task, "mesh_channel", 5120, NULL, 4, NULL) == pdPASS);
}

void mesh_channel_stop(void) {
    if (control) xSemaphoreTake(control, pdMS_TO_TICKS(30000));
}
