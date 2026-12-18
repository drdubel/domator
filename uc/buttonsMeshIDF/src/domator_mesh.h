#pragma once

/**
 * @file domator_mesh.h
 * @brief Shared types, constants, globals, and function declarations for
 *        the Domator ESP-MESH firmware.
 *
 * This header is included by every compilation unit. It defines:
 *  - Timing and size constants for buttons, LEDs, mesh, and health checks.
 *  - GPIO mappings for all supported hardware boards.
 *  - Wire-level message type codes used between mesh nodes.
 *  - All shared data structures (messages, routing tables, peer health, etc.).
 *  - extern declarations for every global variable.
 *  - Forward declarations for all public functions grouped by source file.
 */

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#include "credentials.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_mesh.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mqtt_client.h"
#include "nvs_flash.h"

// Firmware build timestamp (used in MQTT status messages)
#define FW_BUILD_TIME __DATE__ " " __TIME__

// Constants for timing, sizes, and limits

#define STATUS_REPORT_INTERVAL_MS 15000
#define ROUTES_ASK_INTERVAL_MS 300000    // 5 minutes
#define BUTTON_POLL_INTERVAL_MS 20
#define BUTTON_DEBOUNCE_MS 50
#define BUTTON_PRESS_TIME_MS 250
#define LED_UPDATE_INTERVAL_MS 100
#define LED_FLASH_DURATION_MS 50
#define LONG_PRESS_THRESHOLD_MS 500
#define ROOT_LOSS_RESET_TIMEOUT_MS 300000    // 5 minutes
#define PEER_HEALTH_CHECK_INTERVAL_MS 30000  // 30 seconds
#define OTA_COUNTDOWN_MS 5000
#define PING_PONG_NUMBER 2
#define BUTTON_PRESS_OTA_THRESHOLD_MS 4000
#define BUTTON_PRESS_OTA_INTERVAL_MS 150

#ifdef CONFIG_IDF_TARGET_ESP32C6
#define NUM_BUTTONS 4
#else
#define NUM_BUTTONS 7
#endif
#define MAX_QUEUE_SIZE 30
#define MESH_TX_QUEUE_SIZE 20
#define LOW_HEAP_THRESHOLD 40000
#define CRITICAL_HEAP_THRESHOLD 20000
#define MAX_NODES 64
#define MAX_ROUTES_PER_BUTTON 10
#define MAX_BUTTONS_EXTENDED 24
#define MAX_BUTTONS 8
#define ROUTING_MUTEX_TIMEOUT_MS 200
#define STATS_MUTEX_TIMEOUT_MS 10

// Beetle ESP32-C6 exposes GPIO4..7 in the RTC domain. GPIO0 is battery ADC.
#ifdef CONFIG_IDF_TARGET_ESP32C6
#define BUTTON_GPIO_0 4
#define BUTTON_GPIO_1 5
#define BUTTON_GPIO_2 6
#define BUTTON_GPIO_3 7
#define LED_GPIO 15
#define REMOTE_LED_ON_LEVEL 1
#define REMOTE_LED_OFF_LEVEL 0
#else
// GPIO pin definitions for ESP32-C3 switch board
#define BUTTON_GPIO_0 0
#define BUTTON_GPIO_1 1
#define BUTTON_GPIO_2 3
#define BUTTON_GPIO_3 4
#define BUTTON_GPIO_4 5
#define BUTTON_GPIO_5 6
#define BUTTON_GPIO_6 7
#define LED_GPIO 8
#define REMOTE_LED_ON_LEVEL 0
#define REMOTE_LED_OFF_LEVEL 1
#endif

// Waveshare HMMD mmWave sensor on an ESP32-C3 SuperMini (switch_role=presence).
// Neither pin is a switch input, so a sensor that is provisioned as a switch
// does not read the radar's data as button presses. The board's TX pin is not
// used: it carries the boot log on every start, and a radar that receives it
// can ignore commands until it is powered off.
// The indicator is the SuperMini's active-low blue LED on LED_GPIO.
#define PRESENCE_RADAR_RX_GPIO 20  // sensor TX, board pin RX
#define PRESENCE_RADAR_TX_GPIO 10  // sensor RX, board pin 10

// GPIO pin definitions for 8-relay board
#define RELAY_8_PIN_0 32
#define RELAY_8_PIN_1 33
#define RELAY_8_PIN_2 25
#define RELAY_8_PIN_3 26
#define RELAY_8_PIN_4 27
#define RELAY_8_PIN_5 14
#define RELAY_8_PIN_6 12
#define RELAY_8_PIN_7 13
#define RELAY_8_STATUS_LED 23

// GPIO pin definitions for 8-relay board buttons
#define RELAY_8_BUTTON_0 16
#define RELAY_8_BUTTON_1 17
#define RELAY_8_BUTTON_2 18
#define RELAY_8_BUTTON_3 19
#define RELAY_8_BUTTON_4 21
#define RELAY_8_BUTTON_5 22
#define RELAY_8_BUTTON_6 34
#define RELAY_8_BUTTON_7 35

// GPIO pin definitions for 16-relay shift register board
#define RELAY_16_PIN_DATA 14   // SER
#define RELAY_16_PIN_CLOCK 13  // SRCLK
#define RELAY_16_PIN_LATCH 12  // RCLK
#define RELAY_16_PIN_OE 5      // Output Enable (active LOW)

// Relay board types
#define MAX_RELAYS_8 8
#define MAX_RELAYS_16 16
#define NUM_RELAY_BUTTONS 8

#include "mesh_agent.h"
#include "mesh_protocol.h"
#include "relay_group.h"

/** @brief Node role/type in the mesh network. */
typedef enum {
    NODE_TYPE_UNKNOWN = 0,
    NODE_TYPE_ROOT,
    NODE_TYPE_SWITCH_C3,
    NODE_TYPE_RELAY_8,
    NODE_TYPE_RELAY_16,
    NODE_TYPE_REMOTE_SWITCH,
    NODE_TYPE_PRESENCE,
} node_type_t;

/** @brief Button routing types, as pushed by Turbacz in "button_types". */
enum {
    BUTTON_TYPE_MOMENTARY = 0,  // toggle outputs on release
    BUTTON_TYPE_STATEFUL = 1,   // outputs take the inverse of the input level
    BUTTON_TYPE_FOLLOW = 2,     // outputs take the input level (presence)
    BUTTON_TYPE_ON_ONLY = 3,    // input high turns outputs on
    BUTTON_TYPE_OFF_ONLY = 4,   // input low turns outputs off
};

/** @brief Hardware board variant. */
typedef enum { BOARD_TYPE_8_RELAY = 0, BOARD_TYPE_16_RELAY } board_type_t;

/** @brief Message transmission priority. */
typedef enum { TX_PRIO_NORMAL = 0, TX_PRIO_HIGH } tx_priority_t;

/** @brief Runtime counters for this device. */
typedef struct {
    uint32_t button_presses;
    uint32_t mesh_send_failed;
    uint32_t mesh_send_success;
    uint32_t mqtt_dropped;
    uint32_t low_heap_events;
    uint32_t critical_heap_events;
    uint32_t mesh_disconnects;
} device_stats_t;

/** @brief Debounce and timing state for a single button. */
typedef struct {
    int last_state;
    uint32_t last_bounce_time;
    uint32_t press_start_time;
    uint32_t last_release_time;
} button_state_t;

/** @brief RGB colour triplet for the NeoPixel status LED. */
typedef struct {
    uint8_t r;
    uint8_t g;
    uint8_t b;
} led_color_t;

/** @brief All routing targets for a single button. */
typedef struct {
    route_target_t* targets;
    uint8_t num_targets;
} button_route_t;

/** @brief Full routing configuration for one device (all buttons). */
typedef struct {
    button_route_t buttons[MAX_BUTTONS_EXTENDED];
    uint64_t device_id;
} device_connections_t;

/** @brief Per-device button type configuration (toggle=0, stateful=1 per slot).
 */
typedef struct {
    uint64_t device_id;
    uint8_t types[MAX_BUTTONS];
} button_types_t;

/** @brief Runtime health record for a peer node. */
typedef struct {
    uint64_t device_id;
    mesh_addr_t mac_addr;
    uint64_t last_seen;
    uint32_t disconnect_count;
    int8_t last_rssi;
    bool is_alive;
} peer_health_t;

// ====================
// Global Variables (extern)
// ====================

// Device info
extern uint64_t g_device_id;
extern uint64_t g_firmware_timestamp;
extern node_type_t g_node_type;
extern device_stats_t g_stats;

// Mesh state
extern volatile bool g_mesh_connected;
extern volatile bool g_mesh_started;
extern volatile bool g_is_root;
extern volatile int g_mesh_layer;
extern uint64_t g_parent_id;

// MQTT (root only)
extern esp_mqtt_client_handle_t g_mqtt_client;
extern volatile bool g_mqtt_connected;
extern volatile uint32_t g_mqtt_sessions;  // MQTT_EVENT_CONNECTED so far

// Routing configuration (root only)
extern device_connections_t g_connections[MAX_NODES];
extern uint8_t g_num_devices;
extern button_types_t g_button_types[MAX_NODES];
extern SemaphoreHandle_t g_connections_mutex;
extern SemaphoreHandle_t g_button_types_mutex;

// Button state (switch nodes)
extern button_state_t g_button_states[NUM_BUTTONS];
extern const int g_button_pins[NUM_BUTTONS];
extern uint32_t g_last_root_contact;

// Relay state (relay nodes)
extern board_type_t g_board_type;
extern uint16_t g_relay_outputs;
extern button_state_t g_relay_button_states[NUM_RELAY_BUTTONS];
extern const int g_relay_8_pins[MAX_RELAYS_8];
extern const int g_relay_button_pins[NUM_RELAY_BUTTONS];
extern SemaphoreHandle_t g_relay_mutex;
extern peer_health_t g_peer_health[MAX_NODES];
extern uint8_t g_peer_count;

// Queues and mutexes
extern QueueHandle_t g_mesh_tx_queue;
extern SemaphoreHandle_t g_stats_mutex;

// Task handles
extern TaskHandle_t button_task_handle;
extern TaskHandle_t telnet_task_handle;

// OTA flag
extern volatile bool g_ota_in_progress;
extern volatile bool g_ota_requested;

// Broadcast address for mesh messages
extern mesh_addr_t g_broadcast_addr;

// ====================
// Function Declarations: mesh_init.c
// ====================

/** @brief Initialise WiFi, the ESP-MESH stack, and register all event handlers.
 */
void mesh_network_init(void);

/** @brief Start the stopped mesh stack on @p channel, see mesh_agent.h. */
esp_err_t mesh_stack_start(uint8_t channel, const uint8_t bssid[6],
                           mesh_mode_t mode, int8_t rssi);

/** @brief Accept even weak parents at once if the mesh has been heard with
 *         @p rssi; 0 to start with strong ones only. */
esp_err_t mesh_set_parent_limit(int8_t rssi);

/** @brief Router credentials for the mesh stack; @p bssid may be zeros. */
void mesh_router_config(mesh_router_t* router, const uint8_t bssid[6]);

/** @brief Send this node's device type to the root. */
void mesh_announce_self(void);

// ====================
// Function Declarations: mesh_channel.c
// ====================

/** @brief Start the mesh and the task that keeps it on the right channel. */
void mesh_channel_start(void);

/** @brief Leave the mesh stack to the caller for good, e.g. for an update. */
void mesh_channel_stop(void);

/** @brief The channel this node's mesh is on. The radio may be elsewhere for a
 *         moment while it looks for the router. */
uint8_t mesh_channel_current(void);

/** @brief Whether this node is in a mesh, with a router or other nodes. */
bool mesh_channel_working(void);

/** @brief Pass on a MESH_EVENT_*. */
void mesh_channel_event(int32_t id, const void* data);

/** @brief A node or the root knows a better mesh on @p channel. */
void mesh_channel_hint(uint8_t channel, bool online);

/** @brief A CONFIG_ROUTER_FAILED message: access points that have led a root
 *         nowhere, from the root or from a node that has joined it. */
void mesh_channel_failed(const char* data, size_t len);

/** @brief Root: tell other roots with our mesh ID about this mesh. */
void mesh_channel_report(void);

/** @brief MQTT topic of these reports. */
const char* mesh_channel_topic(void);

/** @brief Handle such a report. @return false if it is another topic. */
bool mesh_channel_rival(const char* topic, int topic_len, const char* data,
                        int data_len);

// ====================
// Function Declarations: offline_routes.c
// ====================

/** @brief Load this node's copy of the button routes from flash. */
void routes_load(void);

/** @brief Whether this node has a copy of the button routes. */
bool routes_available(void);

/** @brief Root: fill the routing tables from the copy if they are empty. */
void routes_apply(void);

/** @brief Root: Turbacz has sent the routing tables. */
void routes_received(void);

/** @brief This node is not root any more. */
void routes_released(void);

/** @brief Root: update the copy if the tables have changed. */
void routes_refresh(void);

/** @brief Root: answer a node's CONFIG_ROUTES_QUERY. */
void routes_answer(mesh_addr_t* node, const char* data);

/** @brief Ask the root for the routes, unless this node's copy is current. */
void routes_ask(void);

/** @brief Handle a CONFIG_ROUTES_PART. */
void routes_collect(const char* data, size_t len);

void mesh_tx_init(void);
void remote_switch_run(void);
void remote_switch_led_init(void);
void remote_gateway_load(void);
void remote_gateway_init(void);
bool remote_gateway_enabled(void);
bool remote_gateway_command(const char* data, size_t len);
void remote_gateway_mesh_receive(mesh_app_msg_t* msg);
void remote_root_receive(mesh_addr_t* from, mesh_app_msg_t* msg);
bool remote_wrap_command(uint64_t device_id, mesh_app_msg_t* msg);
esp_err_t mesh_disconnect_and_ota(void);

/** @brief Returns true when the station netif has an IP address. */
bool domator_mesh_is_wifi_connected(void);

/**
 * @brief Stop the mesh stack and connect directly to the router as a plain STA.
 * @param timeout_ms Maximum time in milliseconds to wait for an IP address.
 * @return true on successful connection, false on timeout.
 */
bool mesh_stop_and_connect_sta(uint32_t timeout_ms);

// ====================
// Function Declarations: node_switch.c
// ====================

/** @brief Configure all button GPIOs and install ISR service. */
void button_init(void);

/**
 * @brief FreeRTOS task: handles debounced button events and forwards state
 *        changes to the root node via the mesh TX queue.
 */
void button_task(void* arg);

/** @brief Initialise the NeoPixel LED strip (RMT backend). */
void led_init(void);

/**
 * @brief FreeRTOS task: updates the status LED colour based on mesh state
 *        and handles short flash requests.
 */
void led_task(void* arg);

/**
 * @brief Set the NeoPixel LED to an RGB colour at ~2 % brightness.
 * @param r Red component (0-255).
 * @param g Green component (0-255).
 * @param b Blue component (0-255).
 */
void led_set_color(uint8_t r, uint8_t g, uint8_t b);

/** @brief Trigger a short cyan LED flash to acknowledge a button press. */
void led_flash_cyan(void);

// ====================
// Function Declarations: node_presence.c
// ====================

/** @brief Configure the radar UART, indicator LED and command queue. */
void presence_init(void);

/**
 * @brief FreeRTOS task: configures the HMMD radar, sends presence changes to
 *        the root as button events and serves configuration commands.
 */
void presence_task(void* arg);

/**
 * @brief Queue a JSON radar command ({"radar": ...}) for the presence task.
 * @return true if the payload was a radar command for this node (consumed,
 *         even when invalid), false if another handler should process it.
 */
bool presence_handle_command(const char* data, size_t len);

/** @brief Add presence, distance and radar health to a status report. */
struct cJSON;
void presence_add_status(struct cJSON* json);

// ====================
// Function Declarations: mesh_comm.c
// ====================

/**
 * @brief FreeRTOS task: receives incoming mesh packets and dispatches them
 *        to the appropriate handler (root or leaf).
 */
void mesh_rx_task(void* arg);

/**
 * @brief FreeRTOS task: drains the internal TX queue and sends each packet
 *        to its destination via the mesh stack.
 */
void mesh_tx_task(void* arg);

/**
 * @brief Enqueue a mesh application message for transmission.
 * @param msg  Pointer to the message to send (copied internally).
 * @param prio Transmission priority (normal or high).
 * @param dest Destination mesh address, or NULL to send to the root node.
 * @return true if queued successfully, false otherwise.
 */
bool mesh_queue_to_node(mesh_app_msg_t* msg, tx_priority_t prio,
                        mesh_addr_t* dest);

/**
 * @brief FreeRTOS task: periodically publishes a device status report.
 *        Root nodes publish to MQTT; leaf nodes send a JSON status message
 *        over the mesh toward the root.
 */
void status_report_task(void* arg);

// ====================
// Function Declarations: node_root.c
// ====================

/**
 * @brief Dispatch an incoming mesh message received while this node is root.
 * @param from Mesh address of the sender.
 * @param msg  Pointer to the decoded application message.
 */
void root_handle_mesh_message(mesh_addr_t* from, mesh_app_msg_t* msg);

/** @brief Register an authenticated battery remote reached via @p gateway. */
void root_register_remote(uint64_t device_id, mesh_addr_t* gateway);

/** @brief Initialise root-only resources (node registry mutex, etc.). */
void node_root_start(void);
bool node_root_ready(void);

/** @brief Write the routing tables in the form of route_cache.h.
 *  @return Size in bytes, or 0 if there are none or they do not fit. */
size_t root_pack_routes(uint8_t* buf, size_t size);

/** @brief Fill the routing tables from such a copy, if they are empty. */
void root_unpack_routes(const uint8_t* buf, size_t len);

/** @brief Initialise and start the MQTT client (root node only). */
void mqtt_init(void);

/** @brief Stop the MQTT client and release all root-specific resources. */
void node_root_stop(void);

/** @brief The root has connected to the router again: end the MQTT session, so
 *         that the next one shows whether this connection reaches the broker. */
void node_root_renew(void);

/** @brief Build and publish a JSON status report for the root node to MQTT. */
void root_publish_status(void);

// ====================
// Function Declarations: node_relay.c
// ====================

/** @brief Persist the current relay output bitmask to NVS flash. */
void relay_save_states_to_nvs(void);

/** @brief Log the detected board type and relay count. */
void relay_board_detect(void);

/**
 * @brief Configure all relay output GPIOs (or shift-register pins) and
 *        restore the last saved state from NVS.
 */
void relay_init(void);

/**
 * @brief Set a single relay output.
 * @param index Zero-based relay index.
 * @param state true = ON, false = OFF.
 */
void relay_set(int index, bool state);

/**
 * @brief Toggle a single relay output.
 * @param index Zero-based relay index.
 */
void relay_toggle(int index);

/**
 * @brief Shift 16 bits out to the 74HC595 shift-register chain (16-relay
 * board).
 * @param bits Bitmask where bit N controls relay N.
 */
void relay_write_shift_register(uint16_t bits);

/**
 * @brief Return the current on/off state of a relay.
 * @param index Zero-based relay index.
 * @return true if the relay is ON, false otherwise.
 */
bool relay_get_state(int index);

/** @brief Send a MSG_TYPE_RELAY_STATE confirmation for every relay to the root.
 */
void relay_sync_all_states(void);

/**
 * @brief Send a single relay state confirmation message toward the root.
 * @param index Zero-based relay index whose state is being reported.
 */
void relay_send_state_confirmation(int index);

/** @brief Configure relay board button GPIOs and install ISR handlers. */
void relay_button_init(void);

/**
 * @brief FreeRTOS task: handles button interrupts on relay boards and
 *        forwards button state changes to the root node.
 */
void relay_button_task(void* arg);

/**
 * @brief Parse and execute a relay command string.
 *
 * Command format:
 *  - "a"  – toggle relay 0
 *  - "a0" – set relay 0 OFF
 *  - "a1" – set relay 0 ON
 *  - "S" or "sync" – sync all relay states to root
 *
 * @param cmd_data Null-terminated command string.
 */
void relay_handle_command(const char* cmd_data);

// ====================
// Function Declarations: health_ota.c
// ====================

/**
 * @brief FreeRTOS task: monitors g_ota_requested and triggers OTA update
 *        after a short countdown, allowing in-flight messages to drain.
 */
void ota_task(void* arg);

/** @brief Call early: count the starts of a new image that has not proved
 *         itself yet, and go back to the previous one after too many. */
void firmware_trial_start(void);

/** @brief This image works and stays. */
void firmware_trial_passed(void);

/** @brief Call regularly: the image passes after two minutes in a working mesh
 *         and goes back after a quarter of an hour without one. */
void firmware_trial_check(bool mesh_works);

/**
 * @brief FreeRTOS task: monitors free heap, increments statistics counters
 *        on low/critical heap events, and logs warnings.
 */
void health_monitor_task(void* arg);

// ====================
// Function Declarations: telnet.c
// ====================

/**
 * @brief FreeRTOS task: listens for a Telnet TCP connection on port 23 and
 *        echoes received data back to the client.
 */
void telnet_task(void* arg);

/**
 * @brief Custom vprintf handler that mirrors log output to both UART and
 *        the active Telnet client socket.
 * @param fmt printf-style format string.
 * @param args Variadic argument list.
 * @return Number of bytes written.
 */
int dual_log_vprintf(const char* fmt, va_list args);

/** @brief Start the Telnet server and enable dual UART/Telnet logging. */
void telnet_start(void);

/** @brief Stop the Telnet server and restore the default log handler. */
void telnet_stop(void);
