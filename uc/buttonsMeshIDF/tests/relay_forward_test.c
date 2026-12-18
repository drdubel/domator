#include <assert.h>
#include <stdlib.h>
#include <string.h>

#include "mesh_protocol.h"
#include "relay_forward.h"

/* What the root that receives the message makes of it: the target ID is what
 * follows the last '/' of the topic (node_root.c), and a single byte of
 * MSG_TYPE_PING or MSG_TYPE_OTA_START is no command for a relay. */
static uint64_t target_of(const char* topic) { return strtoull(strrchr(topic, '/') + 1, NULL, 10); }
static int is_relay_command(const char* payload, int len) {
    if (len == 1 && (payload[0] == MSG_TYPE_PING || payload[0] == MSG_TYPE_OTA_START)) return 0;
    return len >= 1 && len <= 2;
}

int main(void) {
    char topic[RELAY_FORWARD_TOPIC_SIZE], payload[2];

    // Set and toggle, in the form Turbacz publishes.
    assert(relay_forward_message(topic, payload, 123456789012345ull, 'c', '1') == 2);
    assert(!strcmp(topic, "/relay/cmd/123456789012345") && !memcmp(payload, "c1", 2));
    assert(relay_forward_message(topic, payload, 7, 'a', '0') == 2 && !strcmp(topic, "/relay/cmd/7"));
    assert(!memcmp(payload, "a0", 2));
    payload[1] = 'x';
    assert(relay_forward_message(topic, payload, 7, 'b', 0) == 1 && payload[0] == 'b');

    // The receiving root finds the same relay again, whatever the ID.
    uint64_t ids[] = {1, 7, 123456789012345ull, 0xffffffffffffull, UINT64_MAX};
    for (int i = 0; i < 5; i++) {
        assert(relay_forward_message(topic, payload, ids[i], 'a', '1') == 2);
        assert(target_of(topic) == ids[i] && strlen(topic) < RELAY_FORWARD_TOPIC_SIZE);
    }

    // Routes and relays write the output in either case, the message never in upper case.
    const char levels[] = {0, '0', '1'};
    for (char output = 'a'; output < 'a' + RELAY_STATES_OUTPUTS; output++) {
        char upper = output - 'a' + 'A';
        for (int i = 0; i < 3; i++) {
            char level = levels[i];
            int len = relay_forward_message(topic, payload, 5, output, level);
            assert(len == (level ? 2 : 1) && payload[0] == output && is_relay_command(payload, len));
            assert(relay_forward_message(topic, payload, 5, upper, level) == len && payload[0] == output);
            assert(is_relay_command(payload, len));
            if (level) assert(payload[1] == level);
        }
    }

    // A group whose relays are all in the other mesh never reports to this root, so the
    // state it assumes after each command is all there is: without it the button could
    // only turn the group on.
    relay_states_t states = {0};
    route_target_t group[] = {{111, "a"}, {111, "b"}, {222, "c"}};
    for (int press = 0; press < 4; press++) {
        char level = relay_group_level(&states, group, 3);
        assert(level == (press % 2 ? '0' : '1'));
        for (int i = 0; i < 3; i++) {
            assert(relay_forward_message(topic, payload, group[i].target_node_id,
                                         group[i].relay_command[0], level) == 2);
            relay_states_set(&states, group[i].target_node_id, group[i].relay_command[0],
                             level == '1');
        }
    }

    // Nothing else is passed on.
    assert(!relay_forward_message(topic, payload, 0, 'a', '1'));
    assert(!relay_forward_message(topic, payload, 5, 'q', '1') && !relay_forward_message(topic, payload, 5, 'Q', 0));
    assert(!relay_forward_message(topic, payload, 5, '1', '1') && !relay_forward_message(topic, payload, 5, 0, 0));
    assert(!relay_forward_message(topic, payload, 5, 'a', '2') && !relay_forward_message(topic, payload, 5, 'a', 'a'));
    assert(!relay_forward_message(topic, payload, 5, 'S', 0) && !relay_forward_message(topic, payload, 5, 'T', '1'));
    return 0;
}
