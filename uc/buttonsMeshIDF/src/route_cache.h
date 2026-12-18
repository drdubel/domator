#pragma once

/**
 * @file route_cache.h
 * @brief Compact copy of the routing tables that Turbacz gives to the root.
 *
 * Every node keeps one in flash, so that any of them can lead the mesh when
 * there is no router or broker to ask. It is a sequence of records, each a tag
 * and fixed fields. No ESP-IDF dependency: see tests/route_cache_test.c.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define ROUTES_MAX_SIZE 2000  // about 300 routes; fits one NVS blob
#define ROUTES_RELAYS 64
#define ROUTES_BUTTONS 24
#define ROUTES_TYPES 8

/* Record tags. A device ID is 6 bytes, most significant first. */
#define ROUTES_TAG_INPUTS 'I'  // id: the next records are about its buttons
#define ROUTES_TAG_TYPES 'T'   // 8 button types of 4 bits
#define ROUTES_TAG_RELAY 'O'   // id: defines relay 0, then 1, ...
#define ROUTES_TAG_ROUTE 'R'   // button, relay, output
#define ROUTES_TAG_BLIND 'B'   // relay, power output, direction output

typedef struct {
    uint8_t* buf;
    size_t size, len;
    uint64_t device;
    uint64_t relays[ROUTES_RELAYS];
    uint8_t relay_count;
    bool full;
} route_writer_t;

typedef enum { ROUTE_END, ROUTE_INVALID, ROUTE_TYPES, ROUTE_OUTPUT, ROUTE_BLIND } route_kind_t;

typedef struct {
    uint64_t device;  // with the buttons
    uint8_t types[ROUTES_TYPES];
    uint8_t button;
    uint64_t relay;
    char output;     // of the relay; switches the power of a blind
    char direction;  // of a blind
} route_record_t;

typedef struct {
    const uint8_t* buf;
    size_t len, pos;
    uint64_t device;
    uint64_t relays[ROUTES_RELAYS];
    uint8_t relay_count;
} route_reader_t;

// ====================
// Writing
// ====================

static inline void route_put(route_writer_t* w, char tag, const uint8_t* fields, size_t len) {
    if (w->full || w->len + 1 + len > w->size) {
        w->full = true;
        return;
    }
    w->buf[w->len++] = tag;
    memcpy(w->buf + w->len, fields, len);
    w->len += len;
}

static inline void route_put_id(route_writer_t* w, char tag, uint64_t id) {
    uint8_t bytes[6];
    for (int i = 0; i < 6; i++) bytes[i] = id >> (40 - 8 * i);
    route_put(w, tag, bytes, sizeof(bytes));
}

static inline uint8_t route_relay_number(route_writer_t* w, uint64_t relay) {
    for (uint8_t i = 0; i < w->relay_count; i++)
        if (w->relays[i] == relay) return i;
    if (w->relay_count == ROUTES_RELAYS) {
        w->full = true;
        return 0;
    }
    w->relays[w->relay_count] = relay;
    route_put_id(w, ROUTES_TAG_RELAY, relay);
    return w->relay_count++;
}

/** @brief Start a device; its routes follow. */
static inline void route_write_types(route_writer_t* w, uint64_t device, const uint8_t types[ROUTES_TYPES]) {
    uint8_t packed[ROUTES_TYPES / 2];
    for (int i = 0; i < ROUTES_TYPES / 2; i++)
        packed[i] = (types[2 * i] & 0xF) | (types[2 * i + 1] & 0xF) << 4;
    route_put_id(w, ROUTES_TAG_INPUTS, device);
    route_put(w, ROUTES_TAG_TYPES, packed, sizeof(packed));
}

static inline void route_write_output(route_writer_t* w, uint8_t button, uint64_t relay, char output) {
    uint8_t number = route_relay_number(w, relay);
    route_put(w, ROUTES_TAG_ROUTE, (const uint8_t[]){button, number, output}, 3);
}

static inline void route_write_blind(route_writer_t* w, uint64_t relay, char power, char direction) {
    uint8_t number = route_relay_number(w, relay);
    route_put(w, ROUTES_TAG_BLIND, (const uint8_t[]){number, power, direction}, 3);
}

// ====================
// Reading
// ====================

static inline bool route_letter(uint8_t c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

/** @brief The next record a node has to act on. Never reads past .len. */
static inline route_kind_t route_read(route_reader_t* r, route_record_t* out) {
    while (r->pos < r->len) {
        uint8_t tag = r->buf[r->pos++];
        const uint8_t* f = r->buf + r->pos;
        size_t size = tag == ROUTES_TAG_INPUTS || tag == ROUTES_TAG_RELAY ? 6
                      : tag == ROUTES_TAG_TYPES                           ? ROUTES_TYPES / 2
                      : tag == ROUTES_TAG_ROUTE || tag == ROUTES_TAG_BLIND ? 3 : 0;
        if (!size || r->len - r->pos < size) return ROUTE_INVALID;
        r->pos += size;
        uint64_t id = 0;
        for (int i = 0; i < 6 && size == 6; i++) id = id << 8 | f[i];
        memset(out, 0, sizeof(*out));
        switch (tag) {
            case ROUTES_TAG_INPUTS:
                if (!id) return ROUTE_INVALID;
                r->device = id;
                continue;
            case ROUTES_TAG_RELAY:
                if (!id || r->relay_count == ROUTES_RELAYS) return ROUTE_INVALID;
                r->relays[r->relay_count++] = id;
                continue;
            case ROUTES_TAG_TYPES:
                if (!r->device) return ROUTE_INVALID;
                out->device = r->device;
                for (int i = 0; i < ROUTES_TYPES; i++) out->types[i] = f[i / 2] >> (i % 2 * 4) & 0xF;
                return ROUTE_TYPES;
            case ROUTES_TAG_ROUTE:
                if (!r->device || f[0] >= ROUTES_BUTTONS || f[1] >= r->relay_count || !route_letter(f[2]))
                    return ROUTE_INVALID;
                out->device = r->device;
                out->button = f[0];
                out->relay = r->relays[f[1]];
                out->output = f[2];
                return ROUTE_OUTPUT;
            default:
                if (f[0] >= r->relay_count || !route_letter(f[1]) || !route_letter(f[2])) return ROUTE_INVALID;
                out->relay = r->relays[f[0]];
                out->output = f[1];
                out->direction = f[2];
                return ROUTE_BLIND;
        }
    }
    return ROUTE_END;
}

/** @brief Whether a whole copy can be read. */
static inline bool routes_valid(const uint8_t* buf, size_t len) {
    route_reader_t reader = {.buf = buf, .len = len};
    route_record_t record;
    route_kind_t kind;
    if (!len || len > ROUTES_MAX_SIZE) return false;
    while ((kind = route_read(&reader, &record)) > ROUTE_INVALID) {}
    return kind == ROUTE_END;
}

/** @brief Identifies the content of a copy; 0 stands for none. */
static inline uint32_t routes_version(const uint8_t* buf, size_t len) {
    uint32_t hash = 2166136261u;
    for (size_t i = 0; i < len; i++) hash = (hash ^ buf[i]) * 16777619u;
    return hash ? hash : 1;
}
