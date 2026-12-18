#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define REMOTE_MAGIC 0x44524d31u
#define REMOTE_VERSION 1
#define REMOTE_PAYLOAD_SIZE 210
#define REMOTE_HEARTBEAT_US (60ULL * 1000000ULL)
#define REMOTE_ACK_WAIT_MS 45
#define REMOTE_ATTEMPTS 3
#define REMOTE_DEVICE_TYPE 'N'
#define REMOTE_CHANNELS 11
#define REMOTE_SWEEP_PAUSE_US (60ULL * 1000000ULL)
#define REMOTE_SWEEP_DOUBLINGS 5

enum { REMOTE_UPLINK = 1, REMOTE_ACK, REMOTE_COMMAND, REMOTE_COMMAND_ACK };
/* A gateway puts its channel into payload[0] of a REMOTE_ACK (length 1). Older
 * ones send none. */
/* Fixed-size, zero-filled packets fit ESP-NOW v1's 250-byte limit.
 * payload[0] is the mesh message type; the remainder is its payload.
 * HMAC-SHA256/128 authenticates all bytes preceding tag. */
typedef struct {
    uint32_t magic;
    uint8_t version;
    uint8_t kind;
    uint16_t length;
    uint64_t device_id;
    uint32_t session;
    uint32_t sequence;
    uint8_t payload[REMOTE_PAYLOAD_SIZE];
    uint8_t tag[16];
} __attribute__((packed)) remote_packet_t;

_Static_assert(sizeof(remote_packet_t) <= 250, "ESP-NOW v1 packet too large");

static inline int remote_packet_shape_valid(const remote_packet_t* p) {
    return p->magic == REMOTE_MAGIC && p->version == REMOTE_VERSION &&
           p->device_id && p->device_id <= UINT64_C(0xffffffffffff) &&
           p->session && p->sequence && p->length <= REMOTE_PAYLOAD_SIZE &&
           p->kind >= REMOTE_UPLINK && p->kind <= REMOTE_COMMAND_ACK;
}

/* Keep validation independent of IDF so malformed frames and retry behavior
 * can be checked on the host without flashing or radio hardware. */
static inline int remote_uplink_valid(const remote_packet_t* p) {
    if (!remote_packet_shape_valid(p) || p->kind != REMOTE_UPLINK || !p->length) return 0;
    switch (p->payload[0]) {
        case 'B':
            return (p->length == 3 || p->length == 4) &&
                p->payload[1] >= 'a' && p->payload[1] <= 'g' &&
                (p->payload[2] == '0' || p->payload[2] == '1') &&
                (p->length == 3 || p->payload[3] == '0' || p->payload[3] == '1');
        case 'P': return p->length == 3;
        case 'S': return p->length > 1;
        default: return 0;
    }
}

/* The channel a gateway reports in an ACK, or 0. */
static inline uint8_t remote_ack_channel(const remote_packet_t* p) {
    if (p->kind != REMOTE_ACK || p->length != 1) return 0;
    return p->payload[0] <= REMOTE_CHANNELS ? p->payload[0] : 0;
}

/* Where to look for the gateway once it no longer answers on `current`: step 0
 * to REMOTE_CHANNELS - 2. Access points are mostly on 1, 6 and 11. */
static inline uint8_t remote_sweep_channel(int step, uint8_t current) {
    static const uint8_t order[REMOTE_CHANNELS] = {1, 6, 11, 2, 3, 4, 5, 7, 8, 9, 10};
    for (int i = 0; i < REMOTE_CHANNELS; i++)
        if (order[i] != current && step-- == 0) return order[i];
    return 0;
}

/* Searching costs battery. A press is worth it every time, but heartbeats
 * search ever more rarely while the gateway stays away. */
typedef struct { int64_t next; uint8_t failures; } remote_sweep_t;
static inline int remote_sweep_due(const remote_sweep_t* s, int64_t now, int button) {
    return button || now >= s->next;
}
static inline void remote_sweep_done(remote_sweep_t* s, int64_t now, int found) {
    s->failures = found ? 0 : s->failures < REMOTE_SWEEP_DOUBLINGS ? s->failures + 1 : REMOTE_SWEEP_DOUBLINGS;
    s->next = found ? 0 : now + ((int64_t)REMOTE_SWEEP_PAUSE_US << s->failures);
}

/* A remote cannot tell which gateway hears it, so its status says
 * "parentId":0 and the root names the gateway that forwarded it. Rewrites the
 * len-byte text in a buffer of size bytes and returns its new length, or 0
 * when it has no such field or no room. */
static inline size_t remote_status_parent(char* json, size_t len, size_t size, uint64_t gateway) {
    static const char field[] = "\"parentId\":0";
    const size_t n = sizeof(field) - 1;
    char digits[20];
    size_t count = 0;
    for (uint64_t rest = gateway; rest; rest /= 10) digits[count++] = '0' + rest % 10;
    for (size_t i = 0; count && i + n < len; i++) {
        if (memcmp(json + i, field, n) || (json[i + n] != ',' && json[i + n] != '}')) continue;
        if (len - 1 + count >= size) return 0;
        char* zero = json + i + n - 1;
        memmove(zero + count, zero + 1, len - i - n);
        for (size_t d = 0; d < count; d++) zero[d] = digits[count - 1 - d];
        json[len - 1 + count] = '\0';
        return len - 1 + count;
    }
    return 0;
}

typedef struct { uint64_t id; uint32_t session, sequence; } remote_history_t;
static inline int remote_duplicate(remote_history_t* h, const remote_packet_t* p) {
    if (h->id == p->device_id && h->session == p->session && p->sequence <= h->sequence)
        return 1;
    *h = (remote_history_t){p->device_id, p->session, p->sequence};
    return 0;
}
