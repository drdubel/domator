#pragma once

/**
 * @file mesh_agent.h
 * @brief Decides which mesh, access point and channel a node goes for, and
 *        when the mesh runs without its router.
 *
 * Left alone, ESP-WIFI-MESH either looks for the router on one fixed channel,
 * or lets every node pick an access point by itself, which splits the mesh
 * between access points on different channels. It also elects a root only
 * among nodes that hear the router. The agent adds the missing rules:
 *
 *  - An existing mesh comes before any access point, and the channel where the
 *    mesh last worked comes before any other.
 *  - Only the root follows the router, and it takes the mesh along.
 *  - Without a router one node leads the mesh until the router is back.
 *  - A router that does not lead to the server counts as none, and the mesh
 *    tries the others before it tries that one again.
 *  - Of two meshes, the smaller one joins the larger one.
 *
 * This header has no ESP-IDF dependency. mesh_channel.c carries out the tasks
 * the agent returns; tests/mesh_agent_test.c runs whole networks of agents.
 * mesh-channel.md describes the behaviour as seen from outside.
 */

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

/* Channels 1-11 only: a hidden SSID is found by active scans alone, and the
 * Wi-Fi driver's default country allows those, and softAPs, only there. */
#define MESH_CHANNELS 11
#define MESH_DEFAULT_CHANNEL 11
/* From a root in the middle 4 would do. Without a router, a node at one end of
 * the house may have to lead. */
#define MESH_LAYERS 6

#define MESH_JOIN_RSSI -85    // the stack accepts no weaker parent
#define MESH_MERGE_RSSI -80   // needed to leave a working mesh for another one
#define MESH_FULL_RSSI -127   // stands for a node that takes no more children
#define ROUTER_GOOD_RSSI -75  // all nodes agree on the lowest such channel
#define ROUTER_REACH_RSSI -80  // a root takes its mesh to no weaker one

#define MESH_FIND_MS 5000           // the stack sees its channel is empty by now
#define MESH_PATIENCE_MS 30000      // time to elect a root or to join a parent
#define MESH_LOOK_MS 30000          // a new node looks for a mesh this long
#define MESH_LOOK_PAUSE_MS 5000
#define MESH_REJOIN_MS 25000        // the stack heals most lost parents by now
#define MESH_REJOIN_OFFLINE_MS 8000  // it cannot elect a root without a router
#define MESH_GIVE_UP_MS 75000       // the router is there but no mesh has formed
#define MESH_OTHER_AP_MS 60000      // before moving to an unknown access point
#define MESH_PROBE_MS 15000         // a root without a router looks for it
#define MESH_PROBE_SLOW_MS 30000    // the same, once that has taken 5 minutes
#define MESH_CONNECT_MS 15000       // for a root to connect to the router
#define MESH_RETRY_MS 5000          // added to the pause after every failure
#define MESH_SETTLE_MS 3500         // a connection attempt in progress ends
#define MESH_CHECK_MS 60000         // an offline root looks for other meshes
#define MESH_SAVE_MS 60000          // a working channel is worth remembering
#define MESH_HINT_MS 300000         // between two attempts to join another mesh
#define MESH_RELEASE_MS 120000      // the same, for a root without a router
#define MESH_MERGE_DOUBLINGS 4      // these double after an attempt in vain
#define MESH_YIELD_MS 40000         // for a mesh to spread over another one
#define MESH_FAINT_MS 600000        // for a mesh heard too weakly to come closer
#define MESH_ROUND_MS 20000         // between two looks at it meanwhile
#define MESH_MERGE_ROUNDS 3         // so many looks after a hint
#define MESH_OFFLINE_ROUNDS 10      // the same, by a root without a router
#define MESH_REPORT_MS 15000        // roots report themselves this often
#define MESH_LEAD_SLOT_MS 4000      // a node that starts to lead is heard by now
#define MESH_UPLINK_MS 45000        // a root reaches the server by now, before its nodes save the channel
#define MESH_SERVER_MS 180000       // the server is back by then after a restart
#define MESH_DISTRUST_MS 1800000    // an access point that has failed comes last so long,
#define MESH_DISTRUST_DOUBLINGS 4   // doubling with every further failure, up to 8 hours
#define MESH_RETELL_MS 30000        // a root tells its nodes about that once more,
#define MESH_RENEW_MS 600000        // then this often; and renews it while connected to it
#define MESH_AGE_SLACK_MS 5000      // ages travel in whole seconds, and arrive late

/** @brief Where the mesh last worked with a router; kept in flash. */
typedef struct {
    uint8_t channel;
    uint8_t bssid[6];
} mesh_home_t;

/** @brief An access point of the router's network heard in a survey. */
typedef struct {
    uint8_t bssid[6];
    uint8_t channel;
    int8_t rssi;
} router_seen_t;

/** @brief A mesh with our ID heard in a survey. */
typedef struct {
    uint8_t root[6];
    uint8_t channel;
    int8_t rssi;  // of its strongest node that takes children
    uint16_t nodes;
    bool online;  // its root has a router
} mesh_seen_t;

/** @brief An access point that has let a root of this node down. */
typedef struct {
    uint8_t bssid[6];
    uint8_t count;  // failures in a row, 0 if none
    bool nowhere;   // one of them: it let the root in, but not through to the server
    int64_t at;     // the last one
} router_failed_t;

#define MESH_FAILED_MAX 3
#define MESH_SEEN_MAX 8
typedef struct {
    router_seen_t routers[MESH_SEEN_MAX];
    mesh_seen_t meshes[MESH_SEEN_MAX];
    uint8_t router_count;
    uint8_t mesh_count;
} mesh_survey_t;

/** @brief How the mesh stack is started. */
typedef enum {
    MESH_NORMAL,  // join a mesh or elect a root that connects to the router
    MESH_FOLLOW,  // only join a mesh that has no router
    MESH_LEAD,    // be the root, without a router
    MESH_QUIET,   // do not search, only listen
} mesh_mode_t;

typedef enum {
    MESH_DO_NOTHING,
    MESH_DO_PROBE,      // look for the router on every channel
    MESH_DO_LISTEN,     // look for meshes on .channel
    MESH_DO_SEARCH,     // let the stack search on as it is configured
    MESH_DO_START,      // restart the stack with .channel, .bssid and .mode
    MESH_DO_TAKE_OVER,  // root: stop the stack's search, keep the mesh going
    MESH_DO_MOVE,       // root: take the mesh to .channel
    MESH_DO_CONNECT,    // root: connect to the router .bssid on .channel
    MESH_DO_HAND_BACK,  // root: connected, back to normal operation
    MESH_DO_HINT,       // tell about a better mesh on .channel: a member its
                        // root, a root all its nodes
    MESH_DO_SAVE,       // store .home and .was_root
    MESH_DO_WARN,       // tell about the access points that have led nowhere,
                        // the .failed[] with .nowhere: a root all nodes, a
                        // member that joins its root
} mesh_do_t;

typedef struct {
    mesh_do_t act;
    uint8_t channel;
    uint8_t bssid[6];
    mesh_mode_t mode;
    int8_t rssi;  // MESH_DO_START, MESH_DO_SEARCH: of the mesh to join, if known
    bool online;  // MESH_DO_HINT: that mesh has a router
} mesh_task_t;

typedef enum {
    ROLE_SEEK,     // no mesh yet, or not any more
    ROLE_MEMBER,   // connected to a parent
    ROLE_ROOT,     // root with a router
    ROLE_OFFLINE,  // root without one
} mesh_role_t;

typedef enum {
    PHASE_WAIT,        // until .at
    PHASE_SURVEY,      // seek: probing, then listening channel by channel
    PHASE_ELECT,       // seek: nobody is there, wait for this node's turn to lead
    PHASE_ELECT_SCAN,  // seek: the same, after looking for the router again
    PHASE_YIELD,       // seek: until .at, join another mesh on this channel
    PHASE_PROBED,      // offline root, scout: the router has been looked for
    PHASE_MOVED,       // offline root: the mesh is on the router's channel
    PHASE_CONNECT,     // offline root: connecting until .at
    PHASE_CHECK,       // offline root: looking for other meshes
    PHASE_EVIDENCE,    // root, member: is the other mesh within reach?
    PHASE_SCOUT,       // member of an offline mesh: is another one online?
    PHASE_LEAVE,       // the own mesh has been told, now join the other one
    PHASE_GO_ONLINE,   // or lead one that has the router
} mesh_phase_t;

typedef struct {
    // Set before mesh_agent_boot().
    uint8_t id[6];  // softAP address, the root address of a mesh this node leads
    mesh_home_t home;
    bool known;       // .home is not just the default
    bool was_root;    // the last root leads first: it is well placed
    bool has_routes;  // knows which button switches which relay

    // Kept up to date by the caller.
    uint16_t nodes;        // in this mesh, when root
    bool mesh_is_offline;  // member: the root has no router
    bool uplink;           // root: connected to the router and through it to the server
    mesh_survey_t survey;  // results of MESH_DO_PROBE and MESH_DO_LISTEN

    mesh_role_t role;
    mesh_phase_t phase;
    mesh_mode_t mode;
    uint8_t channel;
    uint8_t bssid[6];  // access point given to the stack
    uint8_t root[6];   // of the mesh this node is in
    int64_t at;        // next step of PHASE_WAIT or PHASE_CONNECT
    int64_t lost_at;   // without a mesh (seek) or a router (offline) since
    int64_t online_at;
    int64_t save_at;
    int64_t lead_at;
    int64_t check_at;
    int64_t hint_at;   // no merge attempts before
    uint16_t listened;  // channels of this survey, one bit each
    uint8_t step;       // within a phase
    uint8_t roam;       // one extra channel per listening round
    uint8_t tries;
    mesh_seen_t rival;   // root: the largest other mesh that reported itself
    int64_t rival_at;    // its last report
    uint8_t losing;      // its reports so far
    uint8_t merges;      // root: attempts to join another mesh in vain
    uint8_t merge_to;    // channel of a better mesh to look for
    bool merge_online;   // that mesh has a router
    uint8_t tried;       // root: where it last looked for one
    uint8_t rounds;      // looks left in this attempt to merge
    bool release;        // root: one of the nodes hears it on this channel
    int64_t release_at;  // offline root: not before
    int64_t yield_until; // member: the root may give up this mesh for that one
    router_seen_t pick;  // seen once, moves need a second sighting
    bool confirmed;      // seen twice
    uint8_t refused;     // scout: times it went online in vain
    int64_t online_after;  // and does not try again before
    bool found;          // the stack has reported a network since its start
    bool fresh;          // the last task listened on the own channel
    bool attached;       // root: still connected to the router .bssid
    bool warn;           // the other nodes have to learn about .failed[]
    int64_t told_at;     // root: they last did
    int64_t trial_until; // root: offline at a router that has failed before, until
                         // the server answers; if not by then, it has led nowhere
    int64_t served_at;   // root: when it last reached the server
    int64_t online_since;  // member: its mesh has been online since, or 0
    router_failed_t failed[MESH_FAILED_MAX];
} mesh_agent_t;

static inline mesh_task_t mesh_agent_up(mesh_agent_t* a, int64_t now, uint8_t channel,
                                        const uint8_t* root, const uint8_t* bssid);
static inline mesh_task_t mesh_agent_down(mesh_agent_t* a, int64_t now, bool is_root);
static inline mesh_task_t agent_down(mesh_agent_t* a, int64_t now, bool is_root);

static inline bool mesh_addr_set(const uint8_t addr[6]) {
    static const uint8_t none[6] = {0};
    return memcmp(addr, none, 6) != 0;
}

static inline uint32_t mesh_addr_hash(const uint8_t addr[6]) {
    uint32_t hash = 2166136261u;
    for (int i = 0; i < 6; i++) hash = (hash ^ addr[i]) * 16777619u;
    return hash ^ hash >> 16;
}

// ====================
// Survey
// ====================

static inline void survey_clear(mesh_survey_t* s) { memset(s, 0, sizeof(*s)); }

static inline void survey_add_router(mesh_survey_t* s, const uint8_t bssid[6],
                                     uint8_t channel, int8_t rssi) {
    if (channel < 1 || channel > MESH_CHANNELS) return;
    for (int i = 0; i < s->router_count; i++) {
        router_seen_t* r = &s->routers[i];
        if (memcmp(r->bssid, bssid, 6)) continue;
        if (rssi > r->rssi) *r = (router_seen_t){.channel = channel, .rssi = rssi};
        memcpy(r->bssid, bssid, 6);
        return;
    }
    if (s->router_count == MESH_SEEN_MAX) return;
    router_seen_t* r = &s->routers[s->router_count++];
    memcpy(r->bssid, bssid, 6);
    r->channel = channel;
    r->rssi = rssi;
}

static inline void survey_add_mesh(mesh_survey_t* s, const uint8_t root[6],
                                   uint8_t channel, int8_t rssi, uint16_t nodes,
                                   bool online) {
    if (channel < 1 || channel > MESH_CHANNELS) return;
    mesh_seen_t* m = NULL;
    for (int i = 0; i < s->mesh_count && !m; i++)
        if (!memcmp(s->meshes[i].root, root, 6) && s->meshes[i].channel == channel)
            m = &s->meshes[i];
    if (!m) {
        if (s->mesh_count == MESH_SEEN_MAX) return;
        m = &s->meshes[s->mesh_count++];
        memcpy(m->root, root, 6);
        m->channel = channel;
        m->rssi = rssi;
    }
    if (rssi > m->rssi) m->rssi = rssi;
    if (nodes > m->nodes) m->nodes = nodes;
    m->online |= online;
}

/** @brief Whether the nodes of @p b should join @p a. The same on both sides. */
static inline bool mesh_outranks(const mesh_seen_t* a, const mesh_seen_t* b) {
    if (a->online != b->online) return a->online;
    if (a->nodes != b->nodes) return a->nodes > b->nodes;
    return memcmp(a->root, b->root, 6) < 0;
}

/** @brief The best mesh at least @p rssi strong, other than @p own's. */
static inline const mesh_seen_t* survey_best_mesh(const mesh_survey_t* s, int rssi,
                                                  const uint8_t own[6]) {
    const mesh_seen_t* best = NULL;
    for (int i = 0; i < s->mesh_count; i++) {
        const mesh_seen_t* m = &s->meshes[i];
        if (m->rssi < rssi || (own && !memcmp(m->root, own, 6))) continue;
        if (!best || mesh_outranks(m, best)) best = m;
    }
    return best;
}

// ====================
// Access points that fail
// ====================

/** @brief The failures of an access point since it last got a root of this
 *         node to the server, or NULL if none. */
static inline const router_failed_t* agent_find(const mesh_agent_t* a, const uint8_t bssid[6]) {
    for (int i = 0; i < MESH_FAILED_MAX; i++)
        if (a->failed[i].count && !memcmp(a->failed[i].bssid, bssid, 6)) return &a->failed[i];
    return NULL;
}

/** @brief How often the access point has failed in a row, while that counts:
 *         from half an hour after one failure to 8 hours after several. */
static inline int agent_counts(const router_failed_t* f, int64_t now) {
    if (!f || !f->count) return 0;
    int doublings = f->count - 1 < MESH_DISTRUST_DOUBLINGS ? f->count - 1 : MESH_DISTRUST_DOUBLINGS;
    return now - f->at < (int64_t)MESH_DISTRUST_MS << doublings ? f->count : 0;
}

static inline int agent_failures(const mesh_agent_t* a, const uint8_t bssid[6], int64_t now) {
    return agent_counts(agent_find(a, bssid), now);
}

/** @brief The record of an access point, also of one that works again, or NULL. */
static inline router_failed_t* agent_entry(mesh_agent_t* a, const uint8_t bssid[6]) {
    for (int i = 0; i < MESH_FAILED_MAX; i++)
        if (!memcmp(a->failed[i].bssid, bssid, 6)) return &a->failed[i];
    return NULL;
}

/** @brief The record to give up for another one: an empty one, then news that
 *         an access point works, then the oldest failure; not that of the
 *         router in use. */
static inline router_failed_t* agent_spare(mesh_agent_t* a) {
    router_failed_t* f = NULL;
    for (int i = 0; i < MESH_FAILED_MAX; i++) {
        router_failed_t* c = &a->failed[i];
        bool used = mesh_addr_set(c->bssid);
        if (used && !memcmp(c->bssid, a->bssid, 6)) continue;
        if (!f) f = c;
        else if (used != mesh_addr_set(f->bssid)) f = used ? f : c;
        else if (!c->count != !f->count) f = c->count ? f : c;
        else if (c->at < f->at) f = c;
    }
    return f ? f : &a->failed[0];
}

/** @brief The same, a new one if there is none. */
static inline router_failed_t* agent_record(mesh_agent_t* a, const uint8_t bssid[6]) {
    router_failed_t* f = agent_entry(a, bssid);
    if (f) return f;
    f = agent_spare(a);
    *f = (router_failed_t){0};
    memcpy(f->bssid, bssid, 6);
    return f;
}

/**
 * @brief The access point let the root down: it refused the connection or
 *        dropped it, which may be a matter of the distance, or it has led
 *        @p nowhere, which all nodes learn about.
 */
static inline void agent_fail(mesh_agent_t* a, const uint8_t bssid[6], int64_t now, bool nowhere) {
    if (!mesh_addr_set(bssid)) return;
    router_failed_t* f = agent_record(a, bssid);
    if (!f->count) f->nowhere = false;  // a new run of failures
    if (f->count < 9) f->count++;
    f->nowhere |= nowhere;
    f->at = now;
}

/** @brief The access point works: it has got the root to the server. Returns
 *         whether the other nodes have to learn that. */
static inline bool agent_forget(mesh_agent_t* a, const uint8_t bssid[6], int64_t now) {
    router_failed_t* f = (router_failed_t*)agent_find(a, bssid);
    if (!f) return false;
    f->count = 0;
    f->at = now;  // from now on the time of that news
    return f->nowhere;
}

/** @brief Whether this node knows of access points that lead nowhere. */
static inline bool agent_knows(const mesh_agent_t* a, int64_t now) {
    for (int i = 0; i < MESH_FAILED_MAX; i++)
        if (a->failed[i].nowhere && agent_counts(&a->failed[i], now)) return true;
    return false;
}

/** @brief The same, or that one of them has worked again in the last half hour. */
static inline bool agent_news(const mesh_agent_t* a, int64_t now) {
    for (int i = 0; i < MESH_FAILED_MAX; i++) {
        const router_failed_t* f = &a->failed[i];
        if (f->nowhere && (f->count ? agent_counts(f, now) > 0 : now - f->at < MESH_DISTRUST_MS)) return true;
    }
    return false;
}

/**
 * @brief Root: whether to tell the nodes what it knows about access points
 *        that have led nowhere: at once after a change, half a minute later
 *        again, and then every 10 minutes while that is news, for nodes that
 *        have missed it or joined since.
 */
static inline bool agent_tell(mesh_agent_t* a, int64_t now) {
    if (a->warn) {
        a->warn = false;
        a->told_at = now - MESH_RENEW_MS + MESH_RETELL_MS;
        return true;
    }
    if ((a->told_at && now - a->told_at < MESH_RENEW_MS) || !agent_news(a, now)) return false;
    a->told_at = now;
    return true;
}

/**
 * @brief The access point to go for after @p waited ms without the router,
 *        of those at least @p rssi strong.
 *
 * Ours, if it is there. Another one on our channel is as good. One on another
 * channel only after a while: the mesh may be about to form where it was, and
 * an access point that restarts is back within minutes. One that has let the
 * root down comes after all others.
 */
static inline const router_seen_t* agent_router(const mesh_agent_t* a, int64_t now, int64_t waited, int rssi) {
    const router_seen_t* best = NULL;
    int best_score = 0;
    for (int i = 0; i < a->survey.router_count; i++) {
        const router_seen_t* r = &a->survey.routers[i];
        if (r->rssi < rssi) continue;
        if (a->role == ROLE_OFFLINE && r->channel != a->channel && r->rssi < ROUTER_REACH_RSSI) continue;
        int failures = agent_failures(a, r->bssid, now);
        bool ours = !memcmp(r->bssid, a->home.bssid, 6);
        bool here = (a->known && r->channel == a->home.channel) ||
                    (a->role != ROLE_SEEK && r->channel == a->channel);
        if (!ours && !here && mesh_addr_set(a->home.bssid) && waited < MESH_OTHER_AP_MS)
            continue;
        // Nodes that hear the same access points must come to the same choice,
        // whatever their signal: prefer channels, not strength.
        int score = (ours ? 1000 : here ? 900 : r->rssi >= ROUTER_GOOD_RSSI ? 800 - r->channel : 200 + r->rssi) -
                    failures * 1000;
        if (!best || score > best_score || (score == best_score && r->rssi > best->rssi)) {
            best = r;
            best_score = score;
        }
    }
    return best;
}

// ====================
// Seek: no mesh
// ====================

/**
 * @brief How long this node leaves leading the mesh to better placed ones.
 *
 * The others need half a minute to form a mesh where the router went, if this
 * node does not hear the router.
 */
static inline int64_t mesh_lead_delay(const mesh_agent_t* a) {
    if (a->was_root && a->has_routes) return 0;
    return (a->has_routes ? 5 : 13) * MESH_LEAD_SLOT_MS +
           mesh_addr_hash(a->id) % 8 * MESH_LEAD_SLOT_MS;
}

static inline mesh_task_t agent_start(mesh_agent_t* a, uint8_t channel,
                                      const uint8_t bssid[6], mesh_mode_t mode) {
    a->channel = channel;
    a->mode = mode;
    a->found = false;
    a->attached = false;
    memcpy(a->bssid, bssid, 6);
    mesh_task_t task = {.act = MESH_DO_START, .channel = channel, .mode = mode};
    memcpy(task.bssid, bssid, 6);
    return task;
}

/** @brief Let the stack search on @p channel, restarting it only if needed. */
static inline mesh_task_t agent_search(mesh_agent_t* a, int64_t now, uint8_t channel,
                                       const uint8_t bssid[6], mesh_mode_t mode) {
    a->lead_at = 0;
    a->phase = PHASE_WAIT;
    a->at = now + MESH_PATIENCE_MS + (a->tries < 4 ? a->tries : 4) * 15000;
    a->tries++;
    // Restart now and then even for the same plan: the stack may be stuck.
    if (channel == a->channel && mode == a->mode && a->tries % 3 &&
        !memcmp(bssid, a->bssid, 6))
        return (mesh_task_t){.act = MESH_DO_SEARCH};
    return agent_start(a, channel, bssid, mode);
}

static inline mesh_task_t agent_survey(mesh_agent_t* a) {
    // Probes get lost: a new node adds up the access points of all its looks.
    uint8_t routers = a->known ? 0 : a->survey.router_count;
    memset(a->survey.meshes, 0, sizeof(a->survey.meshes));
    a->survey.mesh_count = 0;
    a->survey.router_count = routers;
    a->listened = 0;
    a->phase = PHASE_SURVEY;
    return (mesh_task_t){.act = MESH_DO_PROBE};
}

/** @brief Next channel to listen on, or 0: the mesh is where a node last was,
 *         where the router is, or on one of the usual channels. */
static inline uint8_t agent_next_channel(mesh_agent_t* a) {
    uint16_t want = 1u << a->channel | 1u << a->home.channel | 1u << 1 | 1u << 6 | 1u << 11;
    for (int i = 0; i < a->survey.router_count; i++) want |= 1u << a->survey.routers[i].channel;
    if (!a->known) want = (1u << (MESH_CHANNELS + 1)) - 2;  // it may be anywhere
    want &= ~a->listened;
    for (int i = 0; i <= MESH_CHANNELS; i++) {
        uint8_t channel = i ? i : a->channel;  // the current channel first
        if (!(want & 1u << channel)) continue;
        a->listened |= 1u << channel;
        return channel;
    }
    return 0;
}

static inline uint8_t agent_roam(mesh_agent_t* a) {
    a->roam = a->roam % MESH_CHANNELS + 1;
    return a->roam;
}

static inline mesh_task_t agent_listen(uint8_t channel) {
    return (mesh_task_t){.act = MESH_DO_LISTEN, .channel = channel};
}

static inline mesh_task_t agent_join(mesh_agent_t* a, int64_t now, const mesh_seen_t* mesh) {
    uint8_t bssid[6] = {0};
    if (mesh->channel == a->home.channel) memcpy(bssid, a->home.bssid, 6);
    for (int i = 0; i < a->survey.router_count; i++)
        if (a->survey.routers[i].channel == mesh->channel && !mesh_addr_set(bssid))
            memcpy(bssid, a->survey.routers[i].bssid, 6);
    mesh_task_t task = agent_search(a, now, mesh->channel, bssid, mesh->online ? MESH_NORMAL : MESH_FOLLOW);
    task.rssi = mesh->rssi;
    return task;
}

/** @brief Leave the present mesh for a better one. */
static inline mesh_task_t agent_leave(mesh_agent_t* a, int64_t now, const mesh_seen_t* mesh) {
    a->role = ROLE_SEEK;
    a->mode = MESH_QUIET;  // makes agent_search() restart the stack
    a->merge_to = 0;
    a->rounds = 0;
    a->release = false;
    a->lost_at = now;
    a->tries = 0;
    return agent_join(a, now, mesh);
}

/** @brief The own mesh gives way to a better one on the same channel. Wait for
 *         that to come within reach instead of electing a root again. */
static inline void agent_yield(mesh_agent_t* a, int64_t now) {
    survey_clear(&a->survey);
    a->role = ROLE_SEEK;
    a->phase = PHASE_YIELD;
    a->at = now + MESH_YIELD_MS;
    a->lost_at = now;
    a->tries = 0;
    a->yield_until = 0;
}

/** @brief Root: give up the mesh, so that its nodes join the other one. Only
 *         the root can do this if both are on the same channel. */
static inline mesh_task_t agent_release(mesh_agent_t* a, int64_t now) {
    if (a->role == ROLE_OFFLINE) {
        a->release_at = now + ((int64_t)MESH_RELEASE_MS << a->merges);
        if (a->merges < MESH_MERGE_DOUBLINGS) a->merges++;
    }
    a->release = false;
    a->merge_to = 0;
    agent_yield(a, now);
    return agent_start(a, a->channel, a->bssid, MESH_QUIET);
}

/** @brief A survey is complete: choose what to do without a mesh. */
static inline mesh_task_t agent_decide(mesh_agent_t* a, int64_t now) {
    // The stack may have made this node root of a mesh that has no router.
    const mesh_seen_t* mesh = survey_best_mesh(&a->survey, MESH_JOIN_RSSI, a->id);
    if (mesh) return agent_join(a, now, mesh);

    int64_t lost = now - a->lost_at;
    const router_seen_t* router = agent_router(a, now, lost, INT8_MIN);
    if (!a->known) {
        // One look may miss it, for example while another node restarts.
        if (lost < MESH_LOOK_MS) {
            a->phase = PHASE_WAIT;
            a->at = now + MESH_LOOK_PAUSE_MS;
            return (mesh_task_t){.act = MESH_DO_NOTHING};
        }
        // There is none. Start one at the router, if that is there, and from
        // now on behave like a node that has lost its mesh.
        if (router) a->home.channel = router->channel;
        a->known = true;
        a->lost_at = now;
        lost = 0;
    }
    if (lost < MESH_GIVE_UP_MS) {
        if (router) return agent_search(a, now, router->channel, router->bssid, MESH_NORMAL);
        if (a->survey.router_count)  // not ours: leave the others time to meet
            return agent_search(a, now, a->home.channel, a->home.bssid, MESH_NORMAL);
    }
    // Nothing to connect to, or a router nobody managed to connect to. A leader
    // connects to the latter itself.
    if (!a->lead_at) a->lead_at = now + mesh_lead_delay(a);
    a->phase = PHASE_ELECT;
    a->step = 0;
    uint8_t channel = router ? router->channel : a->home.channel;
    a->fresh = a->channel == channel;
    if (a->fresh) return agent_listen(channel);
    return agent_start(a, channel, a->home.bssid, MESH_QUIET);
}

static inline mesh_task_t agent_seek(mesh_agent_t* a, int64_t now) {
    switch (a->phase) {
        case PHASE_SURVEY: {
            uint8_t channel = agent_next_channel(a);
            return channel ? agent_listen(channel) : agent_decide(a, now);
        }
        case PHASE_ELECT:
        case PHASE_ELECT_SCAN: {
            const mesh_seen_t* mesh = survey_best_mesh(&a->survey, MESH_JOIN_RSSI, a->id);
            if (mesh) return agent_join(a, now, mesh);
            // The router may be back in the meantime, unless it was there all along.
            if (a->phase == PHASE_ELECT_SCAN && now - a->lost_at < MESH_GIVE_UP_MS &&
                agent_router(a, now, now - a->lost_at, INT8_MIN))
                return agent_decide(a, now);
            a->phase = PHASE_ELECT;
            if (now >= a->lead_at && a->fresh) {
                a->role = ROLE_OFFLINE;
                a->phase = PHASE_WAIT;
                a->lost_at = now;
                a->at = now + MESH_SETTLE_MS;
                a->check_at = now + MESH_LEAD_SLOT_MS;
                memcpy(a->root, a->id, 6);
                return agent_start(a, a->channel, a->home.bssid, MESH_LEAD);
            }
            // Listen for a leader here, and in between for a mesh elsewhere.
            a->fresh = now >= a->lead_at || ++a->step % 2 == 0;
            if (a->fresh) return agent_listen(a->channel);
            if (a->step % 8 != 7) return agent_listen(agent_roam(a));
            a->phase = PHASE_ELECT_SCAN;
            return (mesh_task_t){.act = MESH_DO_PROBE};
        }
        case PHASE_YIELD: {
            // Nodes that have lost their root as well may still look like its mesh.
            const mesh_seen_t* mesh = survey_best_mesh(&a->survey, MESH_JOIN_RSSI, a->root);
            if (mesh) return agent_join(a, now, mesh);
            return now < a->at ? agent_listen(a->channel) : agent_survey(a);
        }
        default:
            if (now < a->at) return (mesh_task_t){.act = MESH_DO_NOTHING};
            return agent_survey(a);
    }
}

// ====================
// Offline: root without a router
// ====================

static inline mesh_task_t agent_probe(mesh_agent_t* a) {
    survey_clear(&a->survey);
    a->phase = PHASE_PROBED;
    return (mesh_task_t){.act = MESH_DO_PROBE};
}

static inline mesh_task_t agent_connect(mesh_agent_t* a, int64_t now, const router_seen_t* r) {
    a->phase = PHASE_CONNECT;
    a->at = now + MESH_CONNECT_MS;
    a->channel = r->channel;
    a->attached = false;
    memcpy(a->bssid, r->bssid, 6);
    mesh_task_t task = {.act = MESH_DO_CONNECT, .channel = r->channel};
    memcpy(task.bssid, r->bssid, 6);
    return task;
}

/**
 * @brief When to look for other meshes again.
 *
 * Meanwhile the nodes do not hear this root. But a small mesh is probably only
 * a fragment, and one that is alone has nothing to lose.
 */
static inline int64_t mesh_check_interval(const mesh_agent_t* a, int64_t offline) {
    if (offline < 30000) return 3 * MESH_LEAD_SLOT_MS;  // others may have begun to lead, too
    if (a->nodes <= 1) return MESH_LEAD_SLOT_MS;
    int64_t small = a->nodes * 2 * MESH_LEAD_SLOT_MS;
    return offline < 600000 && small < MESH_CHECK_MS ? small : MESH_CHECK_MS;
}

static inline mesh_task_t agent_offline(mesh_agent_t* a, int64_t now) {
    int64_t offline = now - a->lost_at;
    mesh_task_t nothing = {.act = MESH_DO_NOTHING};
    // Still connected to a router that did not lead to the server: it does now.
    if (a->attached && a->uplink) return mesh_agent_up(a, now, a->channel, NULL, a->bssid);
    // Or it has failed once more.
    if (a->trial_until && now >= a->trial_until) {
        a->trial_until = 0;
        if (a->attached) agent_fail(a, a->bssid, now, true), a->warn = true;
    }
    // Otherwise its failure counts on.
    router_failed_t* failed = (router_failed_t*)agent_find(a, a->bssid);
    if (a->attached && !a->trial_until && failed && now - failed->at >= MESH_RENEW_MS) failed->at = now;
    // So that the nodes do not try such an access point themselves.
    if (agent_tell(a, now)) return (mesh_task_t){.act = MESH_DO_WARN};
    switch (a->phase) {
        case PHASE_PROBED: {
            const router_seen_t* r = agent_router(a, now, offline, INT8_MIN);
            a->phase = PHASE_WAIT;
            // The router it is still connected to may yet reach the server, so
            // it takes one that has failed less often to try another.
            if (!r || (a->attached && agent_failures(a, r->bssid, now) >= agent_failures(a, a->bssid, now))) {
                memset(&a->pick, 0, sizeof(a->pick));
                a->at = now + (offline < 300000 ? MESH_PROBE_MS : MESH_PROBE_SLOW_MS);
                return nothing;
            }
            if (r->channel == a->channel) return agent_connect(a, now, r);
            // Moving the whole mesh takes a second sighting.
            if (a->pick.channel != r->channel || memcmp(a->pick.bssid, r->bssid, 6)) {
                a->pick = *r;
                a->at = now + 1000;
                return nothing;
            }
            a->phase = PHASE_MOVED;
            a->attached = false;
            mesh_task_t move = {.act = MESH_DO_MOVE, .channel = r->channel};
            memcpy(move.bssid, r->bssid, 6);
            return move;
        }
        case PHASE_MOVED:
            return agent_connect(a, now, &a->pick);
        case PHASE_CONNECT:
            if (now < a->at) return nothing;
            agent_fail(a, a->bssid, now, false);
            a->tries = a->tries < 5 ? a->tries + 1 : 5;
            a->phase = PHASE_WAIT;
            a->at = now + MESH_SETTLE_MS + a->tries * MESH_RETRY_MS;
            memset(&a->pick, 0, sizeof(a->pick));
            return (mesh_task_t){.act = MESH_DO_TAKE_OVER};
        case PHASE_CHECK: {
            const mesh_seen_t me = {.root = {a->id[0], a->id[1], a->id[2], a->id[3], a->id[4], a->id[5]},
                                    .nodes = a->nodes};
            const mesh_seen_t* other = survey_best_mesh(&a->survey, MESH_MERGE_RSSI, a->id);
            a->phase = PHASE_WAIT;
            if (other && mesh_outranks(other, &me)) return agent_leave(a, now, other);
            if (a->step++ == 0 && agent_roam(a) != a->channel) {
                a->phase = PHASE_CHECK;
                return agent_listen(a->roam);
            }
            a->check_at = now + mesh_check_interval(a, offline);
            return nothing;
        }
        case PHASE_EVIDENCE: {
            const mesh_seen_t* other = survey_best_mesh(&a->survey, MESH_MERGE_RSSI, a->id);
            a->phase = PHASE_WAIT;
            if (other) return agent_leave(a, now, other);
            // The nodes that left have brought that mesh closer to the others.
            a->hint_at = now + MESH_ROUND_MS;
            if (--a->rounds == 0) a->merge_to = 0;
            return nothing;
        }
        default:
            if (a->release) return agent_release(a, now);
            if (a->merge_to && now >= a->hint_at) {
                if (a->step != UINT8_MAX) {
                    a->step = UINT8_MAX;
                    return (mesh_task_t){.act = MESH_DO_HINT, .channel = a->merge_to, .online = a->merge_online};
                }
                a->step = 0;
                survey_clear(&a->survey);
                a->phase = PHASE_EVIDENCE;
                return agent_listen(a->merge_to);
            }
            if (now >= a->at) return agent_probe(a);
            if (now >= a->check_at) {
                survey_clear(&a->survey);
                a->step = offline < 30000;  // others are about to join, so stay here
                a->phase = PHASE_CHECK;
                return agent_listen(a->channel);
            }
            return nothing;
    }
}

// ====================
// Root and member
// ====================

/** @brief Remember a channel that has worked with a router for a minute. */
static inline bool agent_save(mesh_agent_t* a, int64_t now) {
    if (now < a->save_at) return false;
    a->save_at = now + MESH_SAVE_MS;
    bool root = a->role == ROLE_ROOT;
    // Members cannot tell, but their root gives up a router that leads
    // nowhere before they get here.
    if (root ? !a->uplink : a->mesh_is_offline) return false;
    bool known = mesh_addr_set(a->bssid);
    if (a->home.channel == a->channel && a->was_root == root &&
        (!known || !memcmp(a->home.bssid, a->bssid, 6)))
        return false;
    a->known = true;
    a->was_root = root;
    a->home.channel = a->channel;
    if (known) memcpy(a->home.bssid, a->bssid, 6);
    return true;
}

/**
 * @brief Root or member: does this node hear the better mesh? Then it moves
 *        there, and so brings that mesh closer to the nodes that do not.
 *
 * If both are on the same channel, a member cannot choose between them. It
 * tells the root, which gives up this mesh.
 */
static inline mesh_task_t agent_merge(mesh_agent_t* a, int64_t now) {
    const mesh_seen_t* other = survey_best_mesh(&a->survey, MESH_MERGE_RSSI, a->root);
    mesh_task_t hint = {.act = MESH_DO_HINT, .channel = a->merge_to, .online = a->merge_online};
    bool root = a->role == ROLE_ROOT, same = a->merge_to == a->channel;
    a->phase = PHASE_WAIT;
    if (other && other->online == a->merge_online) {
        a->merge_to = 0;
        return root || !same ? agent_leave(a, now, other) : hint;
    }
    a->hint_at = now + MESH_ROUND_MS;
    if (!a->rounds) {  // a root after its first look
        a->rounds = MESH_MERGE_ROUNDS;
        return hint;
    }
    if (--a->rounds == 0) {
        a->merge_to = 0;
        if (root) {
            a->hint_at = now + ((int64_t)MESH_HINT_MS << a->merges);
            if (a->merges < MESH_MERGE_DOUBLINGS) a->merges++;
        }
    }
    return (mesh_task_t){.act = MESH_DO_NOTHING};
}

static inline mesh_task_t agent_go_online(mesh_agent_t* a, int64_t now) {
    // The router may be there and yet refuse everybody.
    if (a->refused < MESH_MERGE_DOUBLINGS) a->refused++;
    a->online_after = now + ((int64_t)MESH_HINT_MS << a->refused);
    a->role = ROLE_OFFLINE;
    a->phase = PHASE_MOVED;  // connects next
    a->lost_at = now;
    a->check_at = now + MESH_CHECK_MS;
    memcpy(a->root, a->id, 6);
    return agent_start(a, a->pick.channel, a->pick.bssid, MESH_LEAD);
}

/**
 * @brief Member of a mesh without a router: help it to get one.
 *
 * Its leader may be out of reach of the router or of a better mesh. This node
 * tells it about such a mesh and goes there, or else leads one if it hears the
 * router; being online, that one outranks the present mesh.
 */
static inline mesh_task_t agent_scout(mesh_agent_t* a, int64_t now) {
    mesh_task_t nothing = {.act = MESH_DO_NOTHING};
    if (a->phase == PHASE_GO_ONLINE) return agent_go_online(a, now);
    if (a->phase == PHASE_PROBED) {
        // A strong access point, rather than ours heard too weakly to reach,
        // and not one that has let a root down.
        const router_seen_t* r = agent_router(a, now, now - a->online_at, MESH_MERGE_RSSI);
        router_seen_t seen = {0};
        if (r && !agent_failures(a, r->bssid, now)) seen = *r;
        a->confirmed = seen.channel && seen.channel == a->pick.channel &&
                       !memcmp(seen.bssid, a->pick.bssid, 6);
        a->pick = seen;
        a->phase = PHASE_SCOUT;
        a->step = 0;
        return agent_listen(a->channel);
    }
    const mesh_seen_t* other = survey_best_mesh(&a->survey, MESH_MERGE_RSSI, a->root);
    if (a->phase == PHASE_LEAVE && other) return agent_leave(a, now, other);
    const mesh_seen_t* own = NULL;
    for (int i = 0; i < a->survey.mesh_count; i++)
        if (!memcmp(a->survey.meshes[i].root, a->root, 6)) own = &a->survey.meshes[i];
    // The many nodes of a large mesh each look at another channel. A few are
    // probably only a fragment, and have to look at more.
    int channels = own && own->nodes <= 3 ? 4 : 1;
    while (a->step < channels) {
        uint8_t next = a->step++ == 0 && a->confirmed ? a->pick.channel : agent_roam(a);
        if (next != a->channel) return agent_listen(next);
    }
    a->phase = PHASE_WAIT;
    a->at = now + MESH_CHECK_MS + mesh_addr_hash(a->id) % MESH_CHECK_MS;
    if (!own || own->online || !a->mesh_is_offline) return nothing;  // back meanwhile
    if (other && mesh_outranks(other, own)) {
        if (other->channel != a->channel) a->phase = PHASE_LEAVE;
        return (mesh_task_t){.act = MESH_DO_HINT, .channel = other->channel, .online = other->online};
    }
    if (!a->confirmed || now < a->online_after) return nothing;
    for (int i = 0; i < a->survey.mesh_count; i++)  // too weak, but perhaps it spreads
        if (a->survey.meshes[i].online && a->survey.meshes[i].rssi > MESH_FULL_RSSI &&
            now - a->online_at < MESH_FAINT_MS) return nothing;
    if (a->pick.channel == a->channel) return agent_go_online(a, now);  // the others will hear it
    a->phase = PHASE_GO_ONLINE;
    return (mesh_task_t){.act = MESH_DO_HINT, .channel = a->pick.channel, .online = true};
}

static inline mesh_task_t agent_connected(mesh_agent_t* a, int64_t now) {
    if (a->role == ROLE_ROOT) {
        bool served = a->served_at > a->online_at;
        int64_t due = served ? a->served_at + MESH_SERVER_MS : a->online_at + MESH_UPLINK_MS;
        if (a->uplink) {
            a->served_at = now;
            if (agent_forget(a, a->bssid, now)) a->warn = true;  // the nodes may trust it again
        } else if (now >= due) {
            // A router that leads nowhere is as good as none, but it stays
            // connected in case the server comes back.
            agent_fail(a, a->bssid, now, true);
            mesh_task_t task = agent_down(a, now, true);
            a->attached = a->warn = true;
            return task;
        } else if (!served && agent_find(a, a->bssid)) {
            // Where it has failed before, the mesh would look online to others
            // meanwhile. It is on trial until then, which is no failure yet.
            uint8_t tries = a->tries;
            mesh_task_t task = agent_down(a, now, true);
            a->tries = tries;
            a->at = now + MESH_SETTLE_MS + tries * MESH_PROBE_MS;
            a->attached = true;
            a->trial_until = due;
            return task;
        }
        if (agent_tell(a, now)) return (mesh_task_t){.act = MESH_DO_WARN};
    } else {
        // The root gives up a router that leads nowhere. So one through which
        // the mesh has been online for a minute works, whatever this node had
        // heard before; news of that may have been lost. What the root has
        // told since, this node may hear before it sees the mesh go offline.
        if (a->mesh_is_offline) a->online_since = 0;
        else if (!a->online_since) a->online_since = now;
        else if (now - a->online_since >= MESH_SAVE_MS) {
            const router_failed_t* f = agent_find(a, a->bssid);
            if (f && f->at < a->online_since) agent_forget(a, a->bssid, now);
        }
        if (a->warn) {  // a member that has led a mesh tells its new root
            a->warn = false;
            return (mesh_task_t){.act = MESH_DO_WARN};
        }
    }
    if (a->phase == PHASE_EVIDENCE) return agent_merge(a, now);
    if (a->phase != PHASE_WAIT) return agent_scout(a, now);
    if (a->release) return agent_release(a, now);
    if (agent_save(a, now)) return (mesh_task_t){.act = MESH_DO_SAVE};
    // Until the stack has told whose mesh this is, every mesh looks foreign.
    if (!mesh_addr_set(a->root)) return (mesh_task_t){.act = MESH_DO_NOTHING};
    if (a->losing >= 3 && now >= a->hint_at) {
        a->merge_to = a->tried = a->rival.channel;
        a->merge_online = true;
        a->losing = 0;
        memset(&a->rival, 0, sizeof(a->rival));
    }
    if (a->merge_to && now >= a->hint_at) {
        survey_clear(&a->survey);
        a->phase = PHASE_EVIDENCE;
        return agent_listen(a->merge_to);
    }
    if (a->role == ROLE_MEMBER && !a->mesh_is_offline) {
        // Routers drop roots now and then. Only a longer outage is worth
        // scouting, and whatever was seen in the last one is out of date.
        memset(&a->pick, 0, sizeof(a->pick));
        a->refused = 0;
        a->online_after = 0;
        a->at = now + MESH_CHECK_MS + mesh_addr_hash(a->id) % MESH_CHECK_MS;
    }
    if (a->role == ROLE_MEMBER && now >= a->at) return agent_probe(a);
    return (mesh_task_t){.act = MESH_DO_NOTHING};
}

// ====================
// Interface
// ====================

/**
 * @brief Where to start, with .home as stored or zeros.
 *
 * A node that knows no channel yet looks around first. On the default channel
 * it might find an access point, but not the mesh, and start another one.
 */
static inline mesh_task_t mesh_agent_boot(mesh_agent_t* a, int64_t now) {
    a->known = a->home.channel >= 1 && a->home.channel <= MESH_CHANNELS;
    if (!a->known) {
        memset(&a->home, 0, sizeof(a->home));
        a->home.channel = MESH_DEFAULT_CHANNEL;
    }
    a->role = ROLE_SEEK;
    a->phase = PHASE_WAIT;
    a->lost_at = now;
    a->at = a->known ? now + MESH_FIND_MS : now;
    a->roam = mesh_addr_hash(a->id) % MESH_CHANNELS;  // each node its own order
    return agent_start(a, a->home.channel, a->home.bssid, a->known ? MESH_NORMAL : MESH_QUIET);
}

/** @brief What to do now. Call again after the task is done. */
static inline mesh_task_t mesh_agent_next(mesh_agent_t* a, int64_t now) {
    switch (a->role) {
        case ROLE_SEEK: return agent_seek(a, now);
        case ROLE_OFFLINE: return agent_offline(a, now);
        default: return agent_connected(a, now);
    }
}

/** @brief The stack found a mesh or the router on its channel after a start. */
static inline void mesh_agent_found(mesh_agent_t* a, int64_t now) {
    // It reports the same network over and over while it fails to connect.
    if (a->found || a->role != ROLE_SEEK || a->phase != PHASE_WAIT) return;
    a->found = true;
    if (a->at < now + MESH_PATIENCE_MS) a->at = now + MESH_PATIENCE_MS;
}

/**
 * @brief The station side is connected: to a parent, or as root to the router.
 * @param root  Root of the mesh, as far as the stack has told; see
 *              mesh_agent_root(). NULL if it is this node.
 * @param bssid The router's access point, if known.
 */
static inline mesh_task_t mesh_agent_up(mesh_agent_t* a, int64_t now, uint8_t channel,
                                        const uint8_t* root, const uint8_t* bssid) {
    bool is_root = !root;
    bool led = a->role == ROLE_OFFLINE;
    a->role = is_root ? ROLE_ROOT : ROLE_MEMBER;
    a->attached = is_root;
    if (!is_root) a->warn = agent_knows(a, now);  // a root still tells what it has to
    a->trial_until = 0;
    a->online_since = 0;
    if (is_root) a->refused = 0, a->online_after = 0;
    else a->merges = 0;
    a->phase = PHASE_WAIT;
    a->channel = channel;
    a->online_at = now;
    a->save_at = now + MESH_SAVE_MS;
    a->at = now + MESH_CHECK_MS;
    a->lead_at = 0;
    a->losing = 0;
    a->merge_to = 0;
    a->rounds = 0;
    a->release = false;
    memset(&a->rival, 0, sizeof(a->rival));
    memset(&a->pick, 0, sizeof(a->pick));
    memset(a->root, 0, 6);
    if (is_root) memcpy(a->root, a->id, 6);
    else if (memcmp(root, a->id, 6)) memcpy(a->root, root, 6);  // not from when this node was root
    if (bssid && mesh_addr_set(bssid)) memcpy(a->bssid, bssid, 6);
    if (!is_root || !led) return (mesh_task_t){.act = MESH_DO_NOTHING};
    a->mode = MESH_NORMAL;
    return (mesh_task_t){.act = MESH_DO_HAND_BACK};
}

/**
 * @brief Another node knows that access point @p bssid has failed @p count
 *        times in a row, the last time @p age ms ago, and led nowhere; or that
 *        it has worked @p age ms ago, if @p count is 0. A member hears that
 *        from its root, a root from nodes that join its mesh, and passes it on.
 *        Of news from the same time, the worse one wins.
 */
static inline void mesh_agent_failed(mesh_agent_t* a, int64_t now, const uint8_t bssid[6], uint8_t count,
                                     int64_t age) {
    bool root = a->role == ROLE_ROOT || a->role == ROLE_OFFLINE;
    if ((!root && a->role != ROLE_MEMBER) || !mesh_addr_set(bssid)) return;
    int64_t at = now - age;
    router_failed_t* f = agent_entry(a, bssid);
    if (!count) {
        // Only a root can tell, through its own connection. Of a failure since
        // then this node knows better.
        if (root || (f && f->count && f->at > at)) return;
        if (!f) {  // it is not worth the place of a failure
            f = agent_spare(a);
            if (f->count) return;
            *f = (router_failed_t){.at = at};
            memcpy(f->bssid, bssid, 6);
        }
        f->count = 0;
        f->nowhere = true;  // passed on if this node leads the mesh one day
        if (at > f->at) f->at = at;
        return;
    }
    bool own = (a->role == ROLE_ROOT || a->attached) && !memcmp(bssid, a->bssid, 6);
    if (own && a->role == ROLE_ROOT && a->served_at > a->online_at) {
        // Its router has led this root to the server: the node that thinks
        // otherwise has to learn that.
        f = agent_record(a, bssid);
        f->count = 0;
        f->nowhere = true;
        f->at = a->served_at;
        a->warn = true;
        return;
    }
    if (f && !f->count && at <= f->at + MESH_AGE_SLACK_MS) {
        // It has worked since. A root tells the node that has missed that.
        if (root) f->nowhere = a->warn = true;
        return;
    }
    if (!f) f = agent_record(a, bssid);
    if (!f->count) {  // news, or failures since it worked
        f->count = count;
        f->at = at;
    } else {
        bool newer = at > f->at + MESH_AGE_SLACK_MS;  // not just the same one
        if (f->nowhere && f->count >= count && !newer) return;  // known
        if (f->count < count) f->count = count;
        if (newer) f->at = at;
    }
    if (f->count > 9) f->count = 9;
    f->nowhere = true;
    // Whether its own router still leads nowhere a root finds out itself, and
    // then tells the nodes either way.
    if (root && !own) a->warn = true;
}

/** @brief Member: the stack has told whose mesh this is. */
static inline void mesh_agent_root(mesh_agent_t* a, const uint8_t root[6]) {
    if (a->role == ROLE_MEMBER && memcmp(root, a->id, 6)) memcpy(a->root, root, 6);
}

/**
 * @brief The station side lost its parent, or a root lost the router.
 * @param is_root The stack still treats this node as root. If it was a member,
 *                the stack has just chosen it and will connect it by itself.
 */
static inline mesh_task_t mesh_agent_down(mesh_agent_t* a, int64_t now, bool is_root) {
    // A router that drops the root before it has reached the server has failed.
    bool trial = a->role == ROLE_OFFLINE && a->attached && a->trial_until;
    if (is_root && (a->role == ROLE_ROOT || trial) && a->served_at <= a->online_at) agent_fail(a, a->bssid, now, false);
    a->trial_until = 0;
    return agent_down(a, now, is_root);
}

static inline mesh_task_t agent_down(mesh_agent_t* a, int64_t now, bool is_root) {
    mesh_task_t nothing = {.act = MESH_DO_NOTHING};
    a->attached = false;
    if (a->role == ROLE_OFFLINE || a->role == ROLE_SEEK) return nothing;  // known
    // Back off from an access point that keeps dropping the connection.
    if (now - a->online_at > MESH_SAVE_MS) a->tries = 0;
    else if (a->tries < 5) a->tries++;
    a->phase = PHASE_WAIT;
    a->merge_to = 0;
    a->rounds = 0;
    a->release = false;
    if (is_root && a->role == ROLE_ROOT) {
        a->role = ROLE_OFFLINE;
        a->at = now + MESH_SETTLE_MS + a->tries * MESH_PROBE_MS;
        // Unless the server was there, the mesh has been without a router all
        // along, and goes on looking for other meshes as it did.
        if (a->served_at > a->online_at) a->lost_at = now, a->check_at = now + MESH_CHECK_MS;
        return (mesh_task_t){.act = MESH_DO_TAKE_OVER};
    }
    a->lost_at = now;
    if (now < a->yield_until) {
        agent_yield(a, now);
        return agent_listen(a->channel);  // also stops the stack's own search
    }
    a->role = ROLE_SEEK;
    a->at = now + (a->mesh_is_offline ? MESH_REJOIN_OFFLINE_MS : MESH_REJOIN_MS);
    return nothing;
}

/** @brief The mesh moved to @p channel along with its root. */
static inline void mesh_agent_moved(mesh_agent_t* a, int64_t now, uint8_t channel) {
    a->channel = channel;
    if (a->role == ROLE_ROOT || a->role == ROLE_MEMBER) a->save_at = now + MESH_SAVE_MS;
}

/**
 * @brief Root: the size of this mesh as other roots should see it.
 *
 * Its nodes may find no free place in a larger mesh. Then it gains weight with
 * every attempt, so that one of similar size comes here instead.
 */
static inline uint16_t mesh_agent_weight(const mesh_agent_t* a) {
    return a->nodes * (2 + a->merges) / 2;
}

/** @brief Root: another root of our mesh has reported itself over MQTT, with its
 *         mesh_agent_weight() as .nodes. */
static inline void mesh_agent_rival(mesh_agent_t* a, int64_t now, const mesh_seen_t* other) {
    if (a->role != ROLE_ROOT || !memcmp(other->root, a->id, 6)) return;
    if (other->channel < 1 || other->channel > MESH_CHANNELS) return;
    if (now - a->rival_at > 3 * MESH_REPORT_MS) a->losing = 0;  // it is gone
    if (now - a->rival_at > 4 * MESH_HINT_MS) a->merges = 0;
    mesh_seen_t me = {.nodes = mesh_agent_weight(a), .online = true};
    memcpy(me.root, a->id, 6);
    bool known = !memcmp(other->root, a->rival.root, 6);
    if (!mesh_outranks(other, &me)) {
        if (known) a->losing = 0;
        return;
    }
    // Go for the largest one, but not time after time if it is out of reach.
    bool tried = other->channel == a->tried, best_tried = a->rival.channel == a->tried;
    if (a->losing && !known && (tried != best_tried ? tried : !mesh_outranks(other, &a->rival))) return;
    a->rival = *other;
    a->rival_at = now;
    // Count its reports: sizes change while a mesh forms.
    if (a->losing < UINT8_MAX) a->losing++;
}

/** @brief Told about a better mesh on @p channel: a member by its root, a root
 *         by one of its nodes. */
static inline void mesh_agent_hint(mesh_agent_t* a, int64_t now, uint8_t channel, bool online) {
    if (channel < 1 || channel > MESH_CHANNELS || a->role == ROLE_SEEK) return;
    if (a->role == ROLE_MEMBER) {
        a->rounds = MESH_MERGE_ROUNDS;
        a->hint_at = now;
        if (channel == a->channel) a->yield_until = now + (MESH_MERGE_ROUNDS + 1) * MESH_ROUND_MS;
    } else if (channel == a->channel) {
        // A root with a router gives up its mesh only after it has asked.
        if (a->role == ROLE_ROOT && (channel != a->tried || now >= a->hint_at)) return;
        if (a->role == ROLE_OFFLINE && now < a->release_at) return;
        a->release = true;
    } else if (a->role == ROLE_OFFLINE && a->merge_to != channel) {
        a->rounds = MESH_OFFLINE_ROUNDS;
        a->hint_at = now;
    } else {
        return;
    }
    a->merge_to = channel;
    a->merge_online = online;
}
