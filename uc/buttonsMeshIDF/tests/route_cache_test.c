#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include "route_cache.h"

#define SWITCH_A UINT64_C(0x8856a6701fa5)
#define SWITCH_B UINT64_C(0xfffffffffffe)
#define RELAY_A UINT64_C(0x8cd0b2a880e1)
#define RELAY_B UINT64_C(1)

static size_t sample(uint8_t* buf, size_t size) {
    route_writer_t w = {.buf = buf, .size = size};
    const uint8_t a[ROUTES_TYPES] = {0, 1, 2, 3, 4, 0, 1, 2}, b[ROUTES_TYPES] = {0};
    route_write_types(&w, SWITCH_A, a);
    route_write_output(&w, 0, RELAY_A, 'a');
    route_write_output(&w, 0, RELAY_B, 'p');
    route_write_output(&w, 23, RELAY_A, 'b');
    route_write_types(&w, SWITCH_B, b);
    route_write_output(&w, 6, RELAY_B, 'A');
    route_write_blind(&w, RELAY_A, 'c', 'd');
    return w.full ? 0 : w.len;
}

int main(void) {
    uint8_t buf[ROUTES_MAX_SIZE];
    size_t len = sample(buf, sizeof(buf));
    assert(len == 2 * (7 + 5) + 2 * 7 + 4 * 4 + 4);  // relays are stored once
    assert(routes_valid(buf, len));

    route_reader_t r = {.buf = buf, .len = len};
    route_record_t rec;
    assert(route_read(&r, &rec) == ROUTE_TYPES && rec.device == SWITCH_A);
    assert(rec.types[1] == 1 && rec.types[4] == 4 && rec.types[7] == 2);
    assert(route_read(&r, &rec) == ROUTE_OUTPUT && rec.button == 0 && rec.relay == RELAY_A && rec.output == 'a');
    assert(route_read(&r, &rec) == ROUTE_OUTPUT && rec.button == 0 && rec.relay == RELAY_B && rec.output == 'p');
    assert(route_read(&r, &rec) == ROUTE_OUTPUT && rec.button == 23 && rec.relay == RELAY_A && rec.device == SWITCH_A);
    assert(route_read(&r, &rec) == ROUTE_TYPES && rec.device == SWITCH_B && !rec.types[4]);
    assert(route_read(&r, &rec) == ROUTE_OUTPUT && rec.device == SWITCH_B && rec.relay == RELAY_B && rec.output == 'A');
    assert(route_read(&r, &rec) == ROUTE_BLIND && rec.relay == RELAY_A && rec.output == 'c' && rec.direction == 'd');
    assert(route_read(&r, &rec) == ROUTE_END && route_read(&r, &rec) == ROUTE_END);

    // A copy that does not fit is not used at all.
    for (size_t size = 0; size < len; size++) assert(sample(buf, size) == 0);
    route_writer_t many = {.buf = buf, .size = sizeof(buf)};
    route_write_types(&many, SWITCH_A, (const uint8_t[ROUTES_TYPES]){0});
    for (uint64_t id = 1; id <= ROUTES_RELAYS; id++) route_write_output(&many, 1, id, 'a');
    assert(!many.full && routes_valid(buf, many.len));
    route_write_output(&many, 1, ROUTES_RELAYS + 1, 'a');
    assert(many.full);

    // Every truncation and every changed byte is read safely; whatever is
    // accepted has only fields in range.
    len = sample(buf, sizeof(buf));
    assert(!routes_valid(buf, 0) && !routes_valid(buf, ROUTES_MAX_SIZE + 1));
    for (size_t cut = 1; cut <= len; cut++) {
        uint8_t* exact = malloc(cut);  // lets the sanitizer see an overrun
        for (int change = -1; change < 256; change++) {
            memcpy(exact, buf, cut);
            if (change >= 0) exact[(size_t)(change * 7919) % cut] = change;
            route_reader_t any = {.buf = exact, .len = cut};
            route_kind_t kind;
            while ((kind = route_read(&any, &rec)) > ROUTE_INVALID) {
                assert(rec.button < ROUTES_BUTTONS && any.relay_count <= ROUTES_RELAYS);
                assert(kind == ROUTE_BLIND || rec.device);
                assert(kind == ROUTE_TYPES || (rec.relay && route_letter(rec.output)));
            }
        }
        free(exact);
    }

    // The version follows the content.
    uint32_t version = routes_version(buf, len);
    assert(version && version == routes_version(buf, len));
    buf[len - 1] = 'e';
    assert(version != routes_version(buf, len));
    return 0;
}
