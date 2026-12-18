/**
 * @file mesh_init.c
 * @brief WiFi and ESP-MESH network initialisation.
 *
 * Handles:
 *  - WiFi driver bootstrap (AP+STA mode with power-save disabled).
 *  - ESP-MESH configuration: ID, router credentials, AP password, topology,
 *    root-election parameters, and layer limits.  mesh_channel.c decides on
 *    which channel the mesh runs and restarts it there.
 *  - MESH_EVENT and IP_EVENT handlers that manage root election, parent
 *    connection/disconnection, and MQTT/Telnet lifecycle.
 */

#include <stdlib.h>

#include "domator_mesh.h"
#include "mdns.h"

static const char* TAG = "MESH_INIT";

/** @brief Returns true when the station netif has an IP address. */
bool domator_mesh_is_wifi_connected(void) {
    esp_netif_t* netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (netif == NULL) return false;
    return esp_netif_is_netif_up(netif);
}

// ====================
// IP Event Handler
// ====================

/**
 * @brief Handle IP_EVENT_STA_GOT_IP: start MQTT and Telnet when this node
 *        has been elected root and has an IP address.  Non-root nodes ignore
 *        this event.
 */
static void ip_event_handler(void* arg, esp_event_base_t event_base,
                             int32_t event_id, void* event_data) {
    if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t* event = (ip_event_got_ip_t*)event_data;
        ESP_LOGI(TAG, "Got IP: " IPSTR, IP2STR(&event->ip_info.ip));

        if (esp_mesh_is_root()) {
            ESP_LOGI(TAG, "This node IS root, initializing MQTT");
            g_is_root = true;
            g_mesh_layer = 1;

            extern esp_mqtt_client_handle_t g_mqtt_client;
            if (g_mqtt_client == NULL) {
                mqtt_init();
            } else {
                // Connected to the router again: no need to wait for the
                // client's reconnect timeout.
                esp_mqtt_client_reconnect(g_mqtt_client);
            }

            telnet_start();
        } else {
            ESP_LOGI(TAG, "Got IP but not root (layer %d), skipping MQTT init",
                     g_mesh_layer);
        }
    }
}

// ====================
// Mesh Event Handler
// ====================

/**
 * @brief Tell the root which type of device this is, so that it can populate
 *        its node registry.  A root registers itself the same way.
 */
void mesh_announce_self(void) {
    mesh_app_msg_t* msg = calloc(1, sizeof(mesh_app_msg_t));
    if (!msg) {
        ESP_LOGW(TAG, "Failed to allocate msg for parent connected event");
        return;
    }
    msg->src_id = g_device_id;
    msg->msg_type = MSG_TYPE_TYPE_INFO;
    char type_str = DEVICE_TYPE_SWITCH;
    if (g_node_type == NODE_TYPE_RELAY_8 || g_node_type == NODE_TYPE_RELAY_16) {
        type_str = DEVICE_TYPE_RELAY;
    }

    msg->data_len = 1;
    msg->data[0] = type_str;
    mesh_queue_to_node(msg, TX_PRIO_NORMAL, NULL);
    free(msg);
}

/**
 * @brief Handle MESH_EVENT_* events: track mesh start/stop, parent
 *        connect/disconnect, root role changes, and child notifications.
 *        On parent connect, the node announces itself to the root.
 */
static void mesh_event_handler(void* arg, esp_event_base_t event_base,
                               int32_t event_id, void* event_data) {
    mesh_channel_event(event_id, event_data);
    switch (event_id) {
        case MESH_EVENT_STARTED:
            ESP_LOGI(TAG, "Mesh started");
            g_mesh_started = true;
            break;

        case MESH_EVENT_STOPPED:
            ESP_LOGI(TAG, "Mesh stopped");
            g_mesh_started = false;
            g_mesh_connected = false;
            break;

        case MESH_EVENT_PARENT_CONNECTED: {
            mesh_event_connected_t* connected =
                (mesh_event_connected_t*)event_data;
            ESP_LOGI(TAG, "Parent connected, layer:%d", connected->self_layer);
            g_mesh_connected = true;
            g_mesh_layer = connected->self_layer;

            if (esp_mesh_is_root()) {
                ESP_LOGI(TAG, "*** I AM ROOT ***");
                node_root_start();  // before the RX task acts as root
                g_is_root = true;
                esp_netif_dhcpc_start(
                    esp_netif_get_handle_from_ifkey("WIFI_STA_DEF"));
            } else {
                ESP_LOGI(TAG, "Not root (layer %d), ensuring MQTT is stopped",
                         g_mesh_layer);
                g_is_root = false;
                node_root_stop();
                uint8_t parent_mac[6];
                memcpy(parent_mac, connected->connected.bssid, 6);
                g_parent_id = ((uint64_t)parent_mac[0] << 40) |
                              ((uint64_t)parent_mac[1] << 32) |
                              ((uint64_t)parent_mac[2] << 24) |
                              ((uint64_t)parent_mac[3] << 16) |
                              ((uint64_t)parent_mac[4] << 8) | parent_mac[5];
                ESP_LOGI(TAG, "Parent ID: %" PRIu64, g_parent_id);
            }

            mesh_announce_self();

            ESP_LOGI(TAG,
                     "Parent connected - Layer: %d, Mesh connected, status "
                     "reports will be sent to root",
                     g_mesh_layer);
            break;
        }

        case MESH_EVENT_PARENT_DISCONNECTED:
            mesh_event_disconnected_t* disconnected =
                (mesh_event_disconnected_t*)event_data;
            // A root that loses the router still has its mesh.
            if (!esp_mesh_is_root()) g_mesh_connected = false;

            ESP_LOGW(TAG, "Parent disconnected - Reason: %d",
                     disconnected->reason);

            g_parent_id = 0;

            if (g_stats_mutex &&
                xSemaphoreTake(g_stats_mutex, pdMS_TO_TICKS(100)) == pdTRUE) {
                g_stats.mesh_disconnects++;
                xSemaphoreGive(g_stats_mutex);
            }
            break;

        case MESH_EVENT_TODS_STATE: {
            mesh_event_toDS_state_t* state =
                (mesh_event_toDS_state_t*)event_data;
            ESP_LOGI(TAG, "toDS state: %d", *state);
            break;
        }

        case MESH_EVENT_ROOT_SWITCH_REQ:
            ESP_LOGI(TAG, "Root switch requested");
            break;

        case MESH_EVENT_ROOT_SWITCH_ACK:
            ESP_LOGI(TAG, "Root switched, am I root? %s",
                     esp_mesh_is_root() ? "YES" : "NO");
            if (esp_mesh_is_root()) {
                node_root_start();
                g_is_root = true;
            } else {
                node_root_stop();
            }
            break;

        case MESH_EVENT_CHILD_CONNECTED: {
            mesh_event_child_connected_t* child =
                (mesh_event_child_connected_t*)event_data;
            ESP_LOGI(TAG, "Child connected: " MACSTR, MAC2STR(child->mac));
            break;
        }

        case MESH_EVENT_CHILD_DISCONNECTED: {
            mesh_event_child_disconnected_t* child =
                (mesh_event_child_disconnected_t*)event_data;
            ESP_LOGW(TAG, "Child disconnected: " MACSTR, MAC2STR(child->mac));
            break;
        }

        default:
            ESP_LOGD(TAG, "Mesh event: %" PRId32, event_id);
            break;
    }
}

// ====================
// Network Initialisation
// ====================

#define PARENT_GOOD_RSSI -50
#define PARENT_MARGIN 5  // between two beacons of the same node

/*
 * The stack starts over with strong parents only and lowers its limit by 5 dB
 * after every 5 scans in which it hears the mesh. For a weak mesh that takes
 * half a minute or more, unless it is told what to expect.
 */
esp_err_t mesh_set_parent_limit(int8_t rssi) {
    mesh_switch_parent_t paras = {0};
    esp_mesh_get_switch_parent_paras(&paras);
    paras.duration_ms = 10000;
    paras.cnx_rssi = -55;
    paras.select_rssi = PARENT_GOOD_RSSI;
    if (rssi && rssi - PARENT_MARGIN < PARENT_GOOD_RSSI) paras.select_rssi = rssi - PARENT_MARGIN;
    paras.switch_rssi = -55;
    paras.backoff_rssi = -70;
    return esp_mesh_set_switch_parent_paras(&paras);
}

/** @brief Set every option; stopping the stack forgets them. */
static esp_err_t mesh_stack_configure(uint8_t channel, const uint8_t bssid[6],
                                      mesh_mode_t mode, int8_t rssi) {
    esp_err_t err = ESP_OK;
    const domator_credentials_t* creds = credentials_get();
    mesh_cfg_t cfg = MESH_INIT_CONFIG_DEFAULT();
    memcpy(&cfg.mesh_id, creds->mesh_id, DOMATOR_MESH_ID_LEN);

    // Not 0 and no allow_channel_switch: with either, every node picks an
    // access point by itself, and the mesh splits between them.
    cfg.channel = channel;

    if (mode == MESH_NORMAL || mode == MESH_QUIET) {
        mesh_router_config(&cfg.router, bssid);
    } else {
        // Without these two, the stack insists on a router.
        if (mode == MESH_LEAD) err = esp_mesh_set_type(MESH_ROOT);
        if (err == ESP_OK) err = esp_mesh_fix_root(true);
        if (err != ESP_OK) return err;
    }

    cfg.mesh_ap.max_connection = 6;

    size_t ap_pass_len = strlen(creds->mesh_ap_pass);
    if (ap_pass_len > sizeof(cfg.mesh_ap.password)) {
        ap_pass_len = sizeof(cfg.mesh_ap.password);
    }
    memcpy(cfg.mesh_ap.password, creds->mesh_ap_pass, ap_pass_len);

    err = esp_mesh_set_config(&cfg);
    if (err == ESP_OK && mode != MESH_LEAD) {
        bool search = mode != MESH_QUIET;
        err = esp_mesh_set_self_organized(search, search);
    }
    if (err == ESP_OK) err = mesh_set_parent_limit(rssi);
    if (err == ESP_OK) err = esp_mesh_set_max_layer(MESH_LAYERS);
    if (err == ESP_OK) err = esp_mesh_set_vote_percentage(0.6);
    if (err == ESP_OK) err = esp_mesh_set_topology(MESH_TOPO_TREE);
    if (err == ESP_OK) err = esp_mesh_set_root_healing_delay(10000);
    return err;
}

/**
 * @brief Start the mesh stack, which must be stopped, on one channel.
 *
 * @param bssid Access point to use, or zeros for any with the router's SSID.
 *              The SSID may be hidden; a node that joined a mesh before it
 *              probed for the router recognises it only by this address.
 * @param rssi  Signal of the mesh to join, or 0 if unknown.
 */
esp_err_t mesh_stack_start(uint8_t channel, const uint8_t bssid[6],
                           mesh_mode_t mode, int8_t rssi) {
    esp_err_t err = esp_mesh_init();
    if (err == ESP_OK) err = mesh_stack_configure(channel, bssid, mode, rssi);
    if (err == ESP_OK) err = esp_mesh_start();
    if (err != ESP_OK) esp_mesh_deinit();  // ready for another attempt
    return err;
}

/** @brief Fill in the router's credentials and, if known, its address. */
void mesh_router_config(mesh_router_t* router, const uint8_t bssid[6]) {
    const domator_credentials_t* creds = credentials_get();
    memset(router, 0, sizeof(*router));

    size_t ssid_len = strlen(creds->router_ssid);
    if (ssid_len > sizeof(router->ssid)) ssid_len = sizeof(router->ssid);
    router->ssid_len = ssid_len;
    memcpy(router->ssid, creds->router_ssid, ssid_len);

    size_t pass_len = strlen(creds->router_pass);
    if (pass_len > sizeof(router->password)) pass_len = sizeof(router->password);
    memcpy(router->password, creds->router_pass, pass_len);

    memcpy(router->bssid, bssid, sizeof(router->bssid));
    router->allow_router_switch = true;  // if that access point is gone
}

/**
 * @brief Initialise WiFi and the ESP-MESH stack.
 *
 * Steps:
 *  1. Create the default netifs and start WiFi in AP+STA mode.
 *  2. Register event handlers.
 *  3. Hand over to mesh_channel.c, which starts the mesh on the channel where
 *     it last worked.  Root election happens asynchronously.
 */
void mesh_network_init(void) {
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());

    esp_netif_create_default_wifi_sta();
    esp_netif_create_default_wifi_ap();

    wifi_init_config_t wifi_cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&wifi_cfg));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_FLASH));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_APSTA));
    ESP_ERROR_CHECK(esp_wifi_start());

    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    remote_gateway_init();

    ESP_ERROR_CHECK(esp_event_handler_register(MESH_EVENT, ESP_EVENT_ANY_ID,
                                               &mesh_event_handler, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP,
                                               &ip_event_handler, NULL));

    mesh_channel_start();

    ESP_LOGI(TAG, "Mesh initialized, waiting for root election...");
}
