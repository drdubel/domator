#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#define MESH_MSG_DATA_SIZE 512

// Message types for mesh communication
#define MSG_TYPE_BUTTON 'B'   // Button press from switch to root
#define MSG_TYPE_STATUS 'S'   // Status update from nodes to root
#define MSG_TYPE_COMMAND 'C'  // Command from root to relay (e.g., toggle relay)
#define MSG_TYPE_ACK 'A'      // Acknowledgment for command receipt
#define MSG_TYPE_RELAY_STATE 'R'   // Relay state confirmation
#define MSG_TYPE_SYNC_REQUEST 'Y'  // Request state sync
#define MSG_TYPE_CONFIG 'G'        // Between mesh_channel.c or offline_routes.c
#define MSG_TYPE_TYPE_INFO 'T'     // Message to convey device type info
#define MSG_TYPE_OTA_START 'U'     // OTA update start packet
#define MSG_TYPE_PING 'P'          // Ping message for health check'
#define MSG_TYPE_ESPNOW 'E'        // Authenticated remote packet / return command

/* MSG_TYPE_CONFIG: data[0] says what it is about. Older firmware drops these
 * messages. */
#define CONFIG_CHANNEL_HINT 'C'  // channel, has a router: a better mesh is there
#define CONFIG_ROUTES_QUERY 'Q'  // routes_query_t, from a node to the root
#define CONFIG_ROUTES_PART 'R'   // routes_part_t, the root's answer
#define CONFIG_ROUTER_FAILED 'F' // router_report_t, 1 to 3: access points that
                                 // have let the root in, but not to the server

typedef struct {
    uint8_t kind;
    uint32_t version;  // of the node's copy, 0 if it has none
} __attribute__((packed)) routes_query_t;

typedef struct {
    uint8_t bssid[6];
    uint8_t count;  // times in a row, 0 if it works again
    uint16_t age;   // seconds since the last time, at most 65535
} __attribute__((packed)) router_report_t;
#define ROUTER_REPORTS_MAX 3

typedef struct {
    uint8_t kind;
    uint32_t version;
    uint16_t total, offset;  // of the copy this is a part of
    uint8_t bytes[];
} __attribute__((packed)) routes_part_t;

// Device types for type info messages
#define DEVICE_TYPE_SWITCH 'S'
#define DEVICE_TYPE_RELAY 'R'

/** @brief Wire-format application message exchanged between mesh nodes. */
typedef struct {
    uint64_t src_id;
    uint8_t msg_type;
    uint16_t data_len;
    uint32_t data_seq;
    uint8_t target_type;
    char data[MESH_MSG_DATA_SIZE];
} __attribute__((packed)) mesh_app_msg_t;

static inline int mesh_config_valid(const char* data, size_t len) {
    if (len == 3 && data[0] == CONFIG_CHANNEL_HINT)
        return data[1] >= 1 && data[1] <= 14 && (data[2] == 0 || data[2] == 1);
    if (len && data[0] == CONFIG_ROUTES_QUERY) return len == sizeof(routes_query_t);
    if (len && data[0] == CONFIG_ROUTER_FAILED) {
        size_t count = (len - 1) / sizeof(router_report_t);
        if (!count || count > ROUTER_REPORTS_MAX || (len - 1) % sizeof(router_report_t)) return 0;
        for (size_t i = 0; i < count; i++) {  // each of a single access point
            const char* b = data + 1 + i * sizeof(router_report_t);
            if ((b[0] & 1) || !(b[0] | b[1] | b[2] | b[3] | b[4] | b[5])) return 0;
        }
        return 1;
    }
    if (len <= sizeof(routes_part_t) || data[0] != CONFIG_ROUTES_PART) return 0;
    routes_part_t part;
    memcpy(&part, data, sizeof(part));
    return part.version && part.offset + (len - sizeof(part)) <= part.total;
}

/* Validate before logging, registry updates, or dispatch. No IDF dependency. */
static inline int mesh_message_valid(const mesh_app_msg_t* msg, size_t size) {
    if (size != sizeof(*msg) || !msg->src_id ||
        msg->data_len > sizeof(msg->data) ||
        (msg->target_type != 0 && msg->target_type != DEVICE_TYPE_RELAY &&
         msg->target_type != DEVICE_TYPE_SWITCH)) return 0;
    switch (msg->msg_type) {
        case MSG_TYPE_BUTTON:
            return msg->data_len >= 1 && msg->data_len <= 3 &&
                msg->data[0] >= 'a' && msg->data[0] <= 'x' &&
                (msg->data_len < 2 || msg->data[1] == '0' || msg->data[1] == '1') &&
                (msg->data_len < 3 || msg->data[2] == '0' || msg->data[2] == '1');
        case MSG_TYPE_RELAY_STATE:
            return msg->data_len == 2 && msg->data[0] >= 'A' && msg->data[0] <= 'P' &&
                (msg->data[1] == '0' || msg->data[1] == '1');
        case MSG_TYPE_PING: return msg->data_len == sizeof(uint16_t);
        case MSG_TYPE_TYPE_INFO:
            return msg->data_len == 1 &&
                (msg->data[0] == DEVICE_TYPE_SWITCH || msg->data[0] == DEVICE_TYPE_RELAY);
        case MSG_TYPE_SYNC_REQUEST:
        case MSG_TYPE_OTA_START: return msg->data_len == 0;
        case MSG_TYPE_COMMAND:
        case MSG_TYPE_STATUS:
            return msg->data_len > 0 && msg->data_len < sizeof(msg->data) &&
                memchr(msg->data, 0, msg->data_len) == NULL;
        case MSG_TYPE_ESPNOW: return msg->data_len == 250;
        case MSG_TYPE_CONFIG: return mesh_config_valid(msg->data, msg->data_len);
        default: return 0;
    }
}

static inline void mesh_terminate_text(mesh_app_msg_t* msg) {
    if (msg->msg_type == MSG_TYPE_COMMAND || msg->msg_type == MSG_TYPE_STATUS)
        msg->data[msg->data_len] = 0;
}
