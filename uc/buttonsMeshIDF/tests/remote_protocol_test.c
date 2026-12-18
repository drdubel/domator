#include <assert.h>
#include <string.h>
#include "remote_protocol.h"

int main(void) {
    remote_packet_t p = {.magic = REMOTE_MAGIC, .version = REMOTE_VERSION,
        .kind = REMOTE_UPLINK, .device_id = 123, .session = 42, .sequence = 1,
        .length = 3, .payload = {'B', 'a', '1'}};
    assert(sizeof(p) == 250);
    assert(remote_uplink_valid(&p));
    p.payload[1] = 'h'; assert(!remote_uplink_valid(&p)); p.payload[1] = 'a';
    p.payload[2] = '2'; assert(!remote_uplink_valid(&p)); p.payload[2] = '0';
    p.length = 4; p.payload[3] = '1'; assert(remote_uplink_valid(&p));
    p.payload[3] = 'x'; assert(!remote_uplink_valid(&p));
    p.payload[0] = 'P'; p.length = 3; assert(remote_uplink_valid(&p));
    p.length = 2; assert(!remote_uplink_valid(&p));
    p.payload[0] = 'U'; assert(!remote_uplink_valid(&p));
    p.length = REMOTE_PAYLOAD_SIZE + 1; assert(!remote_packet_shape_valid(&p));
    p.length = 3; p.version++; assert(!remote_packet_shape_valid(&p)); p.version--;
    p.device_id = 0; assert(!remote_packet_shape_valid(&p)); p.device_id = 123;
    p.kind = REMOTE_ACK; assert(!remote_uplink_valid(&p)); p.kind = REMOTE_UPLINK;
    remote_history_t h = {0};
    assert(!remote_duplicate(&h, &p));
    assert(remote_duplicate(&h, &p)); // Lost ACK: retry cannot toggle twice.
    p.sequence = 2; assert(!remote_duplicate(&h, &p));
    p.sequence = 1; assert(remote_duplicate(&h, &p)); // Late copy of an old event.
    p.session++; assert(!remote_duplicate(&h, &p)); // Reboot resets sequence safely.
    assert(remote_duplicate(&h, &p));

    // A gateway tells its channel in the ACK; older ones do not.
    p.kind = REMOTE_ACK; p.length = 1; p.payload[0] = 6; assert(remote_packet_shape_valid(&p));
    assert(remote_ack_channel(&p) == 6);
    p.payload[0] = 12; assert(!remote_ack_channel(&p));
    p.payload[0] = 6; p.length = 0; assert(!remote_ack_channel(&p));
    p.length = 1; p.kind = REMOTE_COMMAND; assert(!remote_ack_channel(&p));
    // A sweep visits every other channel once, the usual ones first.
    for (uint8_t current = 0; current <= REMOTE_CHANNELS; current++) {
        unsigned seen = 0;
        int steps = current ? REMOTE_CHANNELS - 1 : REMOTE_CHANNELS;
        for (int i = 0; i < steps; i++) seen |= 1u << remote_sweep_channel(i, current);
        assert(seen == (((1u << (REMOTE_CHANNELS + 1)) - 2) & ~(1u << current)));
        assert(remote_sweep_channel(steps, current) == 0);
    }
    assert(remote_sweep_channel(0, 11) == 1 && remote_sweep_channel(1, 11) == 6 && remote_sweep_channel(1, 6) == 11);
    // Heartbeats back off from 2 to 32 minutes, presses always search.
    remote_sweep_t sweep = {0};
    int64_t now = 5;
    assert(remote_sweep_due(&sweep, now, 0));
    for (int minutes = 2, round = 0; round < 8; round++) {
        remote_sweep_done(&sweep, now, 0);
        assert(!remote_sweep_due(&sweep, now + minutes * 60000000LL - 1, 0));
        assert(remote_sweep_due(&sweep, now, 1));
        now += minutes * 60000000LL;
        assert(remote_sweep_due(&sweep, now, 0));
        if (minutes < 32) minutes *= 2;
    }
    remote_sweep_done(&sweep, now, 1);
    assert(remote_sweep_due(&sweep, now, 0));
    return 0;
}
