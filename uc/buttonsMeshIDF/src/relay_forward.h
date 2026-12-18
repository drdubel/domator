#pragma once
/* Relays in another mesh.
 *
 * The roots of one installation share the broker, and every root answers
 * /relay/cmd/<relay ID> for the relays it has: that is how Turbacz switches a
 * light. While two meshes are apart (nodes that cannot hear each other, say
 * behind the walls of a metal box), a root that has no node for the relay of a
 * button therefore passes the command on in that form, and the root that has
 * the relay runs it. The first root hears its own message too and drops it, as
 * it knows no such relay.
 *
 * No IDF dependency: checked on the host. */
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>

#include "relay_group.h"

/* "/relay/cmd/", the 20 digits of a 64-bit ID and the terminator. */
#define RELAY_FORWARD_TOPIC_SIZE 32

/**
 * @brief The MQTT message that makes the root of a relay switch one of its
 *        outputs, in the form Turbacz uses.
 *
 * @param topic   Filled in, RELAY_FORWARD_TOPIC_SIZE bytes.
 * @param payload Filled in, not terminated: the output, then the level.
 * @param level   '0' or '1' to set the output, 0 to toggle it.
 * @return The length of the payload, 1 or 2, or 0 if the ID, the output or the
 *         level is invalid.
 *
 * The output is written in lower case. A relay takes either, but a lone 'P' or
 * 'U' would reach the other root as a ping or a firmware update.
 */
static inline int relay_forward_message(char topic[RELAY_FORWARD_TOPIC_SIZE], char payload[2],
                                        uint64_t relay_id, char output, char level) {
    int index = relay_output_index(output);
    if (!relay_id || index < 0 || (level && level != '0' && level != '1')) return 0;
    snprintf(topic, RELAY_FORWARD_TOPIC_SIZE, "/relay/cmd/%" PRIu64, relay_id);
    payload[0] = 'a' + index;
    payload[1] = level;
    return level ? 2 : 1;
}
