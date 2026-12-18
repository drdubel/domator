/**
 * @file offline_routes.c
 * @brief Keeps a copy of the button routes on every node.
 *
 * Turbacz sends the routes to the root over MQTT. If the mesh starts without
 * a router or broker, any node may have to lead it, and buttons should work
 * all the same. So each node asks the root for the routes when it joins and
 * now and then, and stores them in flash when they have changed.
 */

#include "domator_mesh.h"
#include "nvs.h"
#include "route_cache.h"

static const char* TAG = "ROUTES";

#define ROUTES_KEY "routes"
#define PART_BYTES (MESH_MSG_DATA_SIZE - sizeof(routes_part_t))

static SemaphoreHandle_t lock;
static uint8_t* copy;
static size_t copy_len;
static uint32_t copy_version;
static volatile bool from_turbacz;  // this root's tables, since it started

/** @brief Take over @p buf, a valid copy on the heap. */
static void routes_replace(uint8_t* buf, size_t len, bool store) {
    uint32_t version = routes_version(buf, len);
    xSemaphoreTake(lock, portMAX_DELAY);
    bool changed = version != copy_version;
    free(copy);
    copy = buf;
    copy_len = len;
    copy_version = version;
    esp_err_t err = ESP_OK;
    nvs_handle_t h;
    if (store && changed && (err = nvs_open("domator", NVS_READWRITE, &h)) == ESP_OK) {
        err = nvs_set_blob(h, ROUTES_KEY, copy, copy_len);
        if (err == ESP_OK) err = nvs_commit(h);
        nvs_close(h);
    }
    xSemaphoreGive(lock);
    if (store && changed) ESP_LOGI(TAG, "Stored %u bytes of routes: %s", (unsigned)len, esp_err_to_name(err));
}

void routes_load(void) {
    lock = xSemaphoreCreateMutex();
    configASSERT(lock);
    nvs_handle_t h;
    size_t len = 0;
    if (nvs_open("domator", NVS_READONLY, &h) != ESP_OK) return;
    uint8_t* buf = NULL;
    if (nvs_get_blob(h, ROUTES_KEY, NULL, &len) == ESP_OK && len && len <= ROUTES_MAX_SIZE) buf = malloc(len);
    if (buf && nvs_get_blob(h, ROUTES_KEY, buf, &len) == ESP_OK && routes_valid(buf, len)) {
        routes_replace(buf, len, false);
        ESP_LOGI(TAG, "Loaded %u bytes of routes", (unsigned)len);
    } else {
        free(buf);
    }
    nvs_close(h);
}

bool routes_available(void) { return copy_len > 0; }

// ====================
// Root
// ====================

void routes_apply(void) {
    xSemaphoreTake(lock, portMAX_DELAY);
    if (copy) root_unpack_routes(copy, copy_len);
    xSemaphoreGive(lock);
}

void routes_received(void) { from_turbacz = true; }

void routes_released(void) { from_turbacz = false; }

void routes_refresh(void) {
    if (!from_turbacz) return;
    uint8_t* buf = malloc(ROUTES_MAX_SIZE);
    if (!buf) return;
    size_t len = root_pack_routes(buf, ROUTES_MAX_SIZE);
    if (!len || routes_version(buf, len) == copy_version) {
        free(buf);
        return;
    }
    uint8_t* fitted = realloc(buf, len);
    routes_replace(fitted ? fitted : buf, len, true);
}

void routes_answer(mesh_addr_t* node, const char* data) {
    routes_query_t query;
    memcpy(&query, data, sizeof(query));
    xSemaphoreTake(lock, portMAX_DELAY);
    // Without Turbacz this root cannot tell whose copy is newer.
    if (copy && query.version != copy_version && (from_turbacz || !query.version)) {
        for (size_t offset = 0; offset < copy_len; offset += PART_BYTES) {
            size_t len = copy_len - offset < PART_BYTES ? copy_len - offset : PART_BYTES;
            routes_part_t part = {CONFIG_ROUTES_PART, copy_version, copy_len, offset};
            mesh_app_msg_t msg = {.src_id = g_device_id, .msg_type = MSG_TYPE_CONFIG,
                                  .data_len = sizeof(part) + len};
            memcpy(msg.data, &part, sizeof(part));
            memcpy(msg.data + sizeof(part), copy + offset, len);
            if (!mesh_queue_to_node(&msg, TX_PRIO_NORMAL, node)) break;
        }
    }
    xSemaphoreGive(lock);
}

// ====================
// Other nodes
// ====================

void routes_ask(void) {
    routes_query_t query = {CONFIG_ROUTES_QUERY, copy_version};
    mesh_app_msg_t msg = {.src_id = g_device_id, .msg_type = MSG_TYPE_CONFIG, .data_len = sizeof(query)};
    memcpy(msg.data, &query, sizeof(query));
    mesh_queue_to_node(&msg, TX_PRIO_NORMAL, NULL);
}

/* Runs only in the mesh RX task. Parts come in order; if one is missing, the
 * next answer brings them all again. */
void routes_collect(const char* data, size_t len) {
    static uint8_t* buf;
    static uint32_t version;
    static size_t next, total;
    routes_part_t part;
    memcpy(&part, data, sizeof(part));
    len -= sizeof(part);
    if (part.total > ROUTES_MAX_SIZE) return;
    if (part.offset == 0) {
        free(buf);
        buf = malloc(part.total);
        version = part.version;
        total = part.total;
        next = 0;
    }
    if (!buf || part.version != version || part.total != total || part.offset != next) return;
    memcpy(buf + next, data + sizeof(part), len);  // mesh_config_valid() checked its end
    next += len;
    if (next < total) return;
    if (routes_version(buf, next) == version && routes_valid(buf, next)) {
        routes_replace(buf, next, true);
    } else {
        ESP_LOGW(TAG, "Dropped a damaged copy of the routes");
        free(buf);
    }
    buf = NULL;
}
