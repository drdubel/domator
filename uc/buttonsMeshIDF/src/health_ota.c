/**
 * @file health_ota.c
 * @brief Device health monitoring and Over-The-Air (OTA) firmware update.
 *
 * Health monitoring:
 *  - health_monitor_task() runs every 5 seconds, logs warnings when free heap
 *    falls below LOW_HEAP_THRESHOLD or CRITICAL_HEAP_THRESHOLD, and increments
 *    the corresponding statistics counters.
 *
 * OTA update flow:
 *  1. Any node can request an OTA by setting g_ota_requested (via mesh message
 *     or MQTT command).  ota_task() monitors this flag.
 *  2. After a short countdown (OTA_COUNTDOWN_MS) to drain in-flight messages,
 *     mesh_disconnect_and_ota() is called.
 *  3. The mesh and WiFi stacks are torn down cleanly, the device reconnects as
 *     a plain STA, downloads the firmware via HTTPS OTA, and reboots.
 */

#include <inttypes.h>
#include <string.h>

#include "domator_mesh.h"
#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_https_ota.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_timer.h"
#include "nvs.h"

static const char* TAG = "HEALTH_OTA";

#define WIFI_CONNECTED_BIT BIT0
#define WIFI_FAIL_BIT BIT1
#define WIFI_MAX_RETRIES 5

#define NVS_OTA_NAMESPACE "ota_state"

static EventGroupHandle_t s_wifi_event_group = NULL;
static int s_retry_count = 0;

// ====================
// WiFi Event Handler (OTA)
// ====================

/**
 * @brief Handle WiFi and IP events used exclusively during OTA Wi-Fi setup.
 *        Retries connection up to WIFI_MAX_RETRIES times, then signals failure
 *        via the s_wifi_event_group event bits.
 */
static void wifi_event_handler(void* arg, esp_event_base_t event_base,
                               int32_t event_id, void* event_data) {
    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        ESP_LOGI(TAG, "STA started, connecting...");
        esp_wifi_connect();

    } else if (event_base == WIFI_EVENT &&
               event_id == WIFI_EVENT_STA_DISCONNECTED) {
        wifi_event_sta_disconnected_t* disc =
            (wifi_event_sta_disconnected_t*)event_data;
        ESP_LOGW(TAG, "Disconnected, reason: %d", disc->reason);
        if (s_retry_count < WIFI_MAX_RETRIES) {
            vTaskDelay(pdMS_TO_TICKS(1000));
            esp_wifi_connect();
            s_retry_count++;
            ESP_LOGI(TAG, "Retrying WiFi (%d/%d)...", s_retry_count,
                     WIFI_MAX_RETRIES);
        } else {
            xEventGroupSetBits(s_wifi_event_group, WIFI_FAIL_BIT);
        }

    } else if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t* event = (ip_event_got_ip_t*)event_data;
        ESP_LOGI(TAG, "Got IP: " IPSTR, IP2STR(&event->ip_info.ip));
        s_retry_count = 0;
        xEventGroupSetBits(s_wifi_event_group, WIFI_CONNECTED_BIT);
    }
}

// ====================
// New Firmware on Trial
// ====================

/*
 * A new image goes back to the previous one if it keeps restarting or does not
 * get into a working mesh. The bootloaders in use would start it for ever. A
 * failed download is no reason to go back: it says nothing about this image.
 */
#define TRIAL_STARTS 5
#define TRIAL_MS 900000  // at a stretch without a working mesh
#define PROOF_MS 120000  // at a stretch in one
#define NVS_TRIAL_KEY "trial"

static struct {
    uint8_t image[8];  // start of the SHA-256 of the image this is about
    uint8_t starts;
    uint8_t proven;
} s_trial;

static void trial_save(void) {
    nvs_handle_t handle;
    esp_err_t err = nvs_open(NVS_OTA_NAMESPACE, NVS_READWRITE, &handle);
    if (err == ESP_OK) {
        err = nvs_set_blob(handle, NVS_TRIAL_KEY, &s_trial, sizeof(s_trial));
        if (err == ESP_OK) err = nvs_commit(handle);
        nvs_close(handle);
    }
    if (err != ESP_OK) ESP_LOGE(TAG, "Cannot store the trial: %s", esp_err_to_name(err));
}

void firmware_trial_start(void) {
    nvs_handle_t handle;
    size_t size = sizeof(s_trial);
    if (nvs_open(NVS_OTA_NAMESPACE, NVS_READONLY, &handle) == ESP_OK) {
        nvs_get_blob(handle, NVS_TRIAL_KEY, &s_trial, &size);
        nvs_close(handle);
    }
    const uint8_t* image = esp_app_get_description()->app_elf_sha256;
    if (size != sizeof(s_trial) || memcmp(s_trial.image, image, sizeof(s_trial.image))) {
        memset(&s_trial, 0, sizeof(s_trial));
        memcpy(s_trial.image, image, sizeof(s_trial.image));
    }
    // Battery remotes start anew from every deep sleep.
    if (s_trial.proven || esp_reset_reason() == ESP_RST_DEEPSLEEP) return;
    if (s_trial.starts < TRIAL_STARTS) {
        s_trial.starts++;
        trial_save();
        ESP_LOGI(TAG, "New firmware on trial, start %d of %d", s_trial.starts, TRIAL_STARTS);
        return;
    }
    ESP_LOGE(TAG, "The new firmware does not work here, going back to the previous one");
    s_trial.starts = 0;  // if it is installed again, it gets another chance
    trial_save();
    esp_ota_mark_app_invalid_rollback_and_reboot();
    ESP_LOGW(TAG, "There is no previous firmware");
    firmware_trial_passed();
}

void firmware_trial_passed(void) {
    if (s_trial.proven) return;
    s_trial.proven = true;
    trial_save();
    ESP_LOGI(TAG, "The new firmware works");
}

void firmware_trial_check(bool mesh_works) {
    static bool worked;
    static int64_t since;  // the start, or when that changed
    if (s_trial.proven) return;
    int64_t now = esp_timer_get_time() / 1000;
    if (mesh_works != worked) {
        worked = mesh_works;
        since = now;
    }
    if (now - since < (worked ? PROOF_MS : TRIAL_MS)) return;
    if (worked) {
        firmware_trial_passed();
        return;
    }
    ESP_LOGE(TAG, "No working mesh in %d minutes with the new firmware", TRIAL_MS / 60000);
    s_trial.starts = TRIAL_STARTS;  // the next start goes back
    trial_save();
    esp_restart();
}

// ====================
// Mesh Teardown and OTA
// ====================

/**
 * @brief Stop the mesh stack, switch to plain STA mode, and perform HTTPS OTA.
 *
 * This function does not return on success (esp_restart() is called after a
 * successful flash).  On WiFi connection failure or OTA error, the device also
 * restarts to recover gracefully.
 *
 * @return Never returns on success.  Returns ESP_FAIL if WiFi setup fails
 *         before the restart call is reached.
 */
/**
 * @brief Attach the OTA download token to the outgoing HTTPS request.
 *
 * The image served by turbacz embeds the WiFi and MQTT credentials, so its
 * /firmware/<device>.bin route answers 401 to anonymous clients. This header
 * is what identifies us as one of the household's own devices.
 */
static esp_err_t ota_http_client_init_cb(esp_http_client_handle_t client) {
    const domator_credentials_t* creds = credentials_get();

    if (strlen(creds->ota_token) == 0) {
        ESP_LOGW(TAG,
                 "No OTA token provisioned; the backend will reject this "
                 "download with 401.");
        return ESP_OK;
    }

    return esp_http_client_set_header(client, "X-Firmware-Token",
                                      creds->ota_token);
}

esp_err_t mesh_disconnect_and_ota() {
    esp_err_t ret;

    ESP_LOGI(TAG, "Stopping mesh...");
    g_ota_in_progress = true;
    mesh_channel_stop();

    if (g_is_root) node_root_stop();

    if (g_node_type != NODE_TYPE_REMOTE_SWITCH) {
        esp_mesh_disconnect();
        vTaskDelay(pdMS_TO_TICKS(200));
        ret = esp_mesh_stop();
        if (ret != ESP_OK) {
            ESP_LOGE(TAG, "esp_mesh_stop failed: %s", esp_err_to_name(ret));
            return ret;
        }
        ESP_LOGI(TAG, "Mesh stopped.");
        vTaskDelay(pdMS_TO_TICKS(500));
    }

    ESP_LOGI(TAG, "Tearing down WiFi and mesh netifs...");

    ret = esp_wifi_stop();
    if (ret != ESP_OK) {
        ESP_LOGW(TAG, "esp_wifi_stop: %s", esp_err_to_name(ret));
    }
    vTaskDelay(pdMS_TO_TICKS(200));

    ret = esp_wifi_deinit();
    if (ret != ESP_OK) {
        ESP_LOGW(TAG, "esp_wifi_deinit: %s", esp_err_to_name(ret));
    }

    esp_netif_t* netif = esp_netif_next_unsafe(NULL);
    while (netif != NULL) {
        esp_netif_t* next = esp_netif_next_unsafe(netif);
        const char* key = esp_netif_get_ifkey(netif);
        if (strcmp(key, "lo") != 0) {
            ESP_LOGI(TAG, "Destroying netif: %s", key);
            esp_netif_destroy(netif);
        }
        netif = next;
    }

    vTaskDelay(pdMS_TO_TICKS(200));

    ESP_LOGI(TAG, "Re-initialising WiFi as plain STA...");

    esp_netif_t* sta_netif = esp_netif_create_default_wifi_sta();
    if (sta_netif == NULL) {
        ESP_LOGE(TAG, "Failed to create default WiFi STA netif");
        return ESP_FAIL;
    }

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ret = esp_wifi_init(&cfg);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "esp_wifi_init: %s", esp_err_to_name(ret));
        return ret;
    }

    s_wifi_event_group = xEventGroupCreate();
    s_retry_count = 0;

    esp_event_handler_instance_t instance_any_id;
    esp_event_handler_instance_t instance_got_ip;

    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL,
        &instance_any_id));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL,
        &instance_got_ip));

    wifi_config_t wifi_cfg = {
        .sta =
            {
                .threshold.authmode = WIFI_AUTH_WPA2_PSK,
                .pmf_cfg =
                    {
                        .capable = true,
                        .required = false,
                    },
            },
    };
    const domator_credentials_t* creds = credentials_get();

    strlcpy((char*)wifi_cfg.sta.ssid, creds->router_ssid,
            sizeof(wifi_cfg.sta.ssid));
    strlcpy((char*)wifi_cfg.sta.password, creds->router_pass,
            sizeof(wifi_cfg.sta.password));

    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi_cfg));
    ESP_ERROR_CHECK(esp_wifi_start());

    ESP_LOGI(TAG, "Waiting for WiFi connection to '%s'...",
             creds->router_ssid);
    EventBits_t bits = xEventGroupWaitBits(
        s_wifi_event_group, WIFI_CONNECTED_BIT | WIFI_FAIL_BIT, pdFALSE,
        pdFALSE, pdMS_TO_TICKS(30000));

    if (!(bits & WIFI_CONNECTED_BIT)) {
        ESP_LOGE(TAG, "Failed to connect to SSID: %s", creds->router_ssid);
        ret = ESP_FAIL;
        esp_restart();
    }

    if (strlen(creds->ota_url) == 0) {
        ESP_LOGE(TAG,
                 "No OTA URL provisioned; nothing to download. Write ota_url "
                 "into NVS (see provisioning/README.md).");
        return ESP_ERR_INVALID_STATE;
    }

    ESP_LOGI(TAG, "Starting OTA from: %s", creds->ota_url);

    esp_http_client_config_t http_cfg = {
        .url = creds->ota_url,
        .timeout_ms = 30000,
        .keep_alive_enable = true,
        .crt_bundle_attach = esp_crt_bundle_attach,
    };

    esp_https_ota_config_t ota_cfg = {
        .http_config = &http_cfg,
        .http_client_init_cb = ota_http_client_init_cb,
    };

    ret = esp_https_ota(&ota_cfg);
    if (ret == ESP_OK) {
        ESP_LOGI(TAG, "OTA complete! Rebooting...");
        esp_restart();
    } else {
        ESP_LOGE(TAG, "OTA failed: %s", esp_err_to_name(ret));
        ESP_LOGW(TAG, "Rebooting to retry OTA later...");
        esp_restart();
    }
}

/**
 * @brief FreeRTOS task: watch for g_ota_requested and trigger OTA after
 *        a countdown.
 */
void ota_task(void* arg) {
    uint32_t ota_countdown = 0;
    bool ota_countdown_active = false;

    while (1) {
        vTaskDelay(pdMS_TO_TICKS(1000));

        if (g_ota_in_progress) {
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }

        if (g_ota_requested) {
            g_ota_requested = false;

            ota_countdown_active = true;
        }

        if (!ota_countdown_active) {
            ota_countdown = esp_timer_get_time() / 1000;
            continue;
        } else if ((esp_timer_get_time() / 1000) - ota_countdown >=
                   OTA_COUNTDOWN_MS) {
            ota_countdown_active = false;
            ESP_LOGI(TAG, "OTA countdown complete, starting OTA...");
            mesh_disconnect_and_ota();
        }
    }
}

// ====================
// Health Monitoring
// ====================

/**
 * @brief FreeRTOS task: monitor free heap every 5 seconds and update
 *        low/critical heap statistics.
 */
void health_monitor_task(void* arg) {
    ESP_LOGI(TAG, "Health monitor task started");

    uint32_t last_low_heap_log = 0;
    uint32_t last_critical_heap_log = 0;

    while (1) {
        if (g_ota_in_progress) {
            vTaskDelay(pdMS_TO_TICKS(5000));
            continue;
        }

        vTaskDelay(pdMS_TO_TICKS(5000));
        firmware_trial_check(mesh_channel_working());

        uint32_t free_heap = esp_get_free_heap_size();
        uint32_t current_time = esp_timer_get_time() / 1000;

        if (free_heap < LOW_HEAP_THRESHOLD) {
            if (current_time - last_low_heap_log > 60000) {
                ESP_LOGW(TAG, "Low heap detected: %lu bytes free", free_heap);
                last_low_heap_log = current_time;

                if (xSemaphoreTake(g_stats_mutex, pdMS_TO_TICKS(100)) ==
                    pdTRUE) {
                    g_stats.low_heap_events++;
                    xSemaphoreGive(g_stats_mutex);
                }
            }
        }

        if (free_heap < CRITICAL_HEAP_THRESHOLD) {
            if (current_time - last_critical_heap_log > 60000) {
                ESP_LOGE(TAG, "CRITICAL heap level: %lu bytes free", free_heap);
                last_critical_heap_log = current_time;

                if (xSemaphoreTake(g_stats_mutex, pdMS_TO_TICKS(100)) ==
                    pdTRUE) {
                    g_stats.critical_heap_events++;
                    xSemaphoreGive(g_stats_mutex);
                }
            }
        }

        if (g_node_type == NODE_TYPE_RELAY_8 ||
            g_node_type == NODE_TYPE_RELAY_16) {
            relay_save_states_to_nvs();
        }
    }
}