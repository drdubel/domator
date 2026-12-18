#include <assert.h>
#include "mesh_protocol.h"
#include "remote_protocol.h"

int main(void) {
    mesh_app_msg_t msg = {.src_id = 1, .msg_type = MSG_TYPE_BUTTON, .data_len = 2, .data = {'a', '1'}};
    assert(mesh_message_valid(&msg, sizeof(msg)));
    assert(!mesh_message_valid(&msg, sizeof(msg)-1));
    assert(!mesh_message_valid(&msg, sizeof(msg)+1));
    msg.msg_type = MSG_TYPE_COMMAND; msg.data_len = 511;
    memset(msg.data, 'a', sizeof(msg.data));
    assert(mesh_message_valid(&msg, sizeof(msg)));
    mesh_terminate_text(&msg); assert(msg.data[511] == 0);
    msg.data_len = 512; assert(!mesh_message_valid(&msg, sizeof(msg)));
    for (unsigned type = 0; type < 256; type++)
        for (unsigned length = 0; length < 65536; length++) {
            msg.msg_type = type; msg.data_len = length;
            if (mesh_message_valid(&msg, sizeof(msg))) mesh_terminate_text(&msg);
        }
    msg.msg_type = MSG_TYPE_TYPE_INFO; msg.data_len = 1; msg.data[0] = DEVICE_TYPE_RELAY;
    assert(mesh_message_valid(&msg, sizeof(msg)));
    // Only the root marks a remote, once it has authenticated the remote's packet.
    msg.data[0] = REMOTE_DEVICE_TYPE; assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.data[0] = DEVICE_TYPE_RELAY;
    msg.target_type = '?'; assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.target_type = 0;

    // Channel hints.
    msg.msg_type = MSG_TYPE_CONFIG; msg.data_len = 3;
    memcpy(msg.data, (char[]){CONFIG_CHANNEL_HINT, 11, 1}, 3); assert(mesh_message_valid(&msg, sizeof(msg)));
    msg.data[1] = 0; assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.data[1] = 15; assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.data[1] = 1; msg.data[2] = 2; assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.data_len = 2; assert(!mesh_message_valid(&msg, sizeof(msg)));
    // Copies of the routes: a part must lie within its copy.
    msg.data[0] = CONFIG_ROUTES_QUERY; assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.data_len = sizeof(routes_query_t); assert(mesh_message_valid(&msg, sizeof(msg)));
    routes_part_t part = {.kind = CONFIG_ROUTES_PART, .version = 7, .total = 600, .offset = 500};
    memcpy(msg.data, &part, sizeof(part));
    msg.data_len = sizeof(part) + 100; assert(mesh_message_valid(&msg, sizeof(msg)));
    msg.data_len = sizeof(part) + 101; assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.data_len = sizeof(part); assert(!mesh_message_valid(&msg, sizeof(msg)));
    part.version = 0; memcpy(msg.data, &part, sizeof(part));
    msg.data_len = sizeof(part) + 1; assert(!mesh_message_valid(&msg, sizeof(msg)));
    // Access points that have led nowhere: 1 to 3 of them, each a single one.
    router_report_t report = {.bssid = {0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01}, .count = 2, .age = 600};
    msg.data[0] = CONFIG_ROUTER_FAILED;
    for (int i = 0; i < 4; i++) memcpy(msg.data + 1 + i * sizeof(report), &report, sizeof(report));
    for (size_t len = 0; len < 64; len++) {
        msg.data_len = len;
        assert(mesh_message_valid(&msg, sizeof(msg)) == (len == 10 || len == 19 || len == 28));
    }
    msg.data_len = 19;
    msg.data[10 + 6] = 0; assert(mesh_message_valid(&msg, sizeof(msg)));  // it works again
    msg.data[10] |= 1; assert(!mesh_message_valid(&msg, sizeof(msg)));  // a group address
    memset(msg.data + 10, 0, 6); assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.data[15] = 1; assert(mesh_message_valid(&msg, sizeof(msg)));
    msg.data[0] = '?'; assert(!mesh_message_valid(&msg, sizeof(msg)));
    msg.data_len = 0; assert(!mesh_message_valid(&msg, sizeof(msg)));
}
